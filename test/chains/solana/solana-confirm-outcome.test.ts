import { PublicKey } from '@solana/web3.js';

jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  redactUrl: (url: string) => url,
}));

import { Solana } from '../../../src/chains/solana/solana';

// Real handleConfirmation down to the receipt fetch; only the node's reply is synthetic.
const SOL = 'So11111111111111111111111111111111111111112';
const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte));
const WALLET = key(1).toBase58();
const MINT = key(2).toBase58();
const SIGNATURE = '5'.repeat(88);
const FEE = 5000;
const RENT = 2039280;

// [account index, token amount before, after]; undefined = the node sent no row for that side
type Row = [number, number | undefined, number | undefined];

function receipt(solBeforeFee: number, rows: Row[], tokenLamports: Record<number, [number, number]> = {}): any {
  const side = (n: 1 | 2) =>
    rows
      .filter((row) => row[n] !== undefined)
      .map((row) => ({
        accountIndex: row[0],
        mint: MINT,
        owner: WALLET,
        uiTokenAmount: {
          amount: String(Math.round(row[n] * 1e6)),
          decimals: 6,
          uiAmount: row[n] === 0 ? null : row[n],
        },
      }));
  const lamports = (n: 0 | 1) => [1, 2].map((index) => (tokenLamports[index] ?? [RENT, RENT])[n]);
  return {
    transaction: {
      signatures: [SIGNATURE],
      message: { accountKeys: [1, 11, 12].map((byte) => ({ pubkey: key(byte) })), instructions: [] },
    },
    meta: {
      err: null,
      fee: FEE,
      preBalances: [5e9, ...lamports(0)],
      postBalances: [5e9 + solBeforeFee - FEE, ...lamports(1)],
      preTokenBalances: side(1),
      postTokenBalances: side(2),
    },
  };
}

function confirm(side: 'BUY' | 'SELL', reply: () => any) {
  const solana: any = Object.create(Solana.prototype);
  solana.connection = { getParsedTransaction: async () => reply() };
  const [tokenIn, tokenOut] = side === 'SELL' ? [MINT, SOL] : [SOL, MINT];
  return solana.handleConfirmation(SIGNATURE, true, {}, tokenIn, tokenOut, WALLET, side);
}

const sold: Row[] = [[1, 1000, 0]];
const filled = (tokenIn: string, tokenOut: string, amountIn: number, amountOut: number, base: number, quote: number) =>
  `{"signature":"${SIGNATURE}","status":1,"data":{"tokenIn":"${tokenIn}","tokenOut":"${tokenOut}",` +
  `"amountIn":${amountIn},"amountOut":${amountOut},"fee":0.000005,` +
  `"baseTokenBalanceChange":${base},"quoteTokenBalanceChange":${quote}}}`;

