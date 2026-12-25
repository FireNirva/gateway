import { Connection } from '@solana/web3.js';

import { createRateLimitAwareSolanaConnection } from '../../rpc/rpc-connection-interceptor';
import { logger } from '../../services/logger';

/** How long web3.js waits after each HTTP 429 before it sends the same request again. */
const RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

/** The blockhash may join that timetable late. To get as many requests as the accounts, it goes on after 7.5 s. */
const BLOCKHASH_DELAYS_MS = [...RETRY_DELAYS_MS, ...RETRY_DELAYS_MS.slice(1)];

/**
 * Rate-limit retries for the two reads one order sends side by side: accounts,
 * and a blockhash that is of no use without them.
 *
 * web3.js retries each request on its own. Two rate-limited reads then send ten
 * requests where one read sends five, and go on after the order was answered.
 * Here both share the timetable of web3.js, counted from the first request:
 *
 *   accounts    0, 0.5, 1.5, 3.5, 7.5 s   0.5 s only once the blockhash is in, however late that is
 *   blockhash   0, then nothing until the accounts are in, then the times left, up to five requests
 *
 * Both limited throughout: 4 + 1 requests. Accounts limited, blockhash in: 5 + 1 at most.
 * Accounts in, blockhash limited: 4 + 5 at most, the last one at 14.5 s.
 * A limit lifted before 7.5 s is still met by a request of each read.
 *
 * As in web3.js only the HTTP status 429 is retried, and a read out of retries
 * fails with that response. An instance serves one order and shares nothing.
 */
export class ReadRetryBudget {
  /** For getMultipleAccountsInfo and getLatestBlockhash, once each. Same node and commitment as the shared one. */
  readonly connection: Connection;

  private closed = false;
  private blockhashIsIn = false;
  private accountsSlot = 0;
  private accept: () => void;
  private answerBlockhash: () => void;
  private end: () => void;
  private readonly accountsAccepted = new Promise<void>((resolve) => (this.accept = resolve));
  private readonly blockhashAnswered = new Promise<void>((resolve) => (this.answerBlockhash = resolve));
  private readonly ended = new Promise<void>((resolve) => (this.end = resolve));

  constructor(shared: Connection) {
    const endpoint = shared.rpcEndpoint;
    const connection = new Connection(endpoint, {
      commitment: shared.commitment,
      disableRetryOnRateLimit: true,
      fetch: (url, init) => this.fetch(url, init),
    });
    this.connection = createRateLimitAwareSolanaConnection(connection, endpoint);
  }

  /** The accounts are in and the order goes on: a rate-limited blockhash may be requested again. */
  acceptAccounts(): void {
    this.accept();
  }

  /** The order is over, or goes on without these reads: no retry is sent from here on. */
  close(): void {
    this.closed = true;
    this.end();
  }

  private fetch(url: any, init: any): Promise<any> {
    const { method } = JSON.parse(init.body);
    const send = (slot: number) => {
      if (slot > 0) logger.warn(`Solana RPC rate limited: sending ${method} again`);
      return globalThis.fetch(url, init);
    };
    return method === 'getMultipleAccounts' ? this.readAccounts(send) : this.readBlockhash(send);
  }

  private async readAccounts(send: (slot: number) => Promise<Response>): Promise<Response> {
    let skipped = false;
    for (let slot = 0; ; slot++) {
      let response = await send(slot);
      this.accountsSlot = slot;
      if (response.status !== 429) return response;
      const isLast = slot === RETRY_DELAYS_MS.length;
      let next = isLast ? this.ended : this.wait(RETRY_DELAYS_MS[slot]);
      if (slot === 0) {
        await next;
        // The blockhash is rate limited too, or not answered yet: its first request takes the place of this one.
        skipped = !this.blockhashIsIn;
        if (skipped) next = this.wait(RETRY_DELAYS_MS[++slot]);
      }
      if (skipped) {
        // The blockhash was only slow: send the skipped request as soon as it is in, and keep to the timetable.
        await Promise.race([this.blockhashAnswered, next]);
        if (this.blockhashIsIn && !this.closed) {
          skipped = false;
          response = await send(slot);
          if (response.status !== 429) return response;
        }
      }
      if (isLast) return response;
      await next;
      if (this.closed) return response;
    }
  }

  private async readBlockhash(send: (slot: number) => Promise<Response>): Promise<Response> {
    for (let slot = 0, sent = 1; ; slot++, sent++) {
      let response: Response;
      try {
        response = await send(slot);
        this.blockhashIsIn = response.ok;
      } finally {
        this.answerBlockhash();
      }
      if (response.status !== 429 || sent > RETRY_DELAYS_MS.length) return response;
      const limitedAt = performance.now();
      await Promise.race([this.accountsAccepted, this.ended]);
      // Take up the timetable where the accounts came in. The node answered just then, so do not wait again.
      if (this.accountsSlot > slot) slot = this.accountsSlot - 1;
      else await this.wait(BLOCKHASH_DELAYS_MS[slot] - (performance.now() - limitedAt));
      if (this.closed) return response;
    }
  }

  /** Resolves after this time, or as soon as the order is over. */
  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      void this.ended.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
