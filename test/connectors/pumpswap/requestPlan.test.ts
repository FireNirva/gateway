import {
  GLOBAL_CONFIG_PDA,
  OFFLINE_PUMP_AMM_PROGRAM,
  OnlinePumpAmmSdk,
  PUMP_AMM_FEE_CONFIG_PDA,
  PUMP_AMM_PROGRAM_ID,
  PumpAmmSdk,
} from '@pump-fun/pump-swap-sdk';
import {
  AccountLayout,
  getAssociatedTokenAddressSync,
  MintLayout,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import BN from 'bn.js';

import { Solana } from '../../../src/chains/solana/solana';
import { executeSwap } from '../../../src/connectors/pumpswap/amm-routes/executeSwap';
import { PumpSwap } from '../../../src/connectors/pumpswap/pumpswap';

jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  redactUrl: (url: string) => url,
}));

// The reads of an order go to the fake connection below. When they are retried is tested with ReadRetryBudget itself.
// The blockhash comes as it does from a node that limited its first request: only once the accounts are accepted.
const mockStopRetries = jest.fn();
jest.mock('../../../src/chains/solana/readRetryBudget', () => ({
  ReadRetryBudget: class {
    acceptAccounts: () => void;
    close = () => mockStopRetries();
    readonly connection: unknown;
    constructor(shared: any) {
      const accepted = new Promise<void>((resolve) => (this.acceptAccounts = resolve));
      const getLatestBlockhash = async (commitment: string) => {
        const blockhash = await shared.getLatestBlockhash(commitment);
        await accepted;
        return blockhash;
      };
      this.connection = { getMultipleAccountsInfo: shared.getMultipleAccountsInfo, getLatestBlockhash };
    }
  },
}));

const PLAN_ENV = 'GATEWAY_PUMPSWAP_REQUEST_PLAN';
const PLANS = ['merged-read', 'parallel'];
const READ = 'getMultipleAccountsInfo';
const HASH = 'getLatestBlockhash';

// Synthetic accounts only: public keys without a private key, nothing leaves the process.
const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const [user, pool, mint, otherMint] = [1, 2, 3, 4].map(key);
const ata = (token: PublicKey, owner: PublicKey, program = TOKEN_PROGRAM_ID) =>
  getAssociatedTokenAddressSync(token, owner, true, program);
const account = (data: any, owner: PublicKey) => ({ data, owner, lamports: 1, executable: false, rentEpoch: 0 });

function tokenAccount(token: PublicKey, owner: PublicKey, amount: bigint, program: PublicKey) {
  const data: any = Buffer.alloc(AccountLayout.span);
  const unset = { delegateOption: 0, delegate: PublicKey.default, isNativeOption: 0, isNative: 0n } as const;
  const rest = { delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default } as const;
  AccountLayout.encode({ mint: token, owner, amount, state: 1, ...unset, ...rest }, data);
  return account(data, program);
}

function mintAccount(decimals: number, program: PublicKey) {
  const data: any = Buffer.alloc(MintLayout.span);
  const authorities = { mintAuthority: PublicKey.default, freezeAuthority: PublicKey.default };
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      freezeAuthorityOption: 0,
      supply: 10n ** 15n,
      decimals,
      isInitialized: true,
      ...authorities,
    },
    data,
  );
  return account(data, program);
}