describe('Solana.handleConfirmation on a landed swap', () => {
  it('reports a real sell and a real buy exactly as before', async () => {
    const sell = await confirm('SELL', () => receipt(240000000, sold));
    expect(JSON.stringify(sell)).toBe(filled(MINT, SOL, 1000, 0.239995, -1000, 0.239995));

    const buy = await confirm('BUY', () => receipt(-240000000 - RENT, [[1, undefined, 1000.123456]], { 1: [0, RENT] }));
    expect(JSON.stringify(buy)).toBe(
      filled(SOL, MINT, 0.24204428000000003, 1000.123456, 1000.123456, -0.24204428000000003),
    );
  });

  it('reports a transaction that failed on chain as failed, with nothing swapped', async () => {
    const failed = receipt(0, [[1, 1000, 1000]]);
    failed.meta.err = { InstructionError: [3, { Custom: 6001 }] };
    const result = await confirm('SELL', () => failed);
    expect(result).toMatchObject({ signature: SIGNATURE, status: -1 });
    expect(result.data).toMatchObject({
      amountIn: 0,
      amountOut: 0,
      baseTokenBalanceChange: 0,
      quoteTokenBalanceChange: 0,
    });
  });

  const withoutError = receipt(240000000, sold);
  delete withoutError.meta.err;
  const other = receipt(240000000, sold);
  other.transaction.signatures = ['4'.repeat(88)];
  // One of the two accounts is ours, but the node does not say so: 1000 only moved from it to our new account
  const movedFromAccountOf = (owner: string | undefined) => {
    const moved = receipt(
      -RENT,
      [
        [1, 1000, 0],
        [2, undefined, 1000],
      ],
      { 2: [0, RENT] },
    );
    [moved.meta.preTokenBalances[0], moved.meta.postTokenBalances[0]].forEach((row) => (row.owner = owner));
    return moved;
  };
  // Only the fee was paid, but the balances are above 2^53 and lose their last digits when the reply is parsed
  const rounded = receipt(0, sold);
  rounded.meta.preBalances[0] = Number('9007199254740993');
  rounded.meta.postBalances[0] = Number('9007199254735993');
  // The first account paid the fee and is not ours; our wallet comes last, lost the tokens and received nothing
  const otherPaysFee = receipt(0, sold);
  otherPaysFee.transaction.message.accountKeys = [9, 11, 12, 1].map((byte) => ({ pubkey: key(byte) }));
  otherPaysFee.meta.preBalances.push(7e9);
  otherPaysFee.meta.postBalances.push(7e9);
  // Only the rent of the closed account came back, but the node says that account never held any
  const rentHidden = receipt(RENT, [[1, 1000, undefined]], { 1: [0, 0] });
  // Only the rent came back, but the node still lists the closed account with a balance of zero
  const closedButListed = receipt(RENT, [[1, 1000, 0]], { 1: [RENT, 0] });
  const failedWithoutFee = receipt(0, [[1, 1000, 1000]]);
  failedWithoutFee.meta.err = { InstructionError: [3, { Custom: 6001 }] };
  delete failedWithoutFee.meta.fee;

  // The wallet burned the token it was asked to sell, and got back SOL that was its own: account 2 is another token
  // account of ours, holding `lamports` before and after
  const burned = (solBeforeFee: number, lamports: [number, number], mint: string) => {
    const reply = receipt(solBeforeFee, sold, { 2: lamports });
    const row = (amount: string) => ({
      accountIndex: 2,
      mint,
      owner: WALLET,
      uiTokenAmount: { amount, decimals: 9, uiAmount: Number(amount) / 1e9 || null },
    });
    reply.meta.preTokenBalances.push(row(String(lamports[0] - RENT)));
    if (lamports[1] > 0) reply.meta.postTokenBalances.push(row(String(lamports[1] - RENT)));
    return reply;
  };
  const wrapped = 500000000;
  // Decimals above 308 made the balance before the sale zero, and the sale negative
  const impossibleDecimals = receipt(240000000, [[1, 0.001, 0.0001]]);
  Object.assign(impossibleDecimals.meta.preTokenBalances[0].uiTokenAmount, { decimals: 309, uiAmount: null });
  Object.assign(impossibleDecimals.meta.postTokenBalances[0].uiTokenAmount, { decimals: 309, uiAmount: 1e-307 });
  // One base unit moved between balances of 144 billion tokens, where the reported numbers change the other way
  const hugeBalances = (from: [string, string], to: [string, string], solBeforeFee: number) => {
    const reply = receipt(solBeforeFee, [
      [1, 1, 1],
      [2, 1, 1],
    ]);
    const amounts = (raw: string) => ({ amount: raw, decimals: 6, uiAmount: Number(raw) / 1e6 });
    reply.meta.preTokenBalances.forEach((row: any, i: number) => (row.uiTokenAmount = amounts(from[i])));
    reply.meta.postTokenBalances.forEach((row: any, i: number) => (row.uiTokenAmount = amounts(to[i])));
    return reply;
  };
  const before: [string, string] = ['144115188075855976', '144115188075856008'];
  const after: [string, string] = ['144115188075855986', '144115188075855997'];

  it.each<[string, 'BUY' | 'SELL', () => any]>([
    ['the decimals do not fit in one byte', 'SELL', () => impossibleDecimals],
    ['a sale is too small to report next to the balance', 'SELL', () => hugeBalances(before, after, 240000000)],
    ['a purchase is too small to report next to the balance', 'BUY', () => hugeBalances(after, before, -240000000)],
    ['tokens burned, rent of another token back', 'SELL', () => burned(RENT, [RENT, 0], key(3).toBase58())],
    ['tokens burned, wrapped SOL closed', 'SELL', () => burned(wrapped + RENT, [wrapped + RENT, 0], SOL)],
    ['tokens burned, wrapped SOL reopened', 'SELL', () => burned(wrapped, [wrapped + RENT, RENT], SOL)],
    ['no error but nothing moved', 'SELL', () => receipt(0, [[1, 1000, 1000]])],
    ['the receipt is not available', 'SELL', () => null],
    [
      'the receipt fetch is rate limited',
      'SELL',
      () => {
        throw Object.assign(new Error('429 Too Many Requests'), { statusCode: 429 });
      },
    ],
    ['the receipt belongs to another transaction', 'SELL', () => other],
    ['the receipt has no error field', 'SELL', () => withoutError],
    ['the receipt failed but has no fee', 'SELL', () => failedWithoutFee],
    ['the node left out a token balance', 'SELL', () => receipt(240000000, [[1, 1000, undefined]])],
    ['a token row does not say whose it is', 'BUY', () => movedFromAccountOf(undefined)],
    ['the owner of a token row is not an address', 'BUY', () => movedFromAccountOf(' ')],
    ['somebody else paid the fee and we received nothing', 'SELL', () => otherPaysFee],
    ['a closed account is said to have held no lamports', 'SELL', () => rentHidden],
    ['a closed account is still listed', 'SELL', () => closedButListed],
    ['the lamports are too large to be exact', 'SELL', () => rounded],
    [
      'tokens only moved between our own accounts',
      'BUY',
      () =>
        receipt(-240000000, [
          [1, 0.3, 0],
          [2, 0.1, 0.4],
        ]),
    ],
  ])('says unknown and keeps the signature: %s', async (_name, side, reply) => {
    const result = await confirm(side, reply);
    expect(result).toEqual({ signature: SIGNATURE, status: 0, data: undefined });
  });

  it('counts all accounts, keeps the sign, and does not count refunded rent as proceeds', async () => {
    const second = await confirm('SELL', () =>
      receipt(240000000, [
        [1, 50, 50],
        [2, 1000, 0],
      ]),
    );
    expect(second.data).toMatchObject({ amountIn: 1000, amountOut: 0.239995 });

    const closed = await confirm('SELL', () => receipt(1000 + RENT, [[1, 1000, undefined]], { 1: [RENT, 0] }));
    expect(closed).toMatchObject({ status: 1, data: { amountIn: 1000 } });
    expect(closed.data.amountOut).toBeCloseTo(-0.000004, 12); // earned 1000 lamports, paid a 5000 lamport fee
  });

  // PumpSwap closes the wrapped SOL account after every sale, also one that was there before
  it('does not count SOL that was already ours as proceeds of a real sale', async () => {
    const wrappedSol = await confirm('SELL', () => burned(240000000 + wrapped + RENT, [wrapped + RENT, 0], SOL));
    expect(wrappedSol).toMatchObject({ status: 1, data: { amountIn: 1000 } });
    expect(wrappedSol.data.amountOut).toBeCloseTo(0.239995, 12);
  });

  // Known limit, accepted for offline work only: the balances of this receipt are those of a real sale. If this test
  // fails the limit has moved; update the merge note.
  it('still reports burned tokens as sold when somebody else sent SOL in the same transaction', async () => {
    const gift = await confirm('SELL', () => receipt(10000000, sold));
    expect(gift).toMatchObject({ status: 1, data: { amountIn: 1000, amountOut: 0.009995 } });
  });
});
