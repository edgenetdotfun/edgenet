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
  assert.throws(() => checkTx(withExtra(s, solTransfer), wantOf(s)), /not yours/);
  const other = new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.from([1]) });
  assert.throws(() => checkTx(withExtra(s, other), wantOf(s)), /does not use/);
});

test('a claim may not call launch instructions or move SOL', () => {
  const s = samples.find((x) => x.kind === 'claim');
  const solTransfer = SystemProgram.transfer({ fromPubkey: new PublicKey(s.payer), toPubkey: Keypair.generate().publicKey, lamports: 1 });
  assert.throws(() => checkTx(withExtra(s, solTransfer), wantOf(s)), /moves SOL/);
});

// where each instruction's account indexes and data sit in the raw bytes, to tamper with a copy in place (works on
// transactions with lookup tables, which cannot be decompiled here)
function layout(buf) {
  let i = 0;
  const sv = () => { let v = 0, sh = 0, b; do { b = buf[i++]; v |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80); return v; };
  const nSig = sv(); i += 64 * nSig;
  if (buf[i] & 0x80) i++;
  i += 3;
  const nKeys = sv(); i += 32 * nKeys + 32;
  return Array.from({ length: sv() }, () => {
    const program = buf[i++], nAcc = sv(); const accounts = i; i += nAcc;
    const nData = sv(); const data = i; i += nData;
    return { program, accounts, data };
  });
}
const tamper = (label, fn) => { const s = samples.find((x) => x.label === label), b = Buffer.from(bytes(s)); fn(b, layout(b), parseTx(b)); return [b, wantOf(s)]; };
const find = (t, program, first) => t.instructions.findIndex((ix) => t.keys[ix.programIndex] === program && (first == null || ix.data[0] === first));

test('the dev buy SOL cannot go to an account that is not yours', () => {
  const [b, w] = tamper('edge-dev', (b, L, t) => { const n = find(t, PROGRAMS.system); b[L[n].accounts + 1] = 9; }); // a pool account
  assert.throws(() => checkTx(b, w), /not yours/);
});

test('the dev buy must buy the new token into your own account, with a minimum out', () => {
  let [b, w] = tamper('sol-dev', (b, L, t) => { const n = find(t, PROGRAMS.pump, 56); b[L[n].accounts + 5] = 7; });
  assert.throws(() => checkTx(b, w), /new token into your wallet/);
  [b, w] = tamper('sol-dev', (b, L, t) => { const n = find(t, PROGRAMS.pump, 56); b[L[n].accounts + 2] = 2; });
  assert.throws(() => checkTx(b, w), /new token into your wallet/);
  [b, w] = tamper('sol-dev', (b, L, t) => { const n = find(t, PROGRAMS.pump, 56); b.fill(0, L[n].data + 16, L[n].data + 24); });
  assert.throws(() => checkTx(b, w), /minimum/);
  [b, w] = tamper('edge-dev', (b, L, t) => { const n = find(t, PROGRAMS.pumpAmm); b[L[n].accounts + 2] = 8; }); // your wrapped SOL, not the token
  assert.throws(() => checkTx(b, w), /new token into your wallet/);
  [b, w] = tamper('edge-dev', (b, L, t) => { const n = find(t, PROGRAMS.pumpAmm); b.fill(0, L[n].data + 16, L[n].data + 24); });
  assert.throws(() => checkTx(b, w), /minimum/);
});

test('token accounts created for others, at your cost, are capped', () => {
  const s = samples.find((x) => x.label === 'sol'), payer = new PublicKey(s.payer);
  const ATA = new PublicKey(PROGRAMS.ata), mint = new PublicKey(s.mint);
  const forStranger = () => new TransactionInstruction({ programId: ATA, data: Buffer.from([1]), keys: [payer, Keypair.generate().publicKey, Keypair.generate().publicKey, mint, SystemProgram.programId, new PublicKey(PROGRAMS.token2022)].map((pubkey, k) => ({ pubkey, isSigner: k === 0, isWritable: k < 2 })) });
  const tx = VersionedTransaction.deserialize(bytes(s));
  const msg = TransactionMessage.decompile(tx.message);
  msg.instructions.push(forStranger(), forStranger());
  assert.throws(() => checkTx(new VersionedTransaction(msg.compileToV0Message()).serialize(), wantOf(s)), /more token accounts/);
});