async function poolAccounts(program: PublicKey, quoteReserve: bigint) {
  const encode = (name: string, value: any): Promise<any> =>
    OFFLINE_PUMP_AMM_PROGRAM.coder.accounts.encode(name, value);
  const bps = (n: number) => new BN(n);
  const fees = { lpFeeBps: bps(20), protocolFeeBps: bps(5), creatorFeeBps: bps(95) };
  const [baseVault, quoteVault] = [ata(mint, pool, program), ata(NATIVE_MINT, pool)];
  const globalConfig = await encode('globalConfig', {
    admin: key(10),
    lpFeeBasisPoints: bps(20),
    protocolFeeBasisPoints: bps(5),
    disableFlags: 0,
    protocolFeeRecipients: Array.from({ length: 8 }, (_, i) => key(20 + i)),
    coinCreatorFeeBasisPoints: bps(5),
    adminSetCoinCreatorAuthority: key(11),
    whitelistPda: key(12),
    reservedFeeRecipient: key(13),
    mayhemModeEnabled: false,
    reservedFeeRecipients: Array.from({ length: 7 }, (_, i) => key(30 + i)),
    isCashbackEnabled: false,
    buybackFeeRecipients: Array.from({ length: 8 }, (_, i) => key(40 + i)),
    buybackBasisPoints: bps(0),
  });
  const feeConfig = await encode('feeConfig', {
    bump: 1,
    admin: key(10),
    flatFees: fees,
    feeTiers: [{ marketCapLamportsThreshold: bps(0), fees }],
  });
  const poolData = await encode('pool', {
    poolBump: 1,
    index: 0,
    creator: key(14),
    baseMint: mint,
    quoteMint: NATIVE_MINT,
    lpMint: key(15),
    poolBaseTokenAccount: baseVault,
    poolQuoteTokenAccount: quoteVault,
    lpSupply: bps(1000),
    coinCreator: key(16),
    isMayhemMode: false,
    isCashbackCoin: false,
  });
  const entries: [PublicKey, ReturnType<typeof account>][] = [
    [GLOBAL_CONFIG_PDA, account(globalConfig, PUMP_AMM_PROGRAM_ID)],
    [PUMP_AMM_FEE_CONFIG_PDA, account(feeConfig, PUMP_AMM_PROGRAM_ID)],
    [pool, account(poolData, PUMP_AMM_PROGRAM_ID)],
    [mint, mintAccount(6, program)],
    [NATIVE_MINT, mintAccount(9, TOKEN_PROGRAM_ID)],
    [baseVault, tokenAccount(mint, pool, 200_000_000_000_000n, program)],
    [quoteVault, tokenAccount(NATIVE_MINT, pool, quoteReserve, TOKEN_PROGRAM_ID)],
    [ata(mint, user, program), tokenAccount(mint, user, 5_000_000_000n, program)],
  ];
  return new Map(entries.map(([address, value]) => [address.toBase58(), value]));
}

