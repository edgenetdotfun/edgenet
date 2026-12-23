/**
 * Post-quantum RECORDS on Edgenet besides the paintings:
 *   CERTIFICATE   once per token, after its painting: mint, launcher, launch tx, time, supply, metadata + its sha256, and
 *                 the painting's block, as one memo signed by the painter's ML-DSA-44 key.
 *   HOLDER BACKUP each token's holder list at one Solana slot, as a Merkle root in a memo; the list is served at
 *                 /api/holders/<id> so anyone can recompute the root. Hourly at most per token, only when the holders
 *                 changed, capped per hour and per day (paid RPC credits), plus one
 *                 at graduation.
 * Sent by the painter (painter.mjs) when no painting is waiting: paintings always go first. A send is called expired
 * only on a positive answer, exactly like a painting.
 */
import * as archive from './archive.mjs';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { env, num } from './env.mjs';
import { db, all, one, run, now, getKv, setKv } from './db.mjs';
import * as sol from './sol.mjs';
import * as edge from '../lib/edge.js';
import { GATEWAYS, ipfsPath } from './images.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { LOGO_DIR } from './images.mjs';
import { animationFrames, frameMemoText } from '../lib/paint.js';
import { certText, holdersText, holdersRoot, sortHolders, sha256Hex, parseRecord, messageMemo, splitText } from '../lib/records.js';
import { decodeSharingConfig, sharingConfigAddress } from '../lib/split.js';
import { TOKEN_2022 } from '../lib/pump.mjs';
import sharp from 'sharp';
import { encode as rsEncode } from '../lib/rs.js';
import { shardText, manifestText } from '../lib/log.js';

db.exec(`
CREATE TABLE IF NOT EXISTS edge_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT NOT NULL,
  kind TEXT NOT NULL,            -- 'cert' | 'holders' | 'split' | …
  memo TEXT NOT NULL,
  data TEXT,                     -- holders: the list [[owner, amount], ...]
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | sent | done | failed
  tx TEXT, slot INTEGER, bytes INTEGER, last_valid INTEGER, tries INTEGER NOT NULL DEFAULT 0, error TEXT,
  created_at INTEGER NOT NULL, done_at INTEGER
);
CREATE INDEX IF NOT EXISTS edge_records_mint ON edge_records (mint, kind, id);
CREATE INDEX IF NOT EXISTS edge_records_status ON edge_records (status, id);
`);

const PUBLIC_URL = env('PUBLIC_URL', 'https://edgenet.fun');
const MAX_TRIES = 6;
const HOLDERS_EVERY_MS = num('HOLDERS_EVERY_MS', 3_600_000);
const HOLDERS_PER_HOUR = num('HOLDERS_PER_HOUR', 30);
const HOLDERS_PER_DAY = num('HOLDERS_PER_DAY', 300);
const log = (m) => console.log(`[records] ${m}`);

/* ───────────── animation frames (idea 7) ───────────── */
// An animated logo (GIF / WebP): frame 1 is the painting itself, frames 2..n follow it one transaction each, in the next
// blocks. Checked once per token (kv animChecked:<mint>), so a still logo costs one read of its file.
async function enqueueFrames() {
  const rows = all(`SELECT * FROM launches WHERE status = 'live' AND paint_status = 'painted' ORDER BY paint_seq`);
  for (const r of rows) {
    if (getKv(`animChecked:${r.mint}`, false)) continue;
    const file = path.join(LOGO_DIR, String(r.image || '').split('/').pop());
    let anim = null;
    try { if (/\.(gif|webp)$/i.test(file) && fs.existsSync(file)) anim = await animationFrames(fs.readFileSync(file)); } catch (e) { log(`$${r.symbol}: frames unreadable (${e.message})`); }
    // frame 1 must be the painting as painted: an animation whose first frame differs is not attached to it
    if (anim && anim.frames[0].join('\n') !== String(r.paint_grid)) anim = null;
    if (anim) {
      const n = anim.frames.length;
      for (let i = 2; i <= n; i++) {
        run("INSERT INTO edge_records (mint, kind, memo, data, created_at) VALUES (?, 'frame', ?, ?, ?)", r.mint,
          frameMemoText({ symbol: r.symbol, mint: r.mint, seq: r.paint_seq }, anim.frames[i - 1], i, n), JSON.stringify({ i, n, delayMs: anim.delayMs }), now());
      }
      log(`$${r.symbol}: ${n - 1} animation frames queued`);
    }
    setKv(`animChecked:${r.mint}`, true);
  }
}

