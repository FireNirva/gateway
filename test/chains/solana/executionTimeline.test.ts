/**
 * 执行计时的不变量：关时原样返回、不挂钩子、不建文件；开着时写出每次请求的开始与结束；
 * 接收端堵死时照常应答、照常抛出发送异常，队列有上限。
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import Fastify from 'fastify';

const ROUTE = '/trading/swap/execute';
const payload = { baseToken: 'mint', quoteToken: 'SOL', side: 'SELL', amount: '1' };
const raw = new Uint8Array(80).fill(7);

function load(dir: string | undefined, stuck = false) {
  jest.resetModules();
  if (dir === undefined) delete process.env.EXECUTION_TIMELINE_DIR;
  else process.env.EXECUTION_TIMELINE_DIR = dir;
  if (stuck) {
    const never = () => {
      const sink: any = new EventEmitter();
      sink.stdin = Object.assign(new EventEmitter(), { write: () => false, end: () => undefined });
      sink.unref = () => undefined;
      return sink;
    };
    jest.doMock('child_process', () => ({ ...jest.requireActual('child_process'), spawn: never }));
  } else {
    jest.dontMock('child_process');
  }
  return require('../../../src/chains/solana/executionTimeline');
}

/** 一个只有发送的小路由，走真实的 Fastify 与钩子。 */
async function serve(timeline: any, send: () => Promise<string>) {
  const app = Fastify();
  timeline.registerExecutionTimeline(app);
  const connection: any = { sendRawTransaction: send };
  const timed = timeline.timeSolanaConnection(connection);
  app.post(ROUTE, async () => ({ signature: await timed.sendRawTransaction(raw), status: 1, data: { amountOut: 1 } }));
  await app.ready();
  return { app, connection, timed };
}

describe('executionTimeline', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-'));
  });
  afterEach(() => {
    delete process.env.EXECUTION_TIMELINE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([undefined, '', 'relative', '/nonexistent-dir', 'no-salt'])('stays off for %p', async (value) => {
    const { app, connection, timed } = await serve(load(value === 'no-salt' ? dir : value), async () => 'sig');
    expect(timed).toBe(connection);
    const reply = await app.inject({ method: 'POST', url: ROUTE, payload });
    expect(reply.json().signature).toBe('sig');
    expect(fs.readdirSync(dir)).toEqual([]);
    await app.close();
  });

  it('writes start, send and end of a request without plain identities', async () => {
    fs.writeFileSync(path.join(dir, 'salt'), new Uint8Array(32).fill(1));
    const { app } = await serve(load(dir), async () => 'sig');
    await app.inject({ method: 'POST', url: ROUTE, payload });
    await app.close();
    const text = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.jsonl'))!), 'utf8');
    const rows = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows.map((r) => r.t)).toEqual(['open', 'req', 'body', 'send', 'fn', 'end', 'close']);
    expect(rows.map((r) => r.q)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(text).not.toMatch(/"mint"\s*:\s*"mint"|"sig":"sig"/);
  });

  it('keeps answering and rethrowing while the receiver is stuck, with a bounded queue', async () => {
    fs.writeFileSync(path.join(dir, 'salt'), new Uint8Array(32).fill(1));
    const timeline = load(dir, true);
    timeline.LIMITS.queue = 8;
    const failure = Object.assign(new Error('boom'), { statusCode: 429 });
    let sent = 0;
    const { app } = await serve(timeline, async () => {
      sent += 1;
      if (sent % 2) throw failure;
      return 'sig';
    });
    const codes: number[] = [];
    for (let i = 0; i < 20; i++) codes.push((await app.inject({ method: 'POST', url: ROUTE, payload })).statusCode);
    expect(sent).toBe(20);
    expect(codes).toEqual(Array.from({ length: 20 }, (_, i) => (i % 2 ? 200 : 429)));
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
