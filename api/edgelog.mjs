/**
 * The EDGENET TRANSPARENCY LOG + MAINNET ANCHORS. Construction: lib/log.js.
 *
 * APPEND   every Edgenet transaction this site made (paintings, frames, certificates, holder backups, logo shards and
 *          manifests, community posts) becomes a leaf once it is confirmed: the tx is read back from Edgenet's RPC, its
 *          ML-DSA-44 signatures checked, and sha256(0x00 ‖ signed message) appended. Checkpoints are not leaves.
 * CHECKPOINT at most hourly while the log grew: a memo signed by the painter (edge_records kind 'log'), naming size,
 *          root, the previous checkpoint and the latest finalized Solana mainnet slot + its blockhash (so the checkpoint
 *          provably came after that mainnet block).
 * ANCHOR   once a checkpoint is on Edgenet, a Solana MAINNET memo names it (size, root, its Edgenet tx): proof the log
 *          existed by that mainnet slot. Paid by the anchor key (ANCHOR_KEY_FILE, default the lookup-table authority),
 *          ~5,100 lamports each. An unfunded key waits (said once an hour); the log itself never waits for it.
 * A mainnet anchor is called expired only on a positive answer (blockhash past its last valid height AND no status).
 */
import * as archive from './archive.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { ComputeBudgetProgram, Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import { env, num } from './env.mjs';
import { db, all, one, run, now, DB_PATH } from './db.mjs';
import * as sol from './sol.mjs';
import * as edge from '../lib/edge.js';
import { verifyTxBytes } from '../web/src/pq.js';
import { ApiError } from './errors.mjs';
import { leafHash, mth, inclusionProof, consistencyProof, checkpointText, anchorText, toHex, fromHex } from '../lib/log.js';

db.exec(`
CREATE TABLE IF NOT EXISTS edge_log (
  idx INTEGER PRIMARY KEY,        -- 0-based leaf index, in append order
  tx TEXT NOT NULL UNIQUE,        -- the Edgenet transaction
  kind TEXT NOT NULL,             -- painting | frame | cert | holders | shard | manifest | id | guestbook | canvas | …
  ref TEXT,                       -- its token (mint) or wallet
  slot INTEGER,
  leaf TEXT NOT NULL,             -- hex sha256(0x00 ‖ signed message)
  added_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS edge_anchors (
  record_id INTEGER PRIMARY KEY,  -- the checkpoint (edge_records id, kind 'log')
  sig TEXT, status TEXT NOT NULL, -- sent | done | failed
  slot INTEGER, last_valid INTEGER, tries INTEGER NOT NULL DEFAULT 0, error TEXT, at INTEGER
);
`);
// raw: the signed transaction itself (base64), kept so the log and every signature stay checkable even if Edgenet,
// a test cluster, is ever reset: ML-DSA-44 verifies offline, and the mainnet anchors pin the log's roots
if (!db.prepare('PRAGMA table_info(edge_log)').all().some((c) => c.name === 'raw')) db.exec('ALTER TABLE edge_log ADD COLUMN raw TEXT');

const PUBLIC_URL = env('PUBLIC_URL', 'https://edgenet.fun');
const LOG_EVERY_MS = num('LOG_EVERY_MS', 3_600_000);
const APPEND_PER_ROUND = num('LOG_APPEND_PER_ROUND', 40);
// Memo v1 on mainnet: 587 CU for an anchor, where Memo v2 (which logs the text) measured 61,968 CU (simulated)
const MAINNET_MEMO = new PublicKey('Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo');
const log = (m) => console.log(`[log] ${m}`);

/* ───────────── the leaves, kept in memory (append-only) ───────────── */
let leaves = null;
const loadLeaves = () => { if (!leaves) leaves = all('SELECT leaf FROM edge_log ORDER BY idx').map((r) => fromHex(r.leaf)); return leaves; };
export const size = () => loadLeaves().length;
const rootCache = new Map();
export function rootAt(n) {
  if (!rootCache.has(n)) { if (rootCache.size > 2000) rootCache.clear(); rootCache.set(n, toHex(mth(loadLeaves(), 0, n))); }
  return rootCache.get(n);
}