/* ───────────── certificates ───────────── */

async function metadataBytes(uri) {
  const cid = ipfsPath(uri);
  const urls = cid ? GATEWAYS.map((g) => `${g}/${cid}`) : [uri];
  for (const u of urls) {
    try { const r = await fetch(u, { signal: AbortSignal.timeout(10_000) }); if (r.ok) return new Uint8Array(await r.arrayBuffer()); } catch {}
  }
  return null;
}

async function enqueueCerts() {
  const rows = all(`SELECT l.* FROM launches l WHERE l.status = 'live' AND l.paint_status = 'painted' AND l.sig IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM edge_records r WHERE r.mint = l.mint AND r.kind = 'cert' AND r.status != 'failed')
    AND NOT EXISTS (SELECT 1 FROM edge_records f WHERE f.mint = l.mint AND f.kind = 'frame' AND f.status IN ('queued', 'sent')) ORDER BY l.paint_seq LIMIT 5`);
  for (const r of rows) {
    const meta = r.metadata_uri ? await metadataBytes(r.metadata_uri) : null;
    if (r.metadata_uri && !meta) { log(`$${r.symbol}: metadata unreachable, certificate next round`); continue; }
    const supply = await sol.conn.getTokenSupply(new PublicKey(r.mint)).then((s) => s.value.uiAmountString).catch(() => null);
    if (!supply) continue;
    const memo = certText({
      symbol: r.symbol, name: r.name, mint: r.mint, launcher: r.launcher, launchTx: r.sig, launchedAt: r.live_at || r.created_at,
      supply, metadataUri: r.metadata_uri || 'none', metadataSha256: meta ? sha256Hex(meta) : 'none', paintSlot: r.paint_slot, paintTx: r.paint_tx,
    });
    run("INSERT INTO edge_records (mint, kind, memo, created_at) VALUES (?, 'cert', ?, ?)", r.mint, memo, now());
    log(`$${r.symbol}: certificate queued`);
  }
}

/* ───────────── creator fee splits: recorded once pump.fun has locked them ───────────── */
// Written from what the CHAIN holds (read at one slot), and only when it is exactly the split the launch asked for.
export async function enqueueSplits() {
  const rows = all(`SELECT l.* FROM launches l WHERE l.status = 'live' AND l.paint_status = 'painted' AND l.split_status = 'locked'
    AND NOT EXISTS (SELECT 1 FROM edge_records r WHERE r.mint = l.mint AND r.kind = 'split' AND r.status != 'failed') ORDER BY l.paint_seq LIMIT 5`);
  for (const r of rows) {
    const config = sharingConfigAddress(r.mint);
    const res = await sol.conn.getAccountInfoAndContext(new PublicKey(config), 'confirmed').catch(() => null);
    const cfg = res?.value ? decodeSharingConfig(res.value.data) : null;
    const want = JSON.parse(r.split_json);
    const same = cfg?.locked && cfg.mint === r.mint && cfg.shareholders.length === want.length && cfg.shareholders.every((h, i) => h.address === want[i].address && h.bps === want[i].bps);
    if (!same) { log(`$${r.symbol}: split not recorded, the chain does not hold it as launched`); continue; }
    const memo = splitText({ symbol: r.symbol, name: r.name, mint: r.mint, config, pair: r.pair_mint || 'SOL', slot: res.context.slot,
      recipients: want.map((x) => ({ bps: x.bps, kind: x.kind, id: x.id, address: x.address })) });
    if (Buffer.byteLength(memo) > edge.MAX_MEMO_BYTES) { log(`$${r.symbol}: split record ${Buffer.byteLength(memo)} B is too large`); continue; }
    run("INSERT INTO edge_records (mint, kind, memo, created_at) VALUES (?, 'split', ?, ?)", r.mint, memo, now());
    log(`$${r.symbol}: split queued (${want.length} recipients)`);
  }
}

