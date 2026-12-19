// Server state machines on a throwaway database: no network (the one chain read is stubbed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'edgenet-state-')), 'test.db');
process.env.LOG = '0'; process.env.RECORDS = '0'; process.env.PAINTER = '0';
const { db, run, one, now } = await import('../api/db.mjs');
const launch = await import('../api/launch.mjs');
const vanity = await import('../api/vanity.mjs');
const painter = await import('../api/painter.mjs');
const sol = await import('../api/sol.mjs');
const { Keypair, SystemProgram } = await import('@solana/web3.js');

const fakeTx = (bytes) => ({ message: { serialize: () => Buffer.from(bytes) } });
const hashOf = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
function insertLaunch(mint, launcher, txHash, name, { status = 'prepared', updated_at = now() } = {}) {
  run(`INSERT INTO launches (mint, launcher, name, symbol, metadata_uri, tx_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, 'TEST', 'ipfs://test', ?, ?, ?, ?)`, mint, launcher, name, txHash, status, now(), updated_at);
}

test('a launch prepared again keeps the earlier one the wallet may be signing', () => {
  const mint = Keypair.generate().publicKey.toBase58(), wallet = Keypair.generate().publicKey.toBase58();
  const first = [1, 2, 3], second = [4, 5, 6];
  insertLaunch(mint, wallet, hashOf(first), 'First');
  // what prepare does when the same wallet prepares again: the earlier row is kept aside, the new one replaces it
  const prior = one('SELECT * FROM launches WHERE mint = ?', mint);
  run('INSERT INTO launch_preps (hash, mint, row, created_at) VALUES (?, ?, ?, ?)', prior.tx_hash, mint, JSON.stringify(prior), now());
  run('DELETE FROM launches WHERE mint = ?', mint);
  insertLaunch(mint, wallet, hashOf(second), 'Second');

  const cur = one('SELECT * FROM launches WHERE mint = ?', mint);
  assert.equal(launch.signedPrepare(cur, fakeTx(second)).name, 'Second', 'the newer one, when that is what was signed');
  const restored = launch.signedPrepare(cur, fakeTx(first));
  assert.equal(restored.name, 'First', 'the earlier one, when that is what was signed');
  assert.equal(restored.tx_hash, hashOf(first));
  assert.equal(launch.signedPrepare(restored, fakeTx([9, 9])).tx_hash, hashOf(first), 'an unknown transaction changes nothing');
});

test('an unused vanity key goes back to the pool after its reservation; a used one is retired', async () => {
  const unused = Keypair.generate(), used = Keypair.generate(), fresh = Keypair.generate();
  const longAgo = now() - 20 * 60_000;
  for (const [k, at] of [[unused, longAgo], [used, longAgo], [fresh, now()]]) {
    run("INSERT INTO vanity (pubkey, secret, state, launcher, issued_at, created_at) VALUES (?, ?, 'issued', 'W', ?, ?)", k.publicKey.toBase58(), Buffer.from(k.secretKey).toString('base64'), at, at);
  }
  insertLaunch(unused.publicKey.toBase58(), 'W', 'h1', 'Never signed', { status: 'failed' });
  const original = sol.conn.getAccountInfo;
  sol.conn.getAccountInfo = async (pk) => (pk.toBase58() === used.publicKey.toBase58() ? { owner: Keypair.generate().publicKey } : pk.toBase58() === unused.publicKey.toBase58() ? { owner: SystemProgram.programId } : null);
  try { await vanity.recycle(); } finally { sol.conn.getAccountInfo = original; }
  const state = (k) => one('SELECT state FROM vanity WHERE pubkey = ?', k.publicKey.toBase58()).state;
  assert.equal(state(unused), 'fresh', 'dust at the address does not count as use');
  assert.equal(one('SELECT COUNT(*) n FROM launches WHERE mint = ?', unused.publicKey.toBase58()).n, 0);
  assert.equal(state(used), 'launched', 'an account owned by a program retires the key');
  assert.equal(state(fresh), 'issued', 'still inside its reservation');
});

test('a failed painting is put back in line later, and not forever', () => {
  const mint = Keypair.generate().publicKey.toBase58();
  insertLaunch(mint, 'W', 'h2', 'Painting', { status: 'live', updated_at: now() - 11 * 60_000 });
  run("UPDATE launches SET paint_status = 'failed', paint_tries = 6, paint_seq = 1 WHERE mint = ?", mint);
  painter.revive();
  let r = one('SELECT paint_status, paint_tries, paint_revives FROM launches WHERE mint = ?', mint);
  assert.deepEqual([r.paint_status, r.paint_tries, r.paint_revives], ['queued', 0, 1]);
  run("UPDATE launches SET paint_status = 'failed', updated_at = ? WHERE mint = ?", now() - 11 * 60_000, mint);
  painter.revive();
  assert.equal(one('SELECT paint_status FROM launches WHERE mint = ?', mint).paint_status, 'failed', 'the second wait is 20 minutes');
  run("UPDATE launches SET paint_revives = ?, updated_at = 0 WHERE mint = ?", painter.MAX_REVIVES, mint);
  painter.revive();
  assert.equal(one('SELECT paint_status FROM launches WHERE mint = ?', mint).paint_status, 'failed', 'after the last revival it stays failed');
});

test('a blocked address is retired and the wallet gets another; holds() follows the reservation', () => {
  run("DELETE FROM vanity");
  const a = Keypair.generate(), b = Keypair.generate();
  for (const k of [a, b]) run("INSERT INTO vanity (pubkey, secret, state, created_at) VALUES (?, ?, 'fresh', ?)", k.publicKey.toBase58(), Buffer.from(k.secretKey).toString('base64'), now() + (k === a ? 0 : 1));
  const wallet = Keypair.generate().publicKey.toBase58();
  assert.equal(vanity.holds(wallet), false);
  const first = vanity.issueKey(wallet).publicKey.toBase58();
  assert.equal(vanity.holds(wallet), true);
  assert.equal(vanity.issueKey(wallet).publicKey.toBase58(), first, 'the same wallet keeps its address');
  vanity.retire(first);
  assert.equal(vanity.holds(wallet), false);
  const second = vanity.issueKey(wallet).publicKey.toBase58();
  assert.notEqual(second, first, 'a retired address is never issued again');
  vanity.markLaunched(second);
  assert.equal(vanity.holds(wallet), false, 'a sent launch stops counting at once');
});

test.after(() => db.close());
