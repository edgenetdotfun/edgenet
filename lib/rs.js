// Reed-Solomon erasure coding over GF(2^8), for full logos on Edgenet.
// Systematic: shards 0..k-1 are the file itself, shards k..k+m-1 are parity, parity row j = Σ C[j][i]·data_i with a
// Cauchy matrix C[j][i] = 1 / (x_j ⊕ y_i), x_j = k + j, y_i = i (all distinct). Every k×k submatrix of [I; C] is invertible,
// so ANY k of the k+m shards rebuild the file. Polynomial 0x11d. Pure, shared by the server and the browser.
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
{ let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const inv = (a) => { if (!a) throw new Error('GF(256): no inverse of 0'); return EXP[255 - LOG[a]]; };
const cauchy = (k, j, i) => inv((k + j) ^ i);

/** Splits `bytes` into k shards of `shardSize` (the last zero-padded) and adds m parity shards. */
export function encode(bytes, { k, m, shardSize }) {
  if (k < 1 || m < 0 || k + m > 255) throw new Error('k + m must be at most 255');
  if (bytes.length > k * shardSize) throw new Error('file larger than k shards');
  const shards = [];
  for (let i = 0; i < k; i++) { const s = new Uint8Array(shardSize); s.set(bytes.subarray(i * shardSize, (i + 1) * shardSize)); shards.push(s); }
  for (let j = 0; j < m; j++) {
    const p = new Uint8Array(shardSize);
    for (let i = 0; i < k; i++) { const c = cauchy(k, j, i), d = shards[i]; if (!c) continue; for (let b = 0; b < shardSize; b++) p[b] ^= mul(c, d[b]); }
    shards.push(p);
  }
  return shards;
}

/**
 * Rebuilds the file from any k shards: `have` = Map(index → Uint8Array). Returns the first `length` bytes.
 * Throws when fewer than k distinct shards are given.
 */
export function decode(have, { k, shardSize, length }) {
  const idx = [...have.keys()].sort((a, b) => a - b).slice(0, k);
  if (idx.length < k) throw new Error(`need ${k} shards, have ${idx.length}`);
  // the k×k matrix of the rows we hold, inverted by Gauss-Jordan
  const M = idx.map((r) => Array.from({ length: k }, (_, c) => (r < k ? (r === c ? 1 : 0) : cauchy(k, r - k, c))));
  const I = idx.map((_, r) => Array.from({ length: k }, (_, c) => (r === c ? 1 : 0)));
  for (let c = 0; c < k; c++) {
    let p = c; while (p < k && !M[p][c]) p++;
    if (p === k) throw new Error('singular shard matrix');
    [M[c], M[p]] = [M[p], M[c]]; [I[c], I[p]] = [I[p], I[c]];
    const f = inv(M[c][c]);
    for (let x = 0; x < k; x++) { M[c][x] = mul(M[c][x], f); I[c][x] = mul(I[c][x], f); }
    for (let r = 0; r < k; r++) {
      if (r === c || !M[r][c]) continue;
      const g = M[r][c];
      for (let x = 0; x < k; x++) { M[r][x] ^= mul(g, M[c][x]); I[r][x] ^= mul(g, I[c][x]); }
    }
  }
  const out = new Uint8Array(k * shardSize);
  for (let d = 0; d < k; d++) {
    const row = I[d], o = d * shardSize;
    for (let s = 0; s < k; s++) { const c = row[s], src = have.get(idx[s]); if (!c) continue; for (let b = 0; b < shardSize; b++) out[o + b] ^= mul(c, src[b]); }
  }
  return out.subarray(0, length);
}