/** Every confirmed site transaction on Edgenet that is not a leaf yet, oldest block first. */
function pending(limit) {
  return all(`SELECT * FROM (
      SELECT paint_tx tx, 'painting' kind, mint ref, paint_slot slot, painted_at at FROM launches WHERE paint_status = 'painted' AND paint_tx IS NOT NULL
      UNION ALL SELECT tx, kind, mint, slot, done_at FROM edge_records WHERE status = 'done' AND tx IS NOT NULL AND kind != 'log'
      UNION ALL SELECT tx, kind, COALESCE(mint, wallet), slot, done_at FROM pq_posts WHERE status = 'done' AND tx IS NOT NULL
      UNION ALL SELECT tx, kind, mint, slot, done_at FROM twin_txs WHERE status = 'done' AND tx IS NOT NULL
    ) c WHERE NOT EXISTS (SELECT 1 FROM edge_log l WHERE l.tx = c.tx) ORDER BY slot, at, tx LIMIT ?`, limit);
}

/** Reads a tx back from Edgenet and returns its leaf hash, or null when Edgenet does not answer with it (next round). */
async function leafOf(tx) {
  const t = await edge.rpc('getTransaction', [tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
  if (!t) return null;
  const raw = Uint8Array.from(Buffer.from(Array.isArray(t.transaction) ? t.transaction[0] : t.transaction, 'base64'));
  const v = verifyTxBytes(raw);
  if (!v.ok) throw new Error(`tx ${tx} does not verify`);
  return { leaf: leafHash(v.message), slot: t.slot, raw: Buffer.from(raw).toString('base64') };
}

/** Older leaves, logged before raw bytes were kept, get theirs a few at a time (checked against their leaf hash). */
async function backfillRaw(max = 10) {
  for (const r of all('SELECT tx, leaf FROM edge_log WHERE raw IS NULL ORDER BY idx LIMIT ?', max)) {
    try {
      const l = await leafOf(r.tx);
      if (l && toHex(l.leaf) === r.leaf) run('UPDATE edge_log SET raw = ? WHERE tx = ?', l.raw, r.tx);
    } catch {}
  }
}

/** The archive: signed transactions in log order, for anyone keeping their own copy. */
export function archivePage(from = 0, limit = 50) {
  return all('SELECT idx, tx, kind, slot, leaf, raw FROM edge_log WHERE idx >= ? ORDER BY idx LIMIT ?', Math.max(0, from | 0), Math.min(200, Math.max(1, limit | 0)));
}

// a tx Edgenet does not serve (yet) or that does not verify is retried later with a growing wait, and never blocks the
// ones behind it (a fixed head of unreadable txs would have stopped the log for good)
const deferred = new Map(); // tx → { until, n }
const defer = (tx) => { const d = deferred.get(tx) || { n: 0 }; d.n++; d.until = now() + Math.min(3_600_000, 30_000 * 2 ** d.n); deferred.set(tx, d); };
export async function append() {
  let added = 0;
  const ready = pending(APPEND_PER_ROUND + deferred.size).filter((c) => !(deferred.get(c.tx)?.until > now())).slice(0, APPEND_PER_ROUND);
  for (const c of ready) {
    let l;
    try { l = await leafOf(c.tx); } catch (e) { log(`${c.kind} ${c.tx}: ${e.message}`); defer(c.tx); continue; }
    if (!l) { defer(c.tx); continue; }
    deferred.delete(c.tx);
    const idx = size();
    run('INSERT INTO edge_log (idx, tx, kind, ref, slot, leaf, raw, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', idx, c.tx, c.kind, c.ref, l.slot, toHex(l.leaf), l.raw, now());
    loadLeaves().push(l.leaf);
    added++;
  }
  if (added) log(`${added} leaves appended, size ${size()}`);
  return added;
}

/* ───────────── checkpoints (sent by the painter through edge_records, kind 'log') ───────────── */

/** The latest finalized mainnet slot and that block's own hash (a skipped slot steps back). */
async function mainnetMark() {
  const s = await sol.conn.getSlot('finalized');
  for (let k = 0; k < 8; k++) {
    const b = await sol.conn.getBlock(s - k, { transactionDetails: 'none', rewards: false, maxSupportedTransactionVersion: 1 }).catch(() => null);
    if (b?.blockhash) return { slot: s - k, blockhash: b.blockhash };
  }
  throw new Error('no finalized mainnet block found');
}

export const checkpoints = () => all("SELECT * FROM edge_records WHERE kind = 'log' AND status != 'failed' ORDER BY id");
export async function enqueueCheckpoint() {
  if (one("SELECT 1 x FROM edge_records WHERE kind = 'log' AND status IN ('queued', 'sent')")) return;
  const last = one("SELECT * FROM edge_records WHERE kind = 'log' AND status = 'done' ORDER BY id DESC LIMIT 1");
  const n = size();
  const lastSize = last ? JSON.parse(last.data).size : 0;
  if (n === 0 || n === lastSize || (last && now() - last.created_at < LOG_EVERY_MS)) return;
  const mark = await mainnetMark();
  const root = rootAt(n);
  const memo = checkpointText({ size: n, root, prev: last ? { size: lastSize, root: JSON.parse(last.data).root, tx: last.tx } : null, mainnetSlot: mark.slot, mainnetBlockhash: mark.blockhash, at: now(), url: `${PUBLIC_URL}/log` });
  run("INSERT INTO edge_records (mint, kind, memo, data, created_at) VALUES ('log', 'log', ?, ?, ?)", memo, JSON.stringify({ size: n, root, mainnet: mark }), now());
  log(`checkpoint queued: size ${n}, root ${root.slice(0, 16)}…`);
}

/* ───────────── mainnet anchors ───────────── */

let anchorKey, anchorErrAt = 0;
function anchorSigner() {
  if (anchorKey !== undefined) return anchorKey;
  const file = env('ANCHOR_KEY_FILE', path.join(path.dirname(DB_PATH), 'lut-authority.json'));
  try { anchorKey = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch { anchorKey = null; }
  return anchorKey;
}
export const anchorAddress = () => anchorSigner()?.publicKey.toBase58() || null;
export const anchorKeypair = () => anchorSigner();

/** The anchor transaction's instructions: Memo v1 (~600 CU) and a small priority fee: ~5,100 lamports each, under 0.05
 *  SOL a year at one an hour. */
export function anchorIxs(memo) {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 5_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: num('ANCHOR_MICROLAMPORTS', 20_000) }),
    new TransactionInstruction({ programId: MAINNET_MEMO, keys: [], data: Buffer.from(memo, 'utf8') }),
  ];
}

