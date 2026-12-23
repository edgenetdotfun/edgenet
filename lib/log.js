// The EDGENET TRANSPARENCY LOG: every transaction this site writes to
// Edgenet (paintings, animation frames, certificates, holder backups, community posts, logo shards) is a leaf of one
// append-only Merkle tree, the construction Certificate Transparency uses (RFC 9162 §2.1):
//   leaf hash  = sha256(0x00 ‖ the transaction's signed message)   — the exact bytes its ML-DSA-44 signatures cover
//   node hash  = sha256(0x01 ‖ left ‖ right), split at the largest power of two below n; empty tree = sha256("")
// Every hour the log grew, the painter signs a CHECKPOINT on Edgenet (size, root, the previous checkpoint, and the latest
// finalized Solana mainnet slot + blockhash), and that checkpoint is ANCHORED on Solana mainnet by a memo naming it.
// Pure functions, shared by the server (which keeps the log) and the browser (which checks it without trusting us).
import { sha256 } from '@noble/hashes/sha2.js';

export const LOG_HEAD = 'EDGENET LOG v1';
export const ANCHOR_HEAD = 'EDGENET ANCHOR v1';
export const ARCHIVE_HEAD = 'EDGENET ARCHIVE v1';
export const LOGO_HEAD = 'EDGENET LOGO v1';
export const MANIFEST_HEAD = 'EDGENET LOGO MANIFEST v1';

const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
export const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const fromHex = (h) => Uint8Array.from(String(h).match(/../g) || [], (x) => parseInt(x, 16));
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export const leafHash = (message) => sha256(cat(Uint8Array.of(0), message));
const node = (l, r) => sha256(cat(Uint8Array.of(1), l, r));
const EMPTY = sha256(new Uint8Array(0));
const split = (n) => { let k = 1; while (k * 2 < n) k *= 2; return k; }; // largest power of two < n (n ≥ 2)

// A complete power-of-two subtree never changes once its leaves exist (append-only), so its hash is kept: after the
// first pass any root, proof or audit costs O(log n) hashes instead of rehashing every leaf. Per leaves array.
const subtrees = new WeakMap();
/** Merkle tree hash of leaf hashes [lo, hi). */
export function mth(leaves, lo = 0, hi = leaves.length) {
  const n = hi - lo;
  if (n === 0) return EMPTY;
  if (n === 1) return leaves[lo];
  const pow2 = (n & (n - 1)) === 0;
  let memo;
  if (pow2) {
    memo = subtrees.get(leaves);
    if (!memo) { memo = new Map(); subtrees.set(leaves, memo); }
    const hit = memo.get(`${lo}:${n}`);
    if (hit && hit.leaf0 === leaves[lo]) return hit.h; // leaf0 guards against a reused array being changed
  }
  const k = split(n);
  const h = node(mth(leaves, lo, lo + k), mth(leaves, lo + k, hi));
  if (pow2) memo.set(`${lo}:${n}`, { h, leaf0: leaves[lo] });
  return h;
}

/** Inclusion proof of leaf m in the first n leaves (RFC 9162 PATH). */
export function inclusionProof(leaves, m, n = leaves.length, lo = 0) {
  if (n <= 1) return [];
  const k = split(n);
  return m < k
    ? [...inclusionProof(leaves, m, k, lo), mth(leaves, lo + k, lo + n)]
    : [...inclusionProof(leaves, m - k, n - k, lo + k), mth(leaves, lo, lo + k)];
}

/** Consistency proof between the first m and the first n leaves (RFC 9162 PROOF). */
export function consistencyProof(leaves, m, n = leaves.length) {
  const sub = (m, n, lo, whole) => {
    if (m === n) return whole ? [] : [mth(leaves, lo, lo + n)];
    const k = split(n);
    return m <= k ? [...sub(m, k, lo, whole), mth(leaves, lo + k, lo + n)] : [...sub(m - k, n - k, lo + k, false), mth(leaves, lo, lo + k)];
  };
  if (m === 0 || m > n) return [];
  return sub(m, n, 0, true);
}