describe('PumpSwap request plan', () => {
  let accounts: Awaited<ReturnType<typeof poolAccounts>>;
  let requests: string[];
  let fail: Record<string, Error>;
  let sent: { message: string; otherArguments: unknown[] }[];

  const request = async <T>(name: string, value: () => T): Promise<T> => {
    requests.push(name);
    await new Promise((resolve) => setImmediate(resolve));
    if (fail[name]) throw fail[name];
    return value();
  };

  beforeEach(async () => {
    accounts = await poolAccounts(TOKEN_PROGRAM_ID, 85_000_000_000n);
    [requests, fail, sent] = [[], {}, []];
    const connection: any = {
      getMultipleAccountsInfo: (keys: PublicKey[]) =>
        request(READ, () => keys.map((address) => accounts.get(address.toBase58()) ?? null)),
      getLatestBlockhash: () => request(HASH, () => ({ blockhash: key(5).toBase58(), lastValidBlockHeight: 1000 })),
    };
    const solana: any = {
      connection,
      estimateGasPrice: async () => 0.1,
      getToken: async () => null,
      simulateWithErrorHandling: () => request('simulate', () => undefined),
      sendAndConfirmRawTransaction: async (tx: VersionedTransaction, ...otherArguments: unknown[]) => {
        sent.push({ message: Array.from(tx.message.serialize()).join(), otherArguments });
        return { confirmed: true, signature: 'signature', txData: {} };
      },
      handleConfirmation: async () => ({ signature: 'signature', status: 1 }),
    };
    const pumpswap: any = {
      solana,
      onlineSdk: new OnlinePumpAmmSdk(connection),
      offlineSdk: new PumpAmmSdk(),
      assertValidPool: (address: string) => new PublicKey(address),
      prepareWallet: async () => ({ wallet: null, isHardwareWallet: false }),
      signTransaction: async (tx: VersionedTransaction) => tx,
    };
    jest.spyOn(Solana, 'getInstance').mockResolvedValue(solana);
    jest.spyOn(PumpSwap, 'getInstance').mockResolvedValue(pumpswap);
    jest.spyOn(Math, 'random').mockReturnValue(0.4); // the SDK picks fee recipients at random
  });

  afterEach(() => {
    delete process.env[PLAN_ENV];
    jest.restoreAllMocks();
  });

  const swap = (
    plan: string | undefined,
    side: 'BUY' | 'SELL',
    baseToken = mint,
    amount = side === 'BUY' ? 0.19 : 1000,
  ) => {
    if (plan === undefined) delete process.env[PLAN_ENV];
    else process.env[PLAN_ENV] = plan;
    [requests, sent] = [[], []];
    return executeSwap('mainnet-beta', user.toBase58(), baseToken.toBase58(), 'SOL', amount, side, pool.toBase58(), 2);
  };

  // The shared send function gets the transaction and nothing else. A plan that also handed it the signed
  // expiry height skipped the last blockhash request, and an order whose node had failed was sent anyway.
  it.each([
    ['SPL Token', TOKEN_PROGRAM_ID],
    ['Token-2022', TOKEN_2022_PROGRAM_ID],
  ])('sends the baseline transaction with fewer requests (%s)', async (_name, program) => {
    accounts = await poolAccounts(program, 85_000_000_000n);
    for (const side of ['BUY', 'SELL'] as const) {
      await swap(undefined, side);
      const baseline = sent;
      expect(baseline).toEqual([{ message: expect.any(String), otherArguments: [] }]);
      for (const plan of [undefined, '', 'Parallel', 'single-blockhash', ...PLANS]) {
        await swap(plan, side);
        const reduced = PLANS.includes(plan);
        expect(requests).toEqual([...(reduced ? [READ] : [READ, READ, READ]), HASH, 'simulate']);
        expect(sent).toEqual(baseline);
      }
    }
  });

  it.each(PLANS)('sends nothing and reports the baseline error when a request fails (%s)', async (plan) => {
    const rateLimited = Object.assign(new Error('rate limit'), { statusCode: 429 });
    const dropped = new Error('socket hang up');
    fail = { [READ]: rateLimited, [HASH]: dropped };
    await expect(swap(plan, 'SELL')).rejects.toBe(rateLimited);
    fail = { [HASH]: dropped };
    await expect(swap(plan, 'SELL')).rejects.toBe(dropped);
    fail = { simulate: dropped };
    await expect(swap(plan, 'SELL')).rejects.toBe(dropped);
    expect(sent).toEqual([]);
  });

  it.each(PLANS)('rejects a pool of another mint through the baseline path (%s)', async (plan) => {
    await expect(swap(plan, 'SELL', otherMint)).rejects.toMatchObject({ statusCode: 400 });
    expect(requests.filter((name) => name === READ)).toHaveLength(4);
    expect(sent).toEqual([]);
  });

  it.each(PLANS)('reads the pool again for the next order of the same mint (%s)', async (plan) => {
    await swap(plan, 'SELL');
    const first = sent[0].message;
    accounts = await poolAccounts(TOKEN_PROGRAM_ID, 170_000_000_000n);
    await swap(plan, 'SELL');
    const second = sent[0].message;
    await swap(undefined, 'SELL');
    expect(second).not.toBe(first);
    expect(second).toBe(sent[0].message);
  });

  // An order can still fail between its account read and its blockhash. A blockhash waiting
  // to be retried then went on asking the rate-limited node after the order was answered.
  it('stops the retries of its reads when the order is over, sent or not', async () => {
    const stopsAfter = async (order: Promise<unknown>) => {
      mockStopRetries.mockClear();
      await order.catch(() => undefined);
      return mockStopRetries.mock.calls.length > 0;
    };
    expect(await stopsAfter(swap('parallel', 'SELL'))).toBe(true);
    expect(await stopsAfter(swap('parallel', 'SELL', mint, 1e-12))).toBe(true);
    expect(requests).toEqual([READ, HASH]);
    expect(await stopsAfter(swap('parallel', 'SELL', otherMint))).toBe(true);
    fail = { [READ]: new Error('socket hang up') };
    expect(await stopsAfter(swap('parallel', 'SELL'))).toBe(true);
  });
});
