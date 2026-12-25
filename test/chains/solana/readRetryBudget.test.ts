import { Connection, PublicKey } from '@solana/web3.js';

import { ReadRetryBudget } from '../../../src/chains/solana/readRetryBudget';

jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const ACCOUNTS = 'getMultipleAccounts';
const HASH = 'getLatestBlockhash';
const VALUES = { [ACCOUNTS]: [null], [HASH]: { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 1000 } };

describe('ReadRetryBudget', () => {
  const realFetch = globalThis.fetch;
  let limited: (method: string, second: number) => boolean;
  let sent: string[];

  beforeEach(() => {
    jest.useFakeTimers();
    sent = [];
  });

  afterEach(() => {
    jest.useRealTimers();
    globalThis.fetch = realFetch;
  });

  /** One order: both reads at once, the retries stopped when the accounts cannot be read. Nothing leaves the process. */
  function startOrder(answer: (method: string, id: string) => Response) {
    const start = performance.now();
    globalThis.fetch = async (_url: any, init: any) => {
      const { method, id } = JSON.parse(init.body);
      const second = (performance.now() - start) / 1000;
      sent.push(`${method} ${second}`);
      return limited(method, second) ? new Response('Too Many Requests', { status: 429 }) : answer(method, id);
    };
    const budget = new ReadRetryBudget(new Connection('http://127.0.0.1:1', 'confirmed'));
    const accounts = budget.connection.getMultipleAccountsInfo([PublicKey.default]);
    const blockhash = budget.connection.getLatestBlockhash('confirmed');
    accounts.then(
      () => budget.acceptAccounts(),
      () => budget.close(),
    );
    blockhash.catch(() => undefined);
    return { budget, accounts, blockhash };
  }

  const succeed = (method: string, id: string) =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { context: { slot: 1 }, value: VALUES[method] } }));

  it('shares one timetable between both reads and stops with the order', async () => {
    limited = () => true;
    let order = startOrder(succeed);
    await jest.advanceTimersByTimeAsync(20_000);
    await expect(order.accounts).rejects.toMatchObject({ statusCode: 429 });
    await expect(order.blockhash).rejects.toMatchObject({ statusCode: 429 });
    const first = [`${ACCOUNTS} 0`, `${HASH} 0`];
    expect(sent).toEqual([...first, `${ACCOUNTS} 1.5`, `${ACCOUNTS} 3.5`, `${ACCOUNTS} 7.5`]);

    // The accounts recover first. The blockhash still gets the times that are left.
    sent = [];
    limited = (method, second) => second < (method === ACCOUNTS ? 1 : 7);
    order = startOrder(succeed);
    await jest.advanceTimersByTimeAsync(20_000);
    await expect(order.blockhash).resolves.toEqual(VALUES[HASH]);
    const retried = [`${ACCOUNTS} 1.5`, `${HASH} 1.5`, `${HASH} 3.5`];
    expect(sent).toEqual([...first, ...retried, `${HASH} 7.5`]);

    sent = [];
    order = startOrder(succeed);
    await jest.advanceTimersByTimeAsync(5_000);
    order.budget.close();
    await jest.advanceTimersByTimeAsync(20_000);
    await expect(order.blockhash).rejects.toMatchObject({ statusCode: 429 });
    expect(sent).toEqual([...first, ...retried]);
  });

  // A node that refuses by count, not by time, gives in only when asked often enough.
  it.each([
    ['a blockhash refused 4 times', 4],
    ['a blockhash refused throughout', Infinity],
  ])('requests the blockhash five times once the accounts are in (%s)', async (_name, refusals) => {
    limited = (method) => sent.filter((s) => s.startsWith(method)).length <= (method === ACCOUNTS ? 3 : refusals);
    const order = startOrder(succeed);
    await jest.advanceTimersByTimeAsync(30_000);
    const accounts = [`${ACCOUNTS} 0`, `${HASH} 0`, `${ACCOUNTS} 1.5`, `${ACCOUNTS} 3.5`, `${ACCOUNTS} 7.5`];
    expect(sent).toEqual([...accounts, `${HASH} 7.5`, `${HASH} 8.5`, `${HASH} 10.5`, `${HASH} 14.5`]);
    if (refusals === 4) await expect(order.blockhash).resolves.toEqual(VALUES[HASH]);
    else await expect(order.blockhash).rejects.toMatchObject({ statusCode: 429 });
  });

  // The accounts skip their second request while the blockhash is out. A blockhash that was only slow
  // left them one request short, and an order that needed all five failed.
  it('sends the skipped accounts request as soon as a slow blockhash is in', async () => {
    const skipping = [`${ACCOUNTS} 0`, `${HASH} 0`, `${ACCOUNTS} 1.5`, `${ACCOUNTS} 3.5`, `${ACCOUNTS} 7.5`];
    for (const [seconds, position] of [
      [0.6, 2],
      [2, 3],
      [9, 5],
    ]) {
      sent = [];
      limited = (method) => method === ACCOUNTS && sent.filter((s) => s.startsWith(method)).length <= 4;
      const order = startOrder((method, id) => {
        const response = succeed(method, id);
        if (method === ACCOUNTS) return response;
        return new Promise((resolve) => setTimeout(() => resolve(response), seconds * 1000)) as any;
      });
      await jest.advanceTimersByTimeAsync(20_000);
      await expect(order.accounts).resolves.toEqual([null]);
      expect(sent).toEqual([...skipping.slice(0, position), `${ACCOUNTS} ${seconds}`, ...skipping.slice(position)]);
    }
  });

  it.each([
    ['HTTP 503', () => new Response('Service Unavailable', { status: 503 })],
    ['a dropped connection', () => Promise.reject(new TypeError('fetch failed')) as any],
    [
      'a 429 inside an HTTP 200',
      (_method: string, id: string) =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 429, message: 'rate limited' } })),
    ],
  ])('sends each read once on %s', async (_name, answer) => {
    limited = () => false;
    const order = startOrder(answer);
    await jest.advanceTimersByTimeAsync(20_000);
    await expect(order.accounts).rejects.toThrow();
    await expect(order.blockhash).rejects.toThrow();
    expect(sent).toEqual([`${ACCOUNTS} 0`, `${HASH} 0`]);
  });
});
