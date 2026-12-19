// Real transactions the server built (mainnet accounts, throwaway mint keys; never sent), and tampered copies of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { checkTx, parseTx, PROGRAMS } from '../lib/txcheck.js';

const samples = JSON.parse(fs.readFileSync(new URL('./fixtures/prepared-txs.json', import.meta.url), 'utf8'));
const bytes = (s) => Buffer.from(s.tx, 'base64');
const wantOf = (s) => (s.kind === 'claim'
  ? { kind: 'claim', payer: s.payer }
  : { kind: 'launch', payer: s.payer, mint: s.mint, devBuyLamports: BigInt(s.devBuy), name: s.name, symbol: s.symbol, rewards: s.holders ? 'holders' : 'deployer' });

test('every transaction the server prepares passes', () => {
  for (const s of samples) assert.doesNotThrow(() => checkTx(bytes(s), wantOf(s)), s.label);
});

test('the parser reads legacy and v0 transactions with lookup tables', () => {
  const withLut = samples.find((s) => s.label === 'edge-dev');
  const t = parseTx(bytes(withLut));
  assert.equal(t.version, 0);
  assert.equal(t.lookups.length, 2);
});

test('a different payer, mint, name or rewards choice is refused', () => {
  const s = samples.find((x) => x.label === 'sol');
  const w = wantOf(s);
  assert.throws(() => checkTx(bytes(s), { ...w, payer: Keypair.generate().publicKey.toBase58() }), /not the one paying/);
  assert.throws(() => checkTx(bytes(s), { ...w, mint: Keypair.generate().publicKey.toBase58() }), /new token address/);
  assert.throws(() => checkTx(bytes(s), { ...w, name: 'Other' }), /name or ticker/);
  assert.throws(() => checkTx(bytes(s), { ...w, rewards: 'deployer' }), /creator fee/);
});

test('a dev buy larger than the one entered is refused', () => {
  for (const label of ['sol-dev', 'edge-dev']) {
    const s = samples.find((x) => x.label === label);
    assert.throws(() => checkTx(bytes(s), { ...wantOf(s), devBuyLamports: 50_000_000n }), /dev buy|more SOL/, label);
  }
});

// a copy of a sample with one more instruction, re-compiled (samples without lookup tables only)
function withExtra(s, ix) {
  const tx = VersionedTransaction.deserialize(bytes(s));
  const msg = TransactionMessage.decompile(tx.message);
  msg.instructions.push(ix);
  const out = new VersionedTransaction(msg.compileToV0Message());
  return out.serialize();
}

test('an added token transfer, SOL transfer or unknown program is refused', () => {
  const s = samples.find((x) => x.label === 'sol'), payer = new PublicKey(s.payer);
  const stranger = Keypair.generate().publicKey;
  const tokenTransfer = new TransactionInstruction({ programId: new PublicKey(PROGRAMS.token), keys: [{ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }, { pubkey: stranger, isSigner: false, isWritable: true }, { pubkey: payer, isSigner: true, isWritable: false }], data: Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0]) });
  assert.throws(() => checkTx(withExtra(s, tokenTransfer), wantOf(s)), /moves or approves tokens/);
  const solTransfer = SystemProgram.transfer({ fromPubkey: payer, toPubkey: stranger, lamports: 1_000_000_000 });
  assert.throws(() => checkTx(withExtra(s, solTransfer), wantOf(s)), /more SOL/);
  const other = new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.from([1]) });
  assert.throws(() => checkTx(withExtra(s, other), wantOf(s)), /does not use/);
});

test('a claim may not call launch instructions or move SOL', () => {
  const s = samples.find((x) => x.kind === 'claim');
  const solTransfer = SystemProgram.transfer({ fromPubkey: new PublicKey(s.payer), toPubkey: Keypair.generate().publicKey, lamports: 1 });
  assert.throws(() => checkTx(withExtra(s, solTransfer), wantOf(s)), /moves SOL/);
});