export async function anchorTick() {
  if (env('ANCHOR', '1') !== '1') return;
  const kp = anchorSigner();
  if (!kp) return;
  // settle the one in flight first
  const sent = one("SELECT * FROM edge_anchors WHERE status = 'sent' ORDER BY record_id LIMIT 1");
  if (sent) {
    const st = (await sol.conn.getSignatureStatuses([sent.sig], { searchTransactionHistory: true })).value[0];
    if (st && !st.err && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) { run("UPDATE edge_anchors SET status = 'done', slot = ?, error = NULL, at = ? WHERE record_id = ?", st.slot, now(), sent.record_id); log(`checkpoint #${sent.record_id} anchored on mainnet: ${sent.sig}`); return; }
    if (st?.err) { run("UPDATE edge_anchors SET status = 'failed', error = ? WHERE record_id = ?", JSON.stringify(st.err).slice(0, 200), sent.record_id); return; }
    const height = await sol.conn.getBlockHeight('confirmed');
    if (height > sent.last_valid) {
      const again = (await sol.conn.getSignatureStatuses([sent.sig], { searchTransactionHistory: true })).value[0];
      if (!again) run("UPDATE edge_anchors SET status = CASE WHEN tries >= 5 THEN 'failed' ELSE 'queued' END, sig = NULL, error = 'expired, sent again' WHERE record_id = ?", sent.record_id);
    }
    return;
  }
  const cp = one(`SELECT r.* FROM edge_records r LEFT JOIN edge_anchors a ON a.record_id = r.id
    WHERE r.kind = 'log' AND r.status = 'done' AND (a.record_id IS NULL OR a.status = 'queued') ORDER BY r.id LIMIT 1`);
  if (!cp) return;
  const bal = await sol.conn.getBalance(kp.publicKey);
  if (bal < 20_000) {
    if (now() - anchorErrAt > 3_600_000) { anchorErrAt = now(); log(`anchor wallet ${kp.publicKey.toBase58()} holds ${bal} lamports: fund it to anchor checkpoints on mainnet`); }
    return;
  }
  const d = JSON.parse(cp.data);
  const memo = anchorText({ size: d.size, root: d.root, tx: cp.tx });
  const built = await sol.v0(kp.publicKey, anchorIxs(memo), [kp]);
  const sig = bs58.encode(built.tx.signatures[0]);
  // recorded as sent BEFORE it is sent: a send error or a crash after the RPC took it must never lead to
  //    a second paid anchor. Whatever happens next, the settle step above decides from the chain's own answer.
  run(`INSERT INTO edge_anchors (record_id, sig, status, last_valid, tries, at) VALUES (?, ?, 'sent', ?, 1, ?)
    ON CONFLICT(record_id) DO UPDATE SET sig = excluded.sig, status = 'sent', last_valid = excluded.last_valid, tries = tries + 1, at = excluded.at`, cp.id, sig, built.lastValidBlockHeight, now());
  try { await sol.conn.sendTransaction(built.tx, { skipPreflight: true, maxRetries: 3 }); } catch (e) { log(`checkpoint #${cp.id} anchor send: ${e.message} (settled from the chain)`); }
  log(`checkpoint #${cp.id} anchor sent: ${sig}`);
}

