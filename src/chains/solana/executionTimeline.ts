/**
 * 执行计时：把一次下单请求在 Gateway 里每一步的起止时刻写进追加文件，事后与 bot 的记录拼成时间线
 * （拼接在 meme-sniper-controller 的 ms/execution/execution_timeline.py，打开与退回的办法也写在那里）。
 *
 * 缺省关。只有 EXECUTION_TIMELINE_DIR 是可写目录的绝对路径、且里面有至少 32 字节的 salt 时才开，进程启动时读一次。
 * 关着时不建文件、不起进程、不挂钩子、不订阅诊断通道、不包装连接。
 *
 * 开着时交易路径只把记录放进有上限的队列，放不下就丢并计数，从不等写盘：
 * - 落盘交给一个 cat 子进程，主进程经管道写给它，同时至多一个写。不用 fs.write：写盘卡死时它会占住
 *   libuv 线程，process.exit 要等该线程，进程就退不掉。
 * - 序号先发后写，丢掉的记录会在序号里留下缺口，拼接时看得出来。
 * - 本件自己的错误只计数，不外抛。
 * - 签名、币、报价号只写加盐摘要；金额、钱包、URL、报错原文都不写。
 */
import { AsyncLocalStorage } from 'async_hooks';
import { ChildProcess, spawn } from 'child_process';
import { createHmac, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

import { Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { FastifyInstance, FastifyRequest } from 'fastify';

import { logger } from '../../services/logger';
import { GATEWAY_VERSION } from '../../version';

// 本仓的 @types/node 早于这个内置模块。
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { channel } = require('diagnostics_channel');

/** 队列条数、单个文件字节数、一次写出的条数。 */
export const LIMITS = { queue: 8192, fileBytes: 256 * 1024 * 1024, batch: 256 };
const FLUSH_MS = 100;
const CLOSE_MS = 1000;

const ROUTES: Record<string, string> = {
  '/connectors/jupiter/router/quote-swap': 'jupiter/quote-swap',
  '/connectors/jupiter/router/execute-quote': 'jupiter/execute-quote',
  '/connectors/jupiter/router/execute-swap': 'jupiter/execute-swap',
  '/trading/swap/execute': 'trading/execute',
  '/connectors/pumpswap/amm/execute-swap': 'pumpswap/execute-swap',
};
const METHODS = new Set([
  'getMultipleAccountsInfo',
  'getMultipleAccountsInfoAndContext',
  'getAccountInfo',
  'getAccountInfoAndContext',
  'getParsedAccountInfo',
  'getTokenAccountBalance',
  'getLatestBlockhash',
  'getLatestBlockhashAndContext',
  'getRecentPrioritizationFees',
  'getBlockHeight',
  'simulateTransaction',
  'sendRawTransaction',
  'getSignatureStatuses',
  'getTransaction',
  'getParsedTransaction',
]);
const JUPITER = new Set(['quote', 'swap']);
const SOL = new Set(['SOL', 'So11111111111111111111111111111111111111112']);

interface Req {
  r: number; // 第几个请求
  k: number; // 本请求的下一条记录号
  c: number; // 本请求的下一个节点调用号
}
interface Scope {
  req: Req;
  c?: number;
  fn?: string;
}
type Row = Record<string, any>; // 下划线开头的键是待加工的原值，只在内存里，不写出

const mono = (): bigint => process.hrtime.bigint();
const name = (known: Set<string>, value: string): string => (known.has(value) ? value : 'other');

function errorClass(error: any): string {
  const code = String(error?.code ?? error?.cause?.code ?? '');
  if (error?.statusCode === 429 || error?.status === 429) return 'limited';
  if (/TIMEOUT|ETIMEDOUT/.test(code) || error?.name === 'TimeoutError') return 'timeout';
  if (/^(ECONN|EPIPE|ENOTFOUND|EAI_|UND_ERR_)/.test(code) || error?.message === 'fetch failed') return 'network';
  return 'other';
}

class Recorder {
  readonly scopes = new AsyncLocalStorage<Scope>();
  requests = 0;
  dropped = 0;
  errors = 0;
  private seq = 0;
  private bytes = 0;
  private queue: Row[] = [];
  private busy = false; // 有一个写还没被接收端收下
  private dead = false; // 接收端没了，或文件到了上限
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly sink: ChildProcess,
    private readonly salt: Uint8Array,
  ) {
    const lost = () => {
      if (!this.dead) this.errors++;
      this.dead = true;
    };
    sink.on('error', lost);
    sink.on('exit', lost);
    sink.stdin!.on('error', lost);
    sink.unref();
    (sink.stdin as any).unref?.();
  }

  /** 本件的每个入口都经过这里：出错只计数。 */
  guard<T>(work: () => T): T | undefined {
    try {
      return work();
    } catch {
      this.errors++;
      return undefined;
    }
  }

  push(row: Row): void {
    row.q = this.seq++;
    row.m ??= mono();
    row.w = BigInt(Date.now()) * 1_000_000n;
    if (this.dead || this.queue.length >= LIMITS.queue) {
      this.dropped++;
      return;
    }
    this.queue.push(row);
    this.arm();
  }

  note(req: Req, row: Row): void {
    row.r = req.r;
    row.k = req.k++;
    this.push(row);
  }

  private arm(): void {
    if (this.timer || this.busy) return;
    this.timer = setTimeout(() => this.guard(() => this.flush()), FLUSH_MS);
    this.timer.unref();
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.busy || this.dead || !this.queue.length) return;
    let text = '';
    for (const row of this.queue.splice(0, LIMITS.batch)) {
      const line = this.guard(() => this.format(row));
      if (line === undefined) this.dropped++;
      else text += line;
    }
    this.bytes += text.length;
    if (this.bytes > LIMITS.fileBytes) {
      this.dead = true;
      this.dropped += text.split('\n').length - 1 + this.queue.length;
      this.queue = [];
      return;
    }
    this.busy = true;
    this.sink.stdin!.write(text, () => {
      this.busy = false;
      if (this.queue.length) this.arm();
    });
  }

  private digest(value: unknown): string | undefined {
    return value ? createHmac('sha256', this.salt).update(String(value)).digest('hex').slice(0, 32) : undefined;
  }

  private format(row: Row): string {
    const { _sig, _bytes, _mint, _quote, _payload, ...out } = row;
    let sig = _sig;
    let quote = _quote;
    if (_bytes) sig = bs58.encode(_bytes);
    if (typeof _payload === 'string' && _payload.startsWith('{')) {
      const body = JSON.parse(_payload);
      sig = body.signature;
      quote = body.quoteId;
      if (typeof body.status === 'number') out.status = body.status;
      if (body.data) out.got = Number(body.data.amountOut) > 0;
    }
    out.sig = this.digest(sig);
    out.mint = this.digest(_mint);
    out.quote = this.digest(quote);
    // 单调钟的纳秒数超出双精度整数范围，按字符串写。
    return `${JSON.stringify(out, (_key, value) => (typeof value === 'bigint' ? value.toString() : value))}\n`;
  }

  /** 正常退出：写一条收尾记录，至多等 1 秒，写不完的丢掉。 */
  close(done: () => void): void {
    let pending = true;
    const finish = () => {
      if (pending) done();
      pending = false;
    };
    const limit = setTimeout(finish, CLOSE_MS);
    this.sink.once('exit', () => {
      clearTimeout(limit);
      finish();
    });
    this.guard(() => {
      this.push({ t: 'close', n: this.requests, dropped: this.dropped, errors: this.errors });
      const drain = () => {
        if (!pending || this.dead) return finish();
        if (this.busy) return void setTimeout(drain, 5);
        if (!this.queue.length) return void this.sink.stdin!.end();
        this.flush();
        drain();
      };
      drain();
    });
  }
}

