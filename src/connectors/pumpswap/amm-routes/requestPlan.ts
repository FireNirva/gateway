import { GLOBAL_CONFIG_PDA, PUMP_AMM_FEE_CONFIG_PDA, SwapSolanaState } from '@pump-fun/pump-swap-sdk';
import {
  AccountLayout,
  getAssociatedTokenAddressSync,
  MintLayout,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { BlockhashWithExpiryBlockHeight, Connection, PublicKey } from '@solana/web3.js';
import BN from 'bn.js';

import { ReadRetryBudget } from '../../../chains/solana/readRetryBudget';
import { Solana } from '../../../chains/solana/solana';
import { logger } from '../../../services/logger';
import { PumpSwap } from '../pumpswap';

/**
 * Opt-in request plans for the direct PumpSwap swap. The baseline waits for six
 * RPC round trips one after another before the transaction is first sent. Set
 * GATEWAY_PUMPSWAP_REQUEST_PLAN and restart to use fewer:
 *
 *   merged-read   one account read instead of three                 4 round trips
 *   parallel      + priority fee and blockhash next to that read    3 round trips
 *
 * Unset, empty or any other value keeps the baseline. No plan caches anything
 * between orders, changes the transaction, or touches anything from the simulation on.
 * Under parallel, the account read and the blockhash share one set of rate-limit
 * retries per order (ReadRetryBudget); every other request keeps those of web3.js.
 */
const PLAN_ENV = 'GATEWAY_PUMPSWAP_REQUEST_PLAN';
const REDUCED_PLANS = ['merged-read', 'parallel'] as const;

export type RequestPlan = 'baseline' | (typeof REDUCED_PLANS)[number];

/** What a plan already requested. Every field left unset is requested by the caller, as in the baseline. */
export interface PrefetchedRequests {
  swapState?: SwapSolanaState;
  priorityFee?: Promise<number>;
  latestBlockhash?: Promise<BlockhashWithExpiryBlockHeight>;
  /** Call once the order is over, whatever its outcome: a prefetch may still be waiting to retry. */
  stopRetries?: () => void;
}

/** An order may only trade a pool whose base mint is the requested token. */
export function isPoolBaseMint(baseToken: string, poolBaseMint: string): boolean {
  return baseToken === poolBaseMint;
}

function selectRequestPlan(): RequestPlan {
  const value = process.env[PLAN_ENV];
  if (!value) return 'baseline';
  const plan = REDUCED_PLANS.find((name) => name === value);
  if (!plan) logger.warn(`${PLAN_ENV}=${JSON.stringify(value)} is not a known request plan, using baseline`);
  return plan ?? 'baseline';
}

function parsePublicKey(value: string): PublicKey | null {
  try {
    return new PublicKey(value);
  } catch {
    return null;
  }
}

/**
 * Read everything `OnlinePumpAmmSdk.swapSolanaState` reads, in one request. The
 * token program of the mint is not known up front, so the accounts of both are
 * read and the mint's owner picks. Returns a reason instead of a state whenever
 * the result could differ from the SDK's own three reads. A failed read throws.
 */
async function readSwapState(
  connection: Connection,
  pumpswap: PumpSwap,
  poolKey: PublicKey,
  user: PublicKey,
  baseToken: string,
  mint: PublicKey,
): Promise<SwapSolanaState | string> {
  const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
  const quoteVault = getAssociatedTokenAddressSync(NATIVE_MINT, poolKey, true, TOKEN_PROGRAM_ID);
  const userQuote = getAssociatedTokenAddressSync(NATIVE_MINT, user, true, TOKEN_PROGRAM_ID);
  const baseVaults = programs.map((program) => getAssociatedTokenAddressSync(mint, poolKey, true, program));
  const userBases = programs.map((program) => getAssociatedTokenAddressSync(mint, user, true, program));

  const [globalConfigInfo, feeConfigInfo, poolInfo, mintInfo, wsolInfo, quoteVaultInfo, userQuoteInfo, ...tokenInfos] =
    await connection.getMultipleAccountsInfo([
      GLOBAL_CONFIG_PDA,
      PUMP_AMM_FEE_CONFIG_PDA,
      poolKey,
      mint,
      NATIVE_MINT,
      quoteVault,
      userQuote,
      ...baseVaults,
      ...userBases,
    ]);

  try {
    if (!globalConfigInfo || !poolInfo) return 'required account missing';
    const sdk = pumpswap.offlineSdk;
    const pool = sdk.decodePool(poolInfo);
    if (!isPoolBaseMint(baseToken, pool.baseMint.toBase58())) return 'pool base mint is not baseToken';
    if (!pool.quoteMint.equals(NATIVE_MINT)) return 'pool quote mint is not WSOL';

    if (!mintInfo || !wsolInfo) return 'required account missing';
    const i = programs.findIndex((program) => program.equals(mintInfo.owner));
    if (i < 0) return 'base mint is not owned by a token program';
    if (
      !wsolInfo.owner.equals(TOKEN_PROGRAM_ID) ||
      !pool.poolQuoteTokenAccount.equals(quoteVault) ||
      !pool.poolBaseTokenAccount.equals(baseVaults[i])
    ) {
      return 'pool vault is not at its canonical address';
    }

    const baseVaultInfo = tokenInfos[i];
    if (!baseVaultInfo || !quoteVaultInfo) return 'required account missing';
    return {
      globalConfig: sdk.decodeGlobalConfig(globalConfigInfo),
      feeConfig: feeConfigInfo ? sdk.decodeFeeConfig(feeConfigInfo) : null,
      poolKey,
      poolAccountInfo: poolInfo,
      pool,
      poolBaseAmount: new BN(AccountLayout.decode(new Uint8Array(baseVaultInfo.data)).amount.toString()),
      poolQuoteAmount: new BN(AccountLayout.decode(new Uint8Array(quoteVaultInfo.data)).amount.toString()),
      baseTokenProgram: mintInfo.owner,
      quoteTokenProgram: wsolInfo.owner,
      baseMint: pool.baseMint,
      baseMintAccount: MintLayout.decode(new Uint8Array(mintInfo.data)),
      user,
      userBaseTokenAccount: userBases[i],
      userQuoteTokenAccount: userQuote,
      userBaseAccountInfo: tokenInfos[programs.length + i],
      userQuoteAccountInfo: userQuoteInfo,
    };
  } catch {
    return 'account data could not be decoded';
  }
}

/**
 * Run the configured plan up to the point where the pool state is known. When
 * the merged read cannot stand in for the SDK's reads, everything fetched for
 * this order is dropped and the caller goes through the baseline requests.
 */
export async function prefetchRequests(
  solana: Solana,
  pumpswap: PumpSwap,
  poolKey: PublicKey,
  user: PublicKey,
  baseToken: string,
): Promise<PrefetchedRequests> {
  const plan = selectRequestPlan();
  const mint = plan === 'baseline' ? null : parsePublicKey(baseToken);
  if (!mint) {
    const reason = plan === 'baseline' ? '' : ` (${plan} not used: baseToken is not a public key)`;
    logger.info(`PumpSwap request plan: baseline${reason}`);
    return {};
  }

  const reads = plan === 'merged-read' ? null : new ReadRetryBudget(solana.connection);
  const stateRead = readSwapState((reads ?? solana).connection, pumpswap, poolKey, user, baseToken, mint);
  const prefetched: PrefetchedRequests = {};
  if (reads) {
    prefetched.priorityFee = solana.estimateGasPrice();
    prefetched.latestBlockhash = reads.connection.getLatestBlockhash('confirmed');
    prefetched.stopRetries = () => reads.close();
    // The caller awaits these in baseline order and may stop at an earlier failure.
    prefetched.priorityFee.catch(() => undefined);
    prefetched.latestBlockhash.catch(() => undefined);
  }

  let state: SwapSolanaState | string;
  try {
    state = await stateRead;
  } catch (e) {
    reads?.close();
    logger.warn(`PumpSwap request plan: ${plan} (account read failed)`);
    throw e;
  }
  if (typeof state === 'string') {
    reads?.close();
    logger.warn(`PumpSwap request plan: baseline (${plan} fell back: ${state})`);
    return {};
  }
  reads?.acceptAccounts();
  logger.info(`PumpSwap request plan: ${plan}`);
  return { ...prefetched, swapState: state };
}
