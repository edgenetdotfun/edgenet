/**
 * The painter: every live coin, oldest first, becomes one ML-DSA-44 signed memo on Edgenet whose text is its logo in
 * coloured squares. One coin per transaction; Edgenet is quiet enough that the block usually holds nothing else
 * (`paint_alone` records whether it did).
 * A send is called expired ONLY on a positive answer (block height past its last valid height and no transaction):
 *    an RPC error or a "not found yet" never re-paints a coin that already landed.
 */
import * as archive from './archive.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { env, num, ROOT } from './env.mjs';
import { all, one, run, now } from './db.mjs';
import { LOGO_DIR } from './images.mjs';
import * as edge from '../lib/edge.js';
import { imageToGrid, memoText } from '../lib/paint.js';
import * as records from './records.mjs';
import * as twins from './twins.mjs';

const SEED_FILE = env('PAINTER_SEED_FILE', path.join(ROOT, 'keys', 'painter.seed'));
const MIN_BALANCE = 0.05e9;
const MAX_TRIES = 6;
// A painting that failed MAX_TRIES times in a row is put back in line later, each time waiting twice as long:
// 10 min, 20, 40 … (8 revivals, about 42 hours in all), so a short Edgenet outage never strands a token.
export const MAX_REVIVES = 8;
const REVIVE_BASE_MS = 10 * 60_000;
export function revive() {
  const rows = all("SELECT mint, paint_revives, updated_at FROM launches WHERE status = 'live' AND paint_status = 'failed' AND paint_revives < ?", MAX_REVIVES);
  let n = 0;
  for (const r of rows) {
    if (now() - r.updated_at < REVIVE_BASE_MS * 2 ** r.paint_revives) continue;
    run("UPDATE launches SET paint_status = 'queued', paint_tries = 0, paint_revives = paint_revives + 1, updated_at = ? WHERE mint = ? AND paint_status = 'failed'", now(), r.mint);
    n++;
  }
  return n;
}