let recorder: Recorder | null = null;
const channels: unknown[] = []; // 通道对象是弱引用，不留住会被回收，订阅随之失效

function open(): Recorder | null {
  const dir = process.env.EXECUTION_TIMELINE_DIR;
  if (!dir) return null;
  try {
    if (!path.isAbsolute(dir)) throw new Error('not an absolute path');
    const salt = fs.readFileSync(path.join(dir, 'salt'));
    if (salt.length < 32) throw new Error('salt is shorter than 32 bytes');
    const run = randomBytes(8).toString('hex');
    const file = fs.openSync(path.join(dir, `gateway-${run}.jsonl`), 'ax', 0o600);
    let sink: ChildProcess;
    try {
      // 单独成组，终端的中断信号不会先杀掉它；环境只给 PATH，不带出口令。
      sink = spawn('cat', [], { stdio: ['pipe', file, 'ignore'], detached: true, env: { PATH: process.env.PATH } });
    } finally {
      fs.closeSync(file);
    }
    const opened = new Recorder(sink, new Uint8Array(salt));
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    opened.push({ t: 'open', v: 1, proc: 'gateway', run, boot, ver: process.env.COMMIT_SHA || GATEWAY_VERSION });
    return opened;
  } catch (error: any) {
    logger.warn(`EXECUTION_TIMELINE_DIR is set but unusable, execution timeline stays off: ${error.message}`);
    return null;
  }
}

/** 请求指的是哪个币、买还是卖、哪张报价。 */
function identify(request: FastifyRequest): Row {
  const p = (request.body ?? request.query ?? {}) as Record<string, any>;
  if (!p.baseToken || !p.quoteToken) return { _quote: p.quoteId };
  const coinIsBase = !SOL.has(p.baseToken);
  return { _mint: coinIsBase ? p.baseToken : p.quoteToken, dir: coinIsBase === (p.side === 'BUY') ? 'buy' : 'sell' };
}