/* ───────────── the deployer's message: right after the painting (and its frames) ───────────── */
async function enqueueMessages() {
  const rows = all(`SELECT l.* FROM launches l WHERE l.status = 'live' AND (l.paint_status = 'painted' OR (l.paint_status = 'failed' AND l.paint_revives >= 8)) AND l.message IS NOT NULL AND l.message != ''
    AND NOT (l.message_sign = 1 AND l.message_sig IS NULL)
    AND NOT EXISTS (SELECT 1 FROM edge_records r WHERE r.mint = l.mint AND r.kind = 'message' AND r.status != 'failed')
    AND (SELECT COUNT(*) FROM edge_records f WHERE f.mint = l.mint AND f.kind = 'message' AND f.status = 'failed') < 3
    AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'msgLong:' || l.mint) ORDER BY l.paint_seq LIMIT 5`);
  for (const r of rows) {
    if (r.message_sign && !r.message_sig) continue; // submit refuses a launch without it: never reached
    const memo = messageMemo({ symbol: r.symbol, mint: r.mint, deployer: r.launcher, text: r.message }, r.message_sig || null);
    if (Buffer.byteLength(memo) > edge.MAX_MEMO_BYTES) { if (!getKv(`msgLong:${r.mint}`, false)) { setKv(`msgLong:${r.mint}`, true); log(`$${r.symbol}: message ${Buffer.byteLength(memo)} B is too large for one transaction`); } continue; }
    run("INSERT INTO edge_records (mint, kind, memo, created_at) VALUES (?, 'message', ?, ?)", r.mint, memo, now());
    log(`$${r.symbol}: message queued${r.message_sig ? ' (signed by the deployer)' : ''}`);
  }
}

/* ───────────── holder backups ───────────── */

/** Every holder with a balance, at one slot: [[owner, amount], ...] sorted (amount high to low, then owner). */
export async function readHolders(mint) {
  const res = await sol.conn.getProgramAccounts(TOKEN_2022, {
    commitment: 'confirmed', withContext: true, dataSlice: { offset: 32, length: 40 },
    filters: [{ memcmp: { offset: 0, bytes: mint } }],
  });
  const byOwner = new Map();
  for (const { account } of res.value) {
    const d = account.data;
    if (d.length < 40) continue;
    const amount = d.readBigUInt64LE(32);
    if (amount === 0n) continue;
    const owner = bs58.encode(d.subarray(0, 32));
    byOwner.set(owner, (byOwner.get(owner) || 0n) + amount);
  }
  return { slot: res.context.slot, list: sortHolders([...byOwner].map(([o, a]) => [o, a.toString()])) };
}

const doneSince = (ms) => one("SELECT COUNT(*) n FROM edge_records WHERE kind = 'holders' AND created_at > ?", now() - ms).n;
async function enqueueHolders() {
  let budget = Math.min(HOLDERS_PER_HOUR - doneSince(3_600_000), HOLDERS_PER_DAY - doneSince(86_400_000));
  if (budget <= 0) return;
  const caps = await (await import('./coins.mjs')).capsNow().catch(() => ({}));
  // due: no backup yet, or the last one is older than the cadence; or graduated since its last backup. Biggest first.
  const rows = all(`SELECT l.mint, l.symbol, (SELECT MAX(created_at) FROM edge_records r WHERE r.mint = l.mint AND r.kind = 'holders') last,
      (SELECT memo FROM edge_records r WHERE r.mint = l.mint AND r.kind = 'holders' AND r.status != 'failed' ORDER BY id DESC LIMIT 1) lastMemo
    FROM launches l WHERE l.status = 'live' AND l.paint_status = 'painted'`);
  const due = rows.filter((r) => {
    const grad = caps[r.mint]?.graduated && !getKv(`holdersGrad:${r.mint}`, false);
    return grad || !r.last || now() - r.last >= HOLDERS_EVERY_MS;
  }).sort((a, b) => (caps[b.mint]?.capSol ?? 0) - (caps[a.mint]?.capSol ?? 0));
  for (const r of due) {
    if (budget-- <= 0) break;
    let h;
    try { h = await readHolders(r.mint); } catch (e) { log(`$${r.symbol}: holders unreadable (${e.message})`); continue; }
    const root = holdersRoot(h.list);
    const grad = caps[r.mint]?.graduated && !getKv(`holdersGrad:${r.mint}`, false);
    if (grad) setKv(`holdersGrad:${r.mint}`, true);
    const held = h.list.reduce((s, [, a]) => s + BigInt(a), 0n).toString();
    // unchanged since the last backup: nothing new to record (a skipped read still counts toward the hourly cap)
    if (!grad && r.lastMemo && parseRecord(r.lastMemo).root === root) {
      run("INSERT INTO edge_records (mint, kind, memo, status, error, created_at) VALUES (?, 'holders', ?, 'skipped', 'unchanged', ?)", r.mint, r.lastMemo, now());
      continue;
    }
    const id = Number(run("INSERT INTO edge_records (mint, kind, memo, data, created_at) VALUES (?, 'holders', '', ?, ?)", r.mint, JSON.stringify(h.list), now()).lastInsertRowid);
    const memo = holdersText({ symbol: r.symbol, mint: r.mint, slot: h.slot, count: h.list.length, held, root, listUrl: `${PUBLIC_URL}/api/holders/${id}` });
    run('UPDATE edge_records SET memo = ? WHERE id = ?', memo, id);
    log(`$${r.symbol}: holder backup queued (${h.list.length} holders${grad ? ', graduation' : ''})`);
  }
}