let signer = null;
export function painter() {
  if (signer) return signer;
  if (!fs.existsSync(SEED_FILE)) {
    fs.mkdirSync(path.dirname(SEED_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(SEED_FILE, Buffer.from(edge.newSeed()).toString('hex'), { mode: 0o600 });
  }
  signer = edge.signerFromSeed(new Uint8Array(Buffer.from(fs.readFileSync(SEED_FILE, 'utf8').trim(), 'hex')));
  return signer;
}

/** Edgenet's faucet is free: the painter tops itself up. */
export async function ensureFunds(s) {
  const bal = (await edge.rpc('getBalance', [s.addressB58, { commitment: 'confirmed' }])).value;
  if (bal >= MIN_BALANCE) return bal;
  await edge.rpc('requestAirdrop', [s.addressB58, 1e9]);
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const b = (await edge.rpc('getBalance', [s.addressB58, { commitment: 'confirmed' }])).value;
    if (b >= MIN_BALANCE) return b;
  }
  throw new Error('Edgenet faucet did not fund the painter');
}

export async function gridFor(row) {
  if (row.paint_grid) return row.paint_grid.split('\n');
  const name = String(row.image || '').split('/').pop();
  const file = path.join(LOGO_DIR, name);
  if (!name || !fs.existsSync(file)) throw new Error('logo file missing');
  const g = await imageToGrid(fs.readFileSync(file));
  run('UPDATE launches SET paint_grid = ? WHERE mint = ?', g.rows.join('\n'), row.mint);
  return g.rows;
}

async function settleSent(row) {
  const t = await edge.rpc('getTransaction', [row.paint_tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
  if (t) {
    if (t.meta?.err) {
      run("UPDATE launches SET paint_status = ?, paint_error = ?, paint_tx = NULL, updated_at = ? WHERE mint = ?", row.paint_tries >= MAX_TRIES ? 'failed' : 'queued', JSON.stringify(t.meta.err).slice(0, 200), now(), row.mint);
      return 'error';
    }
    let alone = null;
    try {
      const b = await edge.rpc('getBlock', [t.slot, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, transactionDetails: 'signatures', rewards: false }]);
      alone = b?.signatures ? (b.signatures.length === 1 ? 1 : 0) : null;
    } catch {}
    run("UPDATE launches SET paint_status = 'painted', paint_slot = ?, paint_alone = ?, painted_at = ?, paint_error = NULL, updated_at = ? WHERE mint = ?", t.slot, alone, (t.blockTime ? t.blockTime * 1000 : now()), now(), row.mint);
    console.log(`[paint] #${row.paint_seq} $${row.symbol} painted in Edgenet block ${t.slot}${alone ? ' (alone)' : ''}: ${row.paint_tx}`);
    return 'painted';
  }
  // not found: expired only when the chain says the blockhash can no longer land
  const height = await edge.rpc('getBlockHeight', [{ commitment: 'confirmed' }]);
  if (height > row.paint_last_valid) {
    // one more look, a confirmed tx can trail the height by a moment
    const again = await edge.rpc('getTransaction', [row.paint_tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
    if (again) return 'wait';
    run("UPDATE launches SET paint_status = 'queued', paint_tx = NULL, paint_error = 'expired, sent again', updated_at = ? WHERE mint = ?", now(), row.mint);
    return 'expired';
  }
  return 'wait';
}

async function paintNext() {
  const row = one("SELECT * FROM launches WHERE status = 'live' AND paint_status = 'queued' ORDER BY paint_seq LIMIT 1");
  if (!row) return 'idle';
  const s = painter();
  let rows;
  try { rows = await gridFor(row); } catch (e) {
    run("UPDATE launches SET paint_status = 'failed', paint_error = ?, updated_at = ? WHERE mint = ?", e.message.slice(0, 200), now(), row.mint);
    return 'failed';
  }
  await ensureFunds(s);
  const memo = memoText({ symbol: row.symbol, mint: row.mint, seq: row.paint_seq }, { rows });
  // the attempt is counted BEFORE the send: a crash mid-send never loops forever
  run('UPDATE launches SET paint_tries = paint_tries + 1, updated_at = ? WHERE mint = ?', now(), row.mint);
  let r;
  try { r = await edge.sendMemo(s, memo); } catch (e) {
    if (e.unsent) { run('UPDATE launches SET paint_tries = paint_tries - 1 WHERE mint = ?', row.mint); archive.missed(); return 'wait'; }
    throw e;
  }
  run("UPDATE launches SET paint_status = 'sent', paint_tx = ?, paint_bytes = ?, paint_last_valid = ?, updated_at = ? WHERE mint = ?", r.id, r.bytes, r.lastValidBlockHeight, now(), row.mint);
  console.log(`[paint] #${row.paint_seq} $${row.symbol} sent (${r.bytes} B): ${r.id}`);
  return 'sent';
}

/** One step: settle what is in flight, else paint the next coin in line. */
export async function tick() {
  const sent = one("SELECT * FROM launches WHERE paint_status = 'sent' ORDER BY paint_seq LIMIT 1");
  if (sent) return settleSent(sent);
  const r = await paintNext();
  // nothing to paint: the next animation frame, certificate or holder backup (records.mjs)
  if (r !== 'idle') return r;
  // then the quantum twins (twins.mjs)
  const x = await records.tick(painter(), ensureFunds);
  return x === 'idle' ? twins.tick(painter(), ensureFunds) : x;
}

let running = false;
export function start({ intervalMs = num('PAINT_INTERVAL_MS', 4000) } = {}) {
  if (env('PAINTER', '1') !== '1') return;
  console.log(`[paint] painter ${painter().addressB58} on ${edge.RPC}`);
  const loop = async () => {
    if (running) return;
    // Edgenet down, or replaced by a new cluster (api/archive.mjs): wait, spending no tries
    if (!archive.online()) return;
    running = true;
    try {
      revive();
      // a coin with something to settle or paint goes again at once; idle waits the interval
      for (let i = 0; i < 5; i++) { const r = await tick(); if (r === 'idle' || r === 'wait') break; }
    } catch (e) {
      console.error('[paint]', e.message);
      const row = one("SELECT mint, paint_tries FROM launches WHERE paint_status = 'queued' ORDER BY paint_seq LIMIT 1");
      if (row && row.paint_tries >= MAX_TRIES) run("UPDATE launches SET paint_status = 'failed', paint_error = ?, updated_at = ? WHERE mint = ?", e.message.slice(0, 200), now(), row.mint);
    } finally { running = false; }
  };
  setInterval(loop, intervalMs);
  loop();
}

/** Line position for a queued coin (1 = next). */
export function placeInLine(seq) {
  return one("SELECT COUNT(*) AS n FROM launches WHERE paint_status IN ('queued', 'sent') AND paint_seq <= ?", seq).n;
}
export const stats = () => ({
  launched: one("SELECT COUNT(*) AS n FROM launches WHERE status = 'live'").n,
  painted: one("SELECT COUNT(*) AS n FROM launches WHERE paint_status = 'painted'").n,
  inLine: one("SELECT COUNT(*) AS n FROM launches WHERE paint_status IN ('queued', 'sent')").n,
});