/** 线上请求：web3.js 走内置 fetch，Jupiter 客户端走 http 模块，各有一组诊断通道。 */
function watchWire(rec: Recorder): void {
  const wires = new WeakMap<object, { req: Req; row: Row }>();
  const on = (event: string, handler: (message: any) => void) => {
    const source = channel(event);
    source.subscribe((message: unknown) => void rec.guard(() => handler(message)));
    channels.push(source);
  };
  const begin = (request: any, fn: (scope: Scope) => string) => {
    const scope = rec.scopes.getStore();
    if (scope) wires.set(request, { req: scope.req, row: { t: 'wire', c: scope.c, fn: fn(scope), m0: mono() } });
  };
  const end = (request: any, code: number) => {
    const wire = wires.get(request);
    wires.delete(request);
    if (wire) rec.note(wire.req, { ...wire.row, code });
  };
  on('undici:request:create', ({ request }) => begin(request, (scope) => scope.fn ?? 'other'));
  on('undici:request:headers', ({ request, response }) => end(request, response.statusCode));
  on('undici:request:error', ({ request }) => end(request, 0));
  const beginHttp = (request: any) => {
    if (wires.has(request)) return;
    begin(request, () => name(JUPITER, String(request.path).split('?', 1)[0].split('/').pop()!));
  };
  // Node 20 要等字节写进套接字之后才发布 http.client.request.start，对端可能已经收到，量出来会偏短。
  // 所以起点取请求交给连接池的那一刻；不经连接池的才退回用这个通道。
  const pool = http.Agent.prototype as any;
  const { addRequest } = pool;
  pool.addRequest = function (request: any, ...rest: any[]) {
    rec.guard(() => beginHttp(request));
    return addRequest.call(this, request, ...rest);
  };
  on('http.client.request.start', ({ request }) => beginHttp(request));
  on('http.client.response.finish', ({ request, response }) => end(request, response.statusCode));
}

/** app.ts 的唯一挂点。必须先于限流插件调用：被限流的请求在解析正文之前就答完了，不先挂就没有记录。 */
export function registerExecutionTimeline(server: FastifyInstance): void {
  const rec = (recorder = open());
  if (!rec) return;
  watchWire(rec);
  const requests = new WeakMap<object, Req>();
  server.addHook('onRequest', (request, _reply, done) => {
    rec.guard(() => {
      const route = ROUTES[request.url.split('?', 1)[0]];
      if (!route) return;
      const req = { r: ++rec.requests, k: 0, c: 0 };
      requests.set(request, req);
      rec.note(req, { t: 'req', route });
    });
    done();
  });
  // 解析正文会换掉异步上下文，所以上下文开在解析之后。
  server.addHook('preValidation', (request, _reply, done) => {
    const req = requests.get(request);
    if (!req) return done();
    rec.guard(() => rec.note(req, { t: 'body', ...identify(request) }));
    rec.scopes.run({ req }, done);
  });
  server.addHook('onSend', (request, reply, payload, done) => {
    rec.guard(() => {
      const req = requests.get(request);
      if (req) rec.note(req, { t: 'end', code: reply.statusCode, _payload: payload });
    });
    done(null, payload);
  });
  server.addHook('onClose', (_server, done) => rec.close(done));
}

/** 从结果里只取确认级别与有无错误。没查到记 none。 */
function outcome(fn: string, args: any[], result: any): Row {
  if (fn === 'simulateTransaction') return { bad: result?.value?.err != null };
  if (fn === 'getSignatureStatuses') {
    const status = result?.value?.[0];
    return {
      _sig: args[0]?.[0],
      lvl: status ? (status.confirmationStatus ?? 'unknown') : 'none',
      bad: status?.err != null,
    };
  }
  if (fn === 'getTransaction' || fn === 'getParsedTransaction') {
    // 不写级别时用连接的缺省级别，本仓各处建连接都给 confirmed。
    return {
      _sig: args[0],
      lvl: result ? (args[1]?.commitment ?? 'confirmed') : 'none',
      bad: result?.meta?.err != null,
    };
  }
  return {};
}

/** rpc-connection-interceptor.ts 的唯一挂点：量每次节点调用的进出。关着时原样返回。 */
export function timeSolanaConnection(connection: Connection): Connection {
  const rec = recorder;
  if (!rec) return connection;
  return new Proxy(connection, {
    get(target: Connection, prop: string | symbol): any {
      const value = target[prop as keyof Connection] as any;
      if (typeof value !== 'function') return value;
      return (...args: any[]) => {
        const scope = rec.scopes.getStore();
        if (!scope) return value(...args);
        const fn = name(METHODS, String(prop));
        const c = scope.req.c++;
        const m0 = mono();
        if (fn === 'sendRawTransaction') {
          // 交易字节的第 1 至 64 字节是首个签名，发送前就能取到；发送出错时 Gateway 返回的签名是空的。
          rec.guard(() => rec.note(scope.req, { t: 'send', c, m: m0, _bytes: Buffer.from(args[0].slice(1, 65)) }));
        }
        const end = (row: () => Row) => rec.guard(() => rec.note(scope.req, { t: 'fn', c, fn, m0, ...row() }));
        return rec.scopes
          .run({ req: scope.req, c, fn }, () => value(...args))
          .then(
            (result: any) => {
              end(() => outcome(fn, args, result));
              return result;
            },
            (error: any) => {
              end(() => ({ err: errorClass(error) }));
              throw error;
            },
          );
      };
    },
  });
}
