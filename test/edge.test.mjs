import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signerFromSeed, buildMemoMessage, signTx, verifyV2, inspectV2, MAX_MEMO_BYTES, SYSTEM_PROGRAM } from '../lib/edge.js';

const seed = new Uint8Array(32).fill(7);

test('a signer is derived deterministically from its seed', () => {
  const a = signerFromSeed(seed), b = signerFromSeed(seed);
  assert.equal(a.addressB58, b.addressB58);
  assert.equal(a.publicKey.length, 1312);
  assert.notEqual(signerFromSeed(new Uint8Array(32).fill(8)).addressB58, a.addressB58);
});

test('a signed memo transaction verifies, and a changed byte does not', () => {
  const signer = signerFromSeed(seed);
  const message = buildMemoMessage({ payer: signer.address, blockhash: SYSTEM_PROGRAM, memo: 'EDGE #1 $TEST hello' });
  const tx = signTx(message, signer);
  assert.equal(verifyV2(tx), true);
  const tampered = tx.slice();
  tampered[message.length - 1] ^= 1;
  assert.equal(verifyV2(tampered), false);
});

test('the largest memo fits one transaction and one more byte does not', () => {
  const signer = signerFromSeed(seed);
  const at = (n) => signTx(buildMemoMessage({ payer: signer.address, blockhash: SYSTEM_PROGRAM, memo: 'x'.repeat(n) }), signer);
  assert.ok(at(MAX_MEMO_BYTES));
  assert.throws(() => at(MAX_MEMO_BYTES + 1), /tx \d+ B >/);
});

test('inspection shows the memo and each signature step', () => {
  const signer = signerFromSeed(seed);
  const tx = signTx(buildMemoMessage({ payer: signer.address, blockhash: SYSTEM_PROGRAM, memo: 'EDGENET MESSAGE v1' }), signer);
  const r = inspectV2(tx);
  assert.equal(r.ok, true);
  assert.equal(r.text, 'EDGENET MESSAGE v1');
  assert.equal(r.sigs[0].signer, signer.addressB58);
  assert.equal(r.sigs[0].publicKeyBytes, 1312);
  assert.equal(r.sigs[0].signatureBytes, 2420);
  assert.throws(() => inspectV2(Uint8Array.of(1, 2, 3)), /Not an Edgenet v2 transaction/);
});
