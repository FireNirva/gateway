import { PublicKey, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';

import { Solana } from '../../../src/chains/solana/solana';
import { logger } from '../../../src/services/logger';

jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  redactUrl: (url: string) => url,
}));

const payer = new PublicKey(Buffer.alloc(32, 1));
const blockhash = new PublicKey(Buffer.alloc(32, 2)).toBase58();

const transfer = SystemProgram.transfer({ fromPubkey: payer, toPubkey: payer, lamports: 1 });

const versioned = () =>
  new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: [transfer],
    }).compileToV0Message(),
  );

// Stands in for a signed legacy transaction: no key exists, so the signature check is left out.
const legacy = () => {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash } as any).add(transfer);
  const serialize = tx.serialize.bind(tx);
  tx.serialize = () => serialize({ requireAllSignatures: false, verifySignatures: false });
  return tx;
};

describe('sendAndConfirmRawTransaction expiry height', () => {
  let calls: string[];
  let solana: Solana;

  beforeEach(() => {
    calls = [];
    const call = (name: string, value: any) => async (arg?: any) => {
      calls.push(name === 'getLatestBlockhash' ? `${name}(${arg ?? ''})` : name);
      return value;
    };
    solana = Object.assign(Object.create(Solana.prototype), {
      config: { confirmRetryInterval: 0.001, confirmRetryCount: 1 },
      connection: {
        getLatestBlockhash: call('getLatestBlockhash', { blockhash, lastValidBlockHeight: 2000 }),
        sendRawTransaction: call('sendRawTransaction', 'signature'),
        getSignatureStatuses: call('getSignatureStatuses', { value: [null] }),
        getBlockHeight: call('getBlockHeight', 1500),
      },
    });
    jest.clearAllMocks();
  });

  const expiryWarnings = () =>
    (logger.warn as jest.Mock).mock.calls.filter(([message]) => /Blockhash expired/.test(message)).length;
  const polling = ['sendRawTransaction', 'getSignatureStatuses', 'getBlockHeight'];

  it.each([
    ['versioned', versioned, []],
    ['legacy', legacy, ['getLatestBlockhash()']],
  ])('fetches a fresh height by default and skips it when given one (%s)', async (_name, transaction, prepare) => {
    const pending = { confirmed: false, signature: 'signature', txData: null };

    await expect(solana.sendAndConfirmRawTransaction(transaction())).resolves.toEqual(pending);
    expect(calls).toEqual([...prepare, 'getLatestBlockhash(confirmed)', ...polling]);
    expect(expiryWarnings()).toBe(0); // 1500 has not passed the fresh height, 2000

    calls = [];
    await expect(solana.sendAndConfirmRawTransaction(transaction(), 1000)).resolves.toEqual(pending);
    expect(calls).toEqual([...prepare, ...polling]);
    expect(expiryWarnings()).toBe(1); // but it has passed the signed one, 1000
  });
});
