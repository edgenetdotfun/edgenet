/**
 * Every coin launched here has a CA ending in `edge`.
 *
 * A key takes ~11M tries (58^4, case-sensitive): ~2 min on one core with tools/grind, so a launch cannot wait for one.
 * The server keeps a pool stocked (VANITY_TARGET fresh keys, the grinder at VANITY_THREADS, nice'd by the unit) and imports
 * any key files dropped in the inbox (deploy/ship-vanity.sh ships keys ground elsewhere).
 *
 * A key is issued to one wallet at a time. The same wallet preparing again within 15 minutes gets its own key back.
 * Once the reservation has passed, a key that never launched goes back to the pool (recycle), so requests that never
 * launch cannot drain it: by then the prepared transaction's blockhash has long expired, and the chain is checked
 * first. Anyone who saw the address may have pre-created an account at it, which would make pump.fun's create fail:
 * that is checked again when the key is next issued (launch.mjs), and such a key is retired. After a launch the key
 * is worthless: pump.fun holds the mint.
 */
import { Keypair } from '@solana/web3.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { env, num, ROOT } from './env.mjs';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { db, all, one, run, now, DB_PATH } from './db.mjs';
import * as sol from './sol.mjs';

export const SUFFIX = 'edge';
export const INBOX = env('VANITY_DIR', path.join(path.dirname(DB_PATH), 'vanity-incoming'));
const RESERVATION_MS = 15 * 60_000;

db.exec(`CREATE TABLE IF NOT EXISTS vanity (
  pubkey TEXT PRIMARY KEY,
  secret TEXT NOT NULL,            -- base64 of the 64-byte keypair
  state TEXT NOT NULL DEFAULT 'fresh',   -- fresh | issued | launched
  launcher TEXT,
  issued_at INTEGER,
  created_at INTEGER NOT NULL
)`);

export function addKey(kp) {
  const pk = kp.publicKey.toBase58();
  if (!pk.endsWith(SUFFIX)) throw new Error(`not an ${SUFFIX} key`);
  run('INSERT OR IGNORE INTO vanity (pubkey, secret, created_at) VALUES (?, ?, ?)', pk, Buffer.from(kp.secretKey).toString('base64'), now());
}

/** Pins one key to one wallet (for a CA promised in advance): it leaves the fresh
 *  pool at once, no other wallet can ever be issued it, and that wallet gets it on every prepare (no 15-minute expiry)
 *  until it is launched. Only a key that is still fresh can be pinned (one handed out before may be known to others). */
export function pin(pubkey, launcher) {
  const r = one("UPDATE vanity SET state = 'pinned', launcher = ?, issued_at = ? WHERE pubkey = ? AND state = 'fresh' RETURNING pubkey", launcher, now(), pubkey);
  if (!r) throw new Error(`${pubkey} is not a fresh key in the pool`);
  return r.pubkey;
}
export const pinnedFor = (launcher) => one("SELECT pubkey FROM vanity WHERE state = 'pinned' AND launcher = ?", launcher)?.pubkey || null;
/** A pinned key that will not be used (its wallet launched elsewhere) is retired, never put back: its address is known. */
export const retirePinned = (launcher) => run("UPDATE vanity SET state = 'retired' WHERE state = 'pinned' AND launcher = ?", launcher);

/** One key for `launcher`: its pinned key, else its own unexpired reservation, else the oldest fresh key (marked issued in
 *  the same statement). */
export function issueKey(launcher) {
  const pinned = one("SELECT secret FROM vanity WHERE state = 'pinned' AND launcher = ?", launcher);
  if (pinned) return Keypair.fromSecretKey(Buffer.from(pinned.secret, 'base64'));
  const mine = one("SELECT secret FROM vanity WHERE state = 'issued' AND launcher = ? AND issued_at > ? ORDER BY issued_at DESC LIMIT 1", launcher, now() - RESERVATION_MS);
  if (mine) return Keypair.fromSecretKey(Buffer.from(mine.secret, 'base64'));
  const row = one(`UPDATE vanity SET state = 'issued', issued_at = ?, launcher = ?
    WHERE pubkey = (SELECT pubkey FROM vanity WHERE state = 'fresh' ORDER BY created_at LIMIT 1) RETURNING secret`, now(), launcher);
  return row ? Keypair.fromSecretKey(Buffer.from(row.secret, 'base64')) : null;
}
export const markLaunched = (pubkey) => run("UPDATE vanity SET state = 'launched' WHERE pubkey = ?", pubkey);
/** Does `launcher` hold a reserved key right now (issued, not launched, reservation running)? */
export const holds = (launcher) => Boolean(one("SELECT 1 AS x FROM vanity WHERE state = 'issued' AND launcher = ? AND issued_at > ?", launcher, now() - RESERVATION_MS));
/** A key that chain state makes unusable (an account already at its address) is never issued again. */
export const retire = (pubkey) => run("UPDATE vanity SET state = 'retired' WHERE pubkey = ? AND state = 'issued'", pubkey);