/* ───────────── full logos on Edgenet ─────────────
 * The logo itself, not only its 36 × 25 painting: Reed-Solomon coded (lib/rs.js) into k data + m recovery shards of
 * SHARD_SIZE bytes, one memo each (base64: Memo v1 takes UTF-8 only; a shard memo is ~4.2 KB of the ~4.3 KB a
 * one-signer Edgenet tx holds), then a MANIFEST memo listing every shard's tx. Any k of the k+m rebuild it, and the
 * file's sha256 is in every shard. A logo over LOGO_MAX bytes is stored as a WebP copy (animation kept) made small
 * enough; the manifest also names the sha256 of the logo as uploaded. Checked once per token (kv logoQueued:<mint>).
 */
const SHARD_SIZE = 3000;
const LOGO_MAX = num('EDGE_LOGO_MAX_BYTES', 48_000);
async function logoForEdgenet(bytes) {
  const meta = await sharp(bytes, { animated: true }).metadata();
  const mimeOf = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
  if (bytes.length <= LOGO_MAX && mimeOf[meta.format]) return { bytes, mime: mimeOf[meta.format] };
  const animated = (meta.pages || 1) > 1;
  for (const side of [256, 192, 160, 128, 96]) {
    for (const quality of [80, 65, 50, 40]) {
      const out = await sharp(bytes, { animated, limitInputPixels: 64e6 }).resize(side, side, { fit: 'cover' }).webp({ quality, effort: 5, loop: 0 }).toBuffer();
      if (out.length <= LOGO_MAX) return { bytes: out, mime: 'image/webp' };
    }
  }
  return null;
}
async function enqueueLogos() {
  if (env('EDGE_LOGOS', '1') !== '1') return;
  const rows = all(`SELECT * FROM launches WHERE status = 'live' AND paint_status = 'painted' ORDER BY paint_seq`);
  for (const r of rows) {
    if (getKv(`logoQueued:${r.mint}`, false)) continue;
    const file = path.join(LOGO_DIR, String(r.image || '').split('/').pop());
    if (!r.image || !fs.existsSync(file)) { setKv(`logoQueued:${r.mint}`, 'no file'); continue; }
    const original = fs.readFileSync(file);
    let logo;
    try { logo = await logoForEdgenet(original); } catch (e) { log(`$${r.symbol}: logo unreadable (${e.message})`); }
    if (!logo) { setKv(`logoQueued:${r.mint}`, 'too large'); continue; }
    const k = Math.max(1, Math.ceil(logo.bytes.length / SHARD_SIZE)), m = Math.max(2, Math.ceil(k / 4));
    const shards = rsEncode(new Uint8Array(logo.bytes), { k, m, shardSize: SHARD_SIZE });
    const file256 = sha256Hex(logo.bytes);
    db.exec('BEGIN'); // all shards and the queued mark together: a crash mid-way never queues a second set
    try {
    for (let i = 0; i < shards.length; i++) {
      // every shard is SHARD_SIZE (the last data shard zero-padded): the recovery math needs equal shards
      const memo = shardText({ mint: r.mint, sha256: file256, bytes: logo.bytes.length, mime: logo.mime, index: i, total: k + m, k, shardSize: SHARD_SIZE, b64: Buffer.from(shards[i]).toString('base64') });
      if (Buffer.byteLength(memo) > edge.MAX_MEMO_BYTES) throw new Error(`logo shard memo ${Buffer.byteLength(memo)} B > ${edge.MAX_MEMO_BYTES}`);
      run("INSERT INTO edge_records (mint, kind, memo, data, created_at) VALUES (?, 'shard', ?, ?, ?)", r.mint, memo, JSON.stringify({ index: i, k, m, sha256: file256, bytes: logo.bytes.length, mime: logo.mime, originalSha256: sha256Hex(original) }), now());
    }
    setKv(`logoQueued:${r.mint}`, true);
    db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    log(`$${r.symbol}: logo queued for Edgenet, ${logo.bytes.length} B ${logo.mime} in ${k} + ${m} shards`);
  }
  // a manifest once every shard of a token is settled and at least k landed
  const ready = all(`SELECT l.mint, l.symbol FROM launches l WHERE EXISTS (SELECT 1 FROM edge_records s WHERE s.mint = l.mint AND s.kind = 'shard')
    AND NOT EXISTS (SELECT 1 FROM edge_records s WHERE s.mint = l.mint AND s.kind = 'shard' AND s.status IN ('queued', 'sent'))
    AND NOT EXISTS (SELECT 1 FROM edge_records x WHERE x.mint = l.mint AND x.kind = 'manifest' AND x.status != 'failed')`);
  for (const t of ready) {
    const sh = all("SELECT tx, status, data FROM edge_records WHERE mint = ? AND kind = 'shard' ORDER BY id", t.mint).map((x) => ({ ...JSON.parse(x.data), tx: x.status === 'done' ? x.tx : '-' }));
    const d = sh[0];
    if (sh.filter((x) => x.tx !== '-').length < d.k) {
      if (!getKv(`logoShort:${t.mint}`, false)) { setKv(`logoShort:${t.mint}`, true); log(`$${t.symbol}: fewer than ${d.k} logo shards landed, no manifest`); }
      continue;
    }
    const memo = manifestText({ symbol: t.symbol, mint: t.mint, sha256: d.sha256, bytes: d.bytes, mime: d.mime, originalSha256: d.originalSha256, k: d.k, m: d.m, shardSize: SHARD_SIZE, txs: sh.sort((a, b) => a.index - b.index).map((x) => x.tx) });
    if (Buffer.byteLength(memo) > edge.MAX_MEMO_BYTES) { if (!getKv(`logoShort:${t.mint}`, false)) { setKv(`logoShort:${t.mint}`, true); log(`$${t.symbol}: logo manifest ${Buffer.byteLength(memo)} B is too large for one transaction`); } continue; }
    run("INSERT INTO edge_records (mint, kind, memo, created_at) VALUES (?, 'manifest', ?, ?)", t.mint, memo, now());
    log(`$${t.symbol}: logo manifest queued`);
  }
}

/* ───────────── sending (called by the painter when no painting waits) ───────────── */

async function settle(rec) {
  const t = await edge.rpc('getTransaction', [rec.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
  if (t) {
    if (t.meta?.err) {
      run('UPDATE edge_records SET status = ?, error = ?, tx = NULL WHERE id = ?', rec.tries >= MAX_TRIES ? 'failed' : 'queued', JSON.stringify(t.meta.err).slice(0, 200), rec.id);
      return 'error';
    }
    run("UPDATE edge_records SET status = 'done', slot = ?, done_at = ?, error = NULL WHERE id = ?", t.slot, t.blockTime ? t.blockTime * 1000 : now(), rec.id);
    log(`${rec.kind} #${rec.id} recorded in Edgenet block ${t.slot}: ${rec.tx}`);
    return 'done';
  }
  const height = await edge.rpc('getBlockHeight', [{ commitment: 'confirmed' }]);
  if (height > rec.last_valid) {
    const again = await edge.rpc('getTransaction', [rec.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
    if (again) return 'wait';
    run("UPDATE edge_records SET status = 'queued', tx = NULL, error = 'expired, sent again' WHERE id = ?", rec.id);
    return 'expired';
  }
  return 'wait';
}

export async function tick(signer, ensureFunds) {
  const sent = one("SELECT * FROM edge_records WHERE status = 'sent' ORDER BY id LIMIT 1");
  if (sent) return settle(sent);
  // certificates before holder backups
  // animation frames first (they belong to the painting just made), then certificates, then holder backups
  // checkpoints of the transparency log next, then holder backups, then logo shards and their manifests
  const rec = one("SELECT * FROM edge_records WHERE status = 'queued' ORDER BY CASE kind WHEN 'frame' THEN 0 WHEN 'message' THEN 1 WHEN 'cert' THEN 2 WHEN 'split' THEN 2 WHEN 'log' THEN 3 WHEN 'holders' THEN 4 WHEN 'manifest' THEN 5 ELSE 6 END, id LIMIT 1");
  if (!rec) return 'idle';
  await ensureFunds(signer);
  run('UPDATE edge_records SET tries = tries + 1 WHERE id = ?', rec.id);
  try {
    const r = await edge.sendMemo(signer, rec.memo);
    run("UPDATE edge_records SET status = 'sent', tx = ?, bytes = ?, last_valid = ? WHERE id = ?", r.id, r.bytes, r.lastValidBlockHeight, rec.id);
    log(`${rec.kind} #${rec.id} sent (${r.bytes} B): ${r.id}`);
    return 'sent';
  } catch (e) {
    // Edgenet did not answer, nothing was sent: the try is given back and the record waits (api/archive.mjs)
    if (e.unsent) { run('UPDATE edge_records SET tries = tries - 1 WHERE id = ?', rec.id); archive.missed(); return 'wait'; }
    if (rec.tries + 1 >= MAX_TRIES) run("UPDATE edge_records SET status = 'failed', error = ? WHERE id = ?", e.message.slice(0, 200), rec.id);
    throw e;
  }
}

let timer = null, busy = false;
export function start() {
  if (env('PAINTER', '1') !== '1' || env('RECORDS', '1') !== '1') return;
  const loop = async () => {
    if (busy) return;
    busy = true;
    try { await enqueueFrames(); await enqueueMessages(); await enqueueCerts(); await enqueueSplits(); await enqueueHolders(); await enqueueLogos(); } catch (e) { log(e.message); } finally { busy = false; }
  };
  timer = setInterval(loop, num('RECORDS_POLL_MS', 15_000));
  setTimeout(loop, 10_000);
}

/* ───────────── views ───────────── */

const recView = (r) => r && ({
  id: r.id, kind: r.kind, status: r.status, tx: r.status === 'done' ? r.tx : null, slot: r.slot, bytes: r.bytes, at: r.done_at || r.created_at, memo: r.memo, fields: parseRecord(r.memo),
  txUrl: r.tx && r.status === 'done' ? `https://explorer.solana.com/tx/${r.tx}?cluster=edgenet` : null,
});
/** For a token page: its certificate and its latest holder backups. */
export function forToken(mint) {
  const cert = one("SELECT * FROM edge_records WHERE mint = ? AND kind = 'cert' AND status != 'failed' ORDER BY id DESC LIMIT 1", mint);
  const holders = all("SELECT id, mint, kind, memo, status, tx, slot, bytes, done_at, created_at FROM edge_records WHERE mint = ? AND kind = 'holders' AND status IN ('queued', 'sent', 'done') ORDER BY id DESC LIMIT 12", mint);
  const split = one("SELECT * FROM edge_records WHERE mint = ? AND kind = 'split' AND status != 'failed' ORDER BY id DESC LIMIT 1", mint);
  return { cert: recView(cert), split: recView(split), holders: holders.map(recView), animation: animation(mint), logo: logoView(mint), message: messageView(mint) };
}
/** The deployer's message: its text, whether their wallet signed it, and its Edgenet record. Hidden = off this site only. */
export function messageView(mint) {
  const l = one('SELECT message, message_sign, message_sig, message_hidden FROM launches WHERE mint = ?', mint);
  if (!l?.message) return null;
  const rec = one("SELECT * FROM edge_records WHERE mint = ? AND kind = 'message' AND status != 'failed' ORDER BY id DESC LIMIT 1", mint);
  if (l.message_hidden) return { hidden: true, tx: rec?.status === 'done' ? rec.tx : null, txUrl: rec?.status === 'done' ? `https://explorer.solana.com/tx/${rec.tx}?cluster=edgenet` : null };
  return { text: l.message, signed: Boolean(l.message_sig), record: recView(rec) };
}
/** The recorded frames of an animated logo (frame 1 = the painting): grids + their Edgenet transactions. */
export function animation(mint) {
  const rows = all("SELECT memo, data, tx, slot, status FROM edge_records WHERE mint = ? AND kind = 'frame' ORDER BY id", mint);
  if (!rows.length) return null;
  const meta = JSON.parse(rows[0].data);
  return {
    total: meta.n, delayMs: meta.delayMs, recorded: rows.filter((r) => r.status === 'done').length + 1,
    frames: rows.map((r) => ({ i: JSON.parse(r.data).i, grid: r.memo.split('\n').slice(1), tx: r.status === 'done' ? r.tx : null, slot: r.slot })),
  };
}

/** A holder backup's full list, for anyone to recompute its root. */
export function holdersList(id) {
  const r = one("SELECT id, mint, memo, data, tx, slot, status FROM edge_records WHERE id = ? AND kind = 'holders' AND data IS NOT NULL", Number(id));
  if (!r) return null;
  return { id: r.id, mint: r.mint, tx: r.status === 'done' ? r.tx : null, slot: r.slot, fields: parseRecord(r.memo), holders: JSON.parse(r.data) };
}
/** Totals for the gallery: every post-quantum transaction this site has written to Edgenet. */
export function totals() {
  const p = one("SELECT COUNT(*) n, COALESCE(SUM(paint_bytes), 0) b FROM launches WHERE paint_status = 'painted'");
  const c = one("SELECT COUNT(*) n, COALESCE(SUM(bytes), 0) b FROM edge_records WHERE status = 'done' AND kind = 'cert'");
  const h = one("SELECT COUNT(*) n, COALESCE(SUM(bytes), 0) b FROM edge_records WHERE status = 'done' AND kind = 'holders'");
  const f = one("SELECT COUNT(*) n, COALESCE(SUM(bytes), 0) b FROM edge_records WHERE status = 'done' AND kind = 'frame'");
  const o = one("SELECT COUNT(*) n, COALESCE(SUM(bytes), 0) b FROM edge_records WHERE status = 'done' AND kind IN ('shard', 'manifest', 'log')");
  const n = p.n + c.n + h.n + f.n + o.n;
  return { paintings: p.n, frames: f.n, certificates: c.n, holderBackups: h.n, logoAndLog: o.n, transactions: n, bytes: p.b + c.b + h.b + f.b + o.b, signatureBytes: n * 2420 };
}

/** The logo's copy on Edgenet: its manifest and every shard, for anyone to rebuild it from Edgenet alone. */
export function logoView(mint) {
  const sh = all("SELECT tx, status, data FROM edge_records WHERE mint = ? AND kind = 'shard' ORDER BY id", mint);
  if (!sh.length) return null;
  const d = JSON.parse(sh[0].data);
  const man = one("SELECT * FROM edge_records WHERE mint = ? AND kind = 'manifest' AND status != 'failed' ORDER BY id DESC LIMIT 1", mint);
  return {
    k: d.k, m: d.m, bytes: d.bytes, mime: d.mime, sha256: d.sha256, originalSha256: d.originalSha256, copy: d.sha256 !== d.originalSha256,
    shards: sh.map((x) => ({ index: JSON.parse(x.data).index, tx: x.status === 'done' ? x.tx : null })),
    stored: sh.filter((x) => x.status === 'done').length,
    manifest: recView(man),
  };
}

/**
 * The logo rebuilt from Edgenet alone: shard memos read back from Edgenet's RPC (signatures checked), Reed-Solomon
 * decoded from the first k that answer, and served only if its sha256 matches. Cached: what Edgenet holds never changes.
 */
const rebuilt = new Map();
export async function rebuildLogo(mint) {
  if (rebuilt.has(mint)) return rebuilt.get(mint);
  const v = logoView(mint);
  if (!v || v.stored < v.k) return null;
  const { verifyTxBytes } = await import('../web/src/pq.js');
  const { parseShard } = await import('../lib/log.js');
  const { decode } = await import('../lib/rs.js');
  const have = new Map();
  for (const s of v.shards) {
    if (!s.tx || have.size >= v.k) continue;
    const t = await edge.rpc('getTransaction', [s.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]).catch(() => null);
    if (!t) continue;
    const r = verifyTxBytes(Uint8Array.from(Buffer.from(Array.isArray(t.transaction) ? t.transaction[0] : t.transaction, 'base64')));
    const p = r.ok ? parseShard(r.text) : null;
    if (p && p.mint === mint && p.sha256 === v.sha256) have.set(p.index, new Uint8Array(Buffer.from(p.b64, 'base64')));
  }
  if (have.size < v.k) return null;
  const bytes = Buffer.from(decode(have, { k: v.k, shardSize: SHARD_SIZE, length: v.bytes }));
  if (sha256Hex(bytes) !== v.sha256) return null;
  const out = { bytes, mime: v.mime };
  rebuilt.set(mint, out);
  return out;
}
