import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leafHash, mth, inclusionProof, consistencyProof, verifyInclusion, verifyConsistency, checkpointText, anchorText, parseAnchor, toHex } from '../lib/log.js';

const enc = new TextEncoder();
const leaves = Array.from({ length: 40 }, (_, i) => leafHash(enc.encode(`entry ${i}`)));

test('every leaf proves inclusion in every tree that contains it', () => {
  for (let n = 1; n <= leaves.length; n++) {
    const root = mth(leaves.slice(0, n));
    for (let m = 0; m < n; m++) assert.ok(verifyInclusion(m, n, leaves[m], inclusionProof(leaves, m, n), root), `leaf ${m} of ${n}`);
  }
});

test('an inclusion proof fails for the wrong leaf, index or root', () => {
  const n = 13, root = mth(leaves.slice(0, n)), proof = inclusionProof(leaves, 5, n);
  assert.equal(verifyInclusion(5, n, leaves[6], proof, root), false);
  assert.equal(verifyInclusion(6, n, leaves[5], proof, root), false);
  assert.equal(verifyInclusion(5, n, leaves[5], proof, mth(leaves.slice(0, n + 1))), false);
  assert.equal(verifyInclusion(n, n, leaves[5], proof, root), false);
});

test('every smaller tree is consistent with every larger one', () => {
  for (let n = 1; n <= 24; n++) {
    for (let m = 1; m <= n; m++) {
      const ok = verifyConsistency(m, n, mth(leaves.slice(0, m)), mth(leaves.slice(0, n)), consistencyProof(leaves, m, n));
      assert.ok(ok, `${m} → ${n}`);
    }
  }
});

test('a rewritten history is not consistent', () => {
  const forged = leaves.slice(0, 20);
  forged[3] = leafHash(enc.encode('rewritten'));
  const proof = consistencyProof(forged, 8, 20);
  assert.equal(verifyConsistency(8, 20, mth(leaves.slice(0, 8)), mth(forged), proof), false);
});

test('anchor text round-trips', () => {
  const a = { size: 267, root: toHex(mth(leaves)), tx: '59qe1uRt7k8LYzZecrpA6nTi2YqHKz6dLHEnoypGyDru' };
  assert.deepEqual(parseAnchor(anchorText(a)), a);
  assert.equal(parseAnchor('EDGENET ANCHOR v1 size x'), null);
});

test('a checkpoint names its predecessor', () => {
  const text = checkpointText({ size: 2, root: 'ab'.repeat(32), prev: { size: 1, root: 'cd'.repeat(32), tx: 'TX' }, mainnetSlot: 1, mainnetBlockhash: 'BH', at: 0, url: 'https://edgenet.fun/log' });
  assert.match(text, /^EDGENET LOG v1\nsize: 2\n/);
  assert.match(text, /previous: size 1, root (cd){32}, tx TX/);
});
