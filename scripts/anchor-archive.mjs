#!/usr/bin/env node
// Anchors an archive FILE on Solana mainnet: one Memo transaction naming the file's SHA-256, size and contents, paid by the
// log's anchor key (api/edgelog.mjs). Anyone can then check that a copy is byte for byte the one anchored at that slot:
//   node scripts/verify-archive.mjs archive/edgenet-archive.json --anchor <signature>
// Dry by default (prints the memo, the payer and its balance); --send sends it. The same file is never anchored twice:
// the anchor is recorded as sent BEFORE it is sent, and a rerun only settles it from the chain's own answer.
//   node scripts/anchor-archive.mjs archive/edgenet-archive.json [--send]
import fs from 'node:fs';
import crypto from 'node:crypto';
import bs58 from 'bs58';
import { db, one, run } from '../api/db.mjs';
import * as sol from '../api/sol.mjs';
import { anchorKeypair, anchorIxs } from '../api/edgelog.mjs';
import { archiveAnchorText } from '../lib/log.js';

const [file, flag] = process.argv.slice(2);
if (!file) { console.error('usage: node scripts/anchor-archive.mjs <archive.json> [--send]'); process.exit(2); }
db.exec(`CREATE TABLE IF NOT EXISTS archive_anchors (
  sha256 TEXT PRIMARY KEY, memo TEXT NOT NULL, sig TEXT, status TEXT NOT NULL, slot INTEGER, last_valid INTEGER, at INTEGER NOT NULL)`);

const bytes = fs.readFileSync(file), a = JSON.parse(bytes.toString('utf8'));
const geneses = [...new Set(a.transactions.map((t) => t.genesis).filter(Boolean))];
const memo = archiveAnchorText({ sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, transactions: a.transactions.length, checkpoints: a.checkpoints.length, geneses });
const sha = memo.split(' ')[3];
console.log(memo, `(${Buffer.byteLength(memo)} B)`);

const settle = async (row) => {
  for (let i = 0; i < 40; i++) {
    const st = (await sol.conn.getSignatureStatuses([row.sig], { searchTransactionHistory: true })).value[0];
    if (st?.err) { run("UPDATE archive_anchors SET status = 'failed' WHERE sha256 = ?", sha); console.log('failed on chain:', JSON.stringify(st.err)); return 1; }
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
      run("UPDATE archive_anchors SET status = 'done', slot = ? WHERE sha256 = ?", st.slot, sha);
      console.log(`anchored on Solana mainnet in slot ${st.slot}: ${row.sig}\nhttps://solscan.io/tx/${row.sig}`);
      return 0;
    }
    if ((await sol.conn.getBlockHeight('confirmed')) > row.last_valid && !st) {
      run("UPDATE archive_anchors SET status = 'expired' WHERE sha256 = ?", sha);
      console.log('expired without landing: nothing was spent. Run again to send a new one.');
      return 1;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log(`still not confirmed: ${row.sig} (run again to settle it)`);
  return 1;
};

const prev = one('SELECT * FROM archive_anchors WHERE sha256 = ?', sha);
if (prev?.status === 'done') { console.log(`already anchored in slot ${prev.slot}: ${prev.sig}`); process.exit(0); }
if (prev?.status === 'sent') process.exit(await settle(prev));

const kp = anchorKeypair();
if (!kp) { console.error('no anchor key on this machine'); process.exit(1); }
const bal = await sol.conn.getBalance(kp.publicKey);
console.log(`payer ${kp.publicKey.toBase58()} holds ${(bal / 1e9).toFixed(6)} SOL; the anchor costs about 0.00001 SOL`);
if (flag !== '--send') { console.log('dry run: nothing sent (add --send)'); process.exit(0); }
if (bal < 20_000) { console.error('the anchor key needs funding first'); process.exit(1); }
const built = await sol.v0(kp.publicKey, anchorIxs(memo), [kp]);
const sig = bs58.encode(built.tx.signatures[0]);
run(`INSERT INTO archive_anchors (sha256, memo, sig, status, last_valid, at) VALUES (?, ?, ?, 'sent', ?, ?)
  ON CONFLICT(sha256) DO UPDATE SET sig = excluded.sig, status = 'sent', last_valid = excluded.last_valid, at = excluded.at`, sha, memo, sig, built.lastValidBlockHeight, Date.now());
try { await sol.conn.sendTransaction(built.tx, { skipPreflight: true, maxRetries: 3 }); } catch (e) { console.log(`send: ${e.message} (settled from the chain)`); }
process.exit(await settle({ sig, last_valid: built.lastValidBlockHeight }));