/* ───────────── views for anyone checking ───────────── */

const cpView = (r) => {
  const d = JSON.parse(r.data), a = one('SELECT * FROM edge_anchors WHERE record_id = ?', r.id);
  return {
    id: r.id, size: d.size, root: d.root, status: r.status, tx: r.status === 'done' ? r.tx : null, slot: r.slot, at: r.done_at || r.created_at, memo: r.memo,
    mainnet: d.mainnet,
    anchor: a && a.status === 'done' ? { sig: a.sig, slot: a.slot, url: `https://solscan.io/tx/${a.sig}` } : a ? { status: a.status } : null,
  };
};
export function summary() {
  return { size: size(), root: rootAt(size()), checkpoints: checkpoints().map(cpView).reverse(), anchorWallet: anchorAddress() };
}
export function leavesPage(from = 0, limit = 1000) {
  return all('SELECT idx, tx, kind, ref, slot, leaf FROM edge_log WHERE idx >= ? ORDER BY idx LIMIT ?', Math.max(0, from | 0), Math.min(5000, Math.max(1, limit | 0)));
}
/** Inclusion proof of `tx` in the tree of `n` leaves (default: the latest checkpoint on Edgenet). */
export function proof(tx, n = null) {
  if (n != null && !(Number.isInteger(n) && n >= 1 && n <= size())) throw new ApiError(`size must be a whole number from 1 to ${size()}`, 400);
  const l = one('SELECT idx, leaf, kind FROM edge_log WHERE tx = ?', tx);
  if (!l) return { included: false };
  // the newest checkpoint that covers this entry and is anchored on Solana mainnet (then the proof holds without
  // Edgenet: its root is named on mainnet), else the newest one
  const cps = all(`SELECT r.data, r.tx, a.sig, a.slot FROM edge_records r LEFT JOIN edge_anchors a ON a.record_id = r.id AND a.status = 'done'
    WHERE r.kind = 'log' AND r.status = 'done' ORDER BY r.id DESC LIMIT 400`).map((c) => ({ ...c, size: JSON.parse(c.data).size }));
  const last = cps.find((c) => c.size > l.idx && c.sig) || cps[0];
  const sz = n ?? (last ? last.size : null);
  if (sz == null || l.idx >= sz) return { included: true, index: l.idx, leaf: l.leaf, pendingCheckpoint: true };
  return { included: true, index: l.idx, leaf: l.leaf, size: sz, root: rootAt(sz), checkpointTx: n == null ? last.tx : null,
    mainnetAnchor: n == null && last.sig ? { sig: last.sig, slot: last.slot } : null, proof: inclusionProof(loadLeaves(), l.idx, sz).map(toHex) };
}
export function consistency(m, n) {
  if (!(Number.isInteger(m) && Number.isInteger(n) && m >= 1 && n >= m && n <= size())) throw new Error(`from and to must be whole numbers, 1 ≤ from ≤ to ≤ ${size()}`);
  return { from: m, to: n, proof: consistencyProof(loadLeaves(), m, n).map(toHex) };
}

let busy = false;
export function start() {
  if (env('PAINTER', '1') !== '1' || env('LOG', '1') !== '1') return;
  const loop = async () => {
    if (busy) return;
    busy = true;
    // the mainnet anchors of checkpoints already on Edgenet go on; nothing is read from or written to a missing Edgenet
    try { if (archive.online()) { await append(); await enqueueCheckpoint(); } await anchorTick(); if (archive.online()) await backfillRaw(); } catch (e) { log(e.message); } finally { busy = false; }
  };
  setInterval(loop, num('LOG_POLL_MS', 20_000));
  setTimeout(loop, 15_000);
}