/**
 * Keys whose reservation passed without a launch go back to the pool. Never one with a launch that was sent (a sig),
 * and never one with anything on chain at the address but a plain system account (dust anyone can send).
 */
export async function recycle(max = 5) {
  const rows = all(`SELECT v.pubkey FROM vanity v WHERE v.state = 'issued' AND v.issued_at < ?
    AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.mint = v.pubkey AND (l.status IN ('live', 'created') OR l.sig IS NOT NULL))
    ORDER BY v.issued_at LIMIT ?`, now() - RESERVATION_MS, max);
  let n = 0;
  for (const { pubkey } of rows) {
    const info = await sol.conn.getAccountInfo(new PublicKey(pubkey), 'confirmed');
    if (info && !info.owner.equals(SystemProgram.programId)) { markLaunched(pubkey); continue; }
    db.exec('BEGIN IMMEDIATE');
    try {
      run("DELETE FROM launches WHERE mint = ? AND status IN ('prepared', 'failed') AND sig IS NULL", pubkey);
      run('DELETE FROM launch_preps WHERE mint = ?', pubkey);
      run("UPDATE vanity SET state = 'fresh', launcher = NULL, issued_at = NULL WHERE pubkey = ? AND state = 'issued'", pubkey);
      db.exec('COMMIT');
      n++;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  if (n) console.log(`[vanity] ${n} unused key(s) back in the pool`);
  return n;
}
export const freshCount = () => one("SELECT COUNT(*) AS n FROM vanity WHERE state = 'fresh'").n;

/** Imports every keypair file in the inbox (then deletes it). A file that is not an `edge` keypair is left and logged. */
export function importInbox() {
  if (!fs.existsSync(INBOX)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(INBOX)) {
    if (!f.endsWith(`${SUFFIX}.json`)) continue;
    const p = path.join(INBOX, f);
    try {
      const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, 'utf8'))));
      addKey(kp);
      fs.rmSync(p);
      n++;
    } catch (e) { console.error(`[vanity] ${f}: ${e.message}`); }
  }
  return n;
}

/** Keeps VANITY_TARGET fresh keys: runs the grinder one key at a time, with ALL its arguments (a grinder run bare
 *  starts an all-core grind on the server). */
export function startGrinder() {
  const bin = env('GRIND_BIN', path.join(ROOT, 'tools/grind/target/release/edgenet-grind'));
  const target = num('VANITY_TARGET', 30), threads = String(num('VANITY_THREADS', 1));
  fs.mkdirSync(INBOX, { recursive: true, mode: 0o700 });
  importInbox();
  if (env('VANITY_GRIND', '1') !== '1' || !fs.existsSync(bin)) { console.log(`[vanity] ${freshCount()} fresh, grinder off`); return; }
  let child = null;
  const tick = () => {
    if (child) return;
    importInbox();
    if (freshCount() >= target) return setTimeout(tick, 60_000);
    child = spawn(bin, [SUFFIX, '1', threads, INBOX], { stdio: 'ignore' });
    child.on('exit', (code) => {
      child = null;
      const got = importInbox();
      if (code !== 0) console.error(`[vanity] grinder exited ${code}`);
      else if (got) console.log(`[vanity] +${got} → ${freshCount()} fresh`);
      setTimeout(tick, code === 0 ? 0 : 30_000);
    });
  };
  tick();
  // keys shipped from elsewhere are taken in every 10 s, also while the grinder is busy on its own key
  setInterval(() => { try { const n = importInbox(); if (n) console.log(`[vanity] imported ${n} → ${freshCount()} fresh`); } catch (e) { console.error('[vanity]', e.message); } }, 60_000).unref();
  process.on('exit', () => child?.kill());
  console.log(`[vanity] ${freshCount()} fresh, grinding to ${target} on ${threads} thread(s)`);
}
