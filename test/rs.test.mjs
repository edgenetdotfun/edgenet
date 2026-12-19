import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from '../lib/rs.js';

const subsets = (n, k, start = 0, acc = []) => (k === 0 ? [acc] : Array.from({ length: n - start }, (_, i) => subsets(n, k - 1, start + i + 1, [...acc, start + i])).flat());

test('any k of the k + m shards rebuild the file', () => {
  const bytes = Uint8Array.from({ length: 4321 }, (_, i) => (i * 131 + 7) & 0xff);
  const k = 5, m = 3, shardSize = 1000;
  const shards = encode(bytes, { k, m, shardSize });
  assert.equal(shards.length, k + m);
  for (const pick of subsets(k + m, k)) {
    const have = new Map(pick.map((i) => [i, shards[i]]));
    assert.deepEqual(decode(have, { k, shardSize, length: bytes.length }), bytes, `shards ${pick}`);
  }
});

test('fewer than k shards cannot rebuild the file', () => {
  const shards = encode(new Uint8Array(10), { k: 2, m: 2, shardSize: 5 });
  assert.throws(() => decode(new Map([[3, shards[3]]]), { k: 2, shardSize: 5, length: 10 }), /need 2 shards/);
});

test('encode refuses a file larger than k shards', () => {
  assert.throws(() => encode(new Uint8Array(11), { k: 2, m: 1, shardSize: 5 }), /larger than k shards/);
});