/** RFC 9162 §2.1.3.2: does `proof` put leaf `index` (hash `leaf`) in the tree of `size` with `root`? */
export function verifyInclusion(index, size, leaf, proof, root) {
  if (index >= size) return false;
  let fn = index, sn = size - 1, r = leaf;
  for (const p of proof) {
    if (sn === 0) return false;
    if (fn & 1 || fn === sn) {
      r = node(p, r);
      if (!(fn & 1)) while (!(fn & 1) && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else r = node(r, p);
    fn >>= 1; sn >>= 1;
  }
  return sn === 0 && eq(r, root);
}

/** RFC 9162 §2.1.4.2: is the tree (size2, root2) an append-only extension of (size1, root1)? */
export function verifyConsistency(size1, size2, root1, root2, proof) {
  if (size1 > size2) return false;
  if (size1 === size2) return proof.length === 0 && eq(root1, root2);
  if (size1 === 0) return proof.length === 0; // everything extends the empty tree
  let path = proof.slice();
  if ((size1 & (size1 - 1)) === 0) path = [root1, ...path];
  if (!path.length) return false;
  let fn = size1 - 1, sn = size2 - 1;
  while (fn & 1) { fn >>= 1; sn >>= 1; }
  let fr = path[0], sr = path[0];
  for (const c of path.slice(1)) {
    if (sn === 0) return false;
    if (fn & 1 || fn === sn) {
      fr = node(c, fr); sr = node(c, sr);
      if (!(fn & 1)) while (!(fn & 1) && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else sr = node(sr, c);
    fn >>= 1; sn >>= 1;
  }
  return sn === 0 && eq(fr, root1) && eq(sr, root2);
}

/* ───────────── memo texts (field order fixed: the text IS what gets signed) ───────────── */

export function checkpointText(c) {
  return [
    LOG_HEAD,
    `size: ${c.size}`,
    `root: ${c.root}`,
    `previous: ${c.prev ? `size ${c.prev.size}, root ${c.prev.root}, tx ${c.prev.tx}` : 'none'}`,
    `solana mainnet: slot ${c.mainnetSlot}, blockhash ${c.mainnetBlockhash}`,
    `time: ${new Date(c.at).toISOString().replace(/\.\d{3}Z$/, 'Z')}`,
    `log: ${c.url}`,
  ].join('\n');
}
/** The mainnet memo that anchors a checkpoint (short: a Solana memo, ~200 B). */
export const anchorText = (c) => `${ANCHOR_HEAD} size ${c.size} root ${c.root} edgenet tx ${c.tx}`;
export function parseAnchor(text) {
  const m = /^EDGENET ANCHOR v1 size (\d+) root ([0-9a-f]{64}) edgenet tx (\S+)$/.exec(String(text).trim());
  return m ? { size: Number(m[1]), root: m[2], tx: m[3] } : null;
}

/** The mainnet memo that anchors an archive FILE (archive/edgenet-archive.json): its exact bytes, by SHA-256. */
export const archiveAnchorText = (a) => `${ARCHIVE_HEAD} sha256 ${a.sha256} bytes ${a.bytes} transactions ${a.transactions} checkpoints ${a.checkpoints} genesis ${a.geneses.join(',')}`;
export function parseArchiveAnchor(text) {
  const m = /^EDGENET ARCHIVE v1 sha256 ([0-9a-f]{64}) bytes (\d+) transactions (\d+) checkpoints (\d+) genesis (\S+)$/.exec(String(text).trim());
  return m ? { sha256: m[1], bytes: Number(m[2]), transactions: Number(m[3]), checkpoints: Number(m[4]), geneses: m[5].split(',') } : null;
}

/** One logo shard: a header, then the shard's bytes in base64 (Memo v1 takes UTF-8 only). */
export function shardText(s) {
  return [LOGO_HEAD, `mint: ${s.mint}`, `file: ${s.sha256} ${s.bytes} ${s.mime}`, `shard: ${s.index}/${s.total} k=${s.k} size=${s.shardSize}`, s.b64].join('\n');
}
export function parseShard(text) {
  const [head, mint, file, shard, b64] = String(text).split('\n');
  if (head !== LOGO_HEAD) return null;
  const f = /^file: ([0-9a-f]{64}) (\d+) (\S+)$/.exec(file || ''), s = /^shard: (\d+)\/(\d+) k=(\d+) size=(\d+)$/.exec(shard || '');
  if (!f || !s || !/^mint: /.test(mint || '')) return null;
  return { mint: mint.slice(6), sha256: f[1], bytes: Number(f[2]), mime: f[3], index: Number(s[1]), total: Number(s[2]), k: Number(s[3]), shardSize: Number(s[4]), b64: b64 || '' };
}
export function manifestText(m) {
  return [
    MANIFEST_HEAD,
    `token: $${m.symbol}`,
    `mint: ${m.mint}`,
    `file: ${m.sha256} ${m.bytes} ${m.mime}`,
    `uploaded logo sha256: ${m.originalSha256}`,
    `coding: reed-solomon gf256, k=${m.k}, m=${m.m}, shard ${m.shardSize} B, any ${m.k} of ${m.k + m.m} rebuild it`,
    `shards: ${m.txs.join(' ')}`,
  ].join('\n');
}
