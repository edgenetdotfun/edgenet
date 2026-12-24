// One SQLite file (node:sqlite, no native build).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, env } from './env.mjs';

export const DB_PATH = env('DB_PATH', path.join(ROOT, 'data', 'edgenet.db'));
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
CREATE TABLE IF NOT EXISTS launches (
  mint TEXT PRIMARY KEY,
  launcher TEXT NOT NULL,          -- the wallet that paid and signed the pump.fun create
  name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  description TEXT,
  image TEXT,                      -- our own copy: /api/logos/<hash>.<ext>
  metadata_uri TEXT NOT NULL,
  socials_json TEXT NOT NULL DEFAULT '{}',
  holder_rewards INTEGER NOT NULL DEFAULT 1,
  tx_hash TEXT,                    -- sha256 of the prepared message: submit relays only that transaction
  mint_secret TEXT,                -- the mint keypair until the coin exists (then deleted)
  status TEXT NOT NULL,            -- prepared | created | live | failed
  sig TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  live_at INTEGER,
  updated_at INTEGER NOT NULL,
  -- the painting on Edgenet
  paint_seq INTEGER,               -- place in line, given when the coin goes live (1, 2, 3 …)
  paint_status TEXT,               -- queued | sent | painted | failed (NULL until live)
  paint_grid TEXT,                 -- the emoji rows, newline-joined (what the memo carries under its header)
  paint_tx TEXT,                   -- Edgenet transaction id
  paint_slot INTEGER,              -- the Edgenet block (slot) it landed in
  paint_alone INTEGER,             -- 1 when ours was the only transaction in that block
  paint_bytes INTEGER,             -- the transaction's size
  paint_last_valid INTEGER,        -- block height after which an unlanded send is expired
  paint_tries INTEGER NOT NULL DEFAULT 0,
  paint_error TEXT,
  painted_at INTEGER
);
CREATE INDEX IF NOT EXISTS launches_status ON launches(status, live_at);
CREATE INDEX IF NOT EXISTS launches_paint ON launches(paint_status, paint_seq);
CREATE UNIQUE INDEX IF NOT EXISTS launches_seq ON launches(paint_seq) WHERE paint_seq IS NOT NULL;
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- an earlier prepared launch of the same mint, kept when it is prepared again: the wallet may still sign the earlier one
CREATE TABLE IF NOT EXISTS launch_preps (hash TEXT PRIMARY KEY, mint TEXT NOT NULL, row TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS launch_preps_mint ON launch_preps(mint);
-- QUANTUM TWINS (api/twins.mjs): every Edgenet transaction that creates or syncs a token's twin, per Edgenet cluster.
-- kind 'twin' creates it, 'twin-sync' mints/burns holders' twin balances to one holder backup (backup_id = edge_records.id)
CREATE TABLE IF NOT EXISTS twin_txs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT NOT NULL, genesis TEXT NOT NULL, kind TEXT NOT NULL, backup_id INTEGER,
  changes TEXT,                  -- twin-sync: [[edgenet address, wallet, amount]] the target balances it sets
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | sent | done | failed
  tx TEXT, slot INTEGER, last_valid INTEGER, tries INTEGER NOT NULL DEFAULT 0, error TEXT,
  created_at INTEGER NOT NULL, done_at INTEGER
);
CREATE INDEX IF NOT EXISTS twin_txs_mint ON twin_txs (mint, genesis, kind, id);
CREATE INDEX IF NOT EXISTS twin_txs_status ON twin_txs (status, id);
-- each holder's twin balance as the last landed sync set it (an account exists once a row does)
CREATE TABLE IF NOT EXISTS twin_balances (
  mint TEXT NOT NULL, genesis TEXT NOT NULL, owner TEXT NOT NULL, wallet TEXT NOT NULL, amount TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (mint, genesis, owner)
);
-- QUANTUM CLAIMS (api/exposure.mjs): a wallet's holdings at one Solana slot, which a claim record commits to
CREATE TABLE IF NOT EXISTS pq_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, wallet TEXT NOT NULL, slot INTEGER NOT NULL, lamports TEXT NOT NULL,
  data TEXT NOT NULL,            -- [[mint, raw amount]] sorted like a holder list, SOL as the wrapped SOL mint
  root TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pq_snapshots_wallet ON pq_snapshots (wallet, id);
`);
// later columns (each added once to an existing database)
// pair_mint: the token a coin is paired with (null = SOL), e.g. $EDGE once it is live;
// pair_symbol: its ticker when the launch was prepared (any pump.fun pair)
// message: the deployer's message for Edgenet; message_sign: they asked to sign it with their wallet;
// message_sig: that ed25519 signature (base58), checked at submit; message_hidden: taken off edgenet.fun (stays on Edgenet)
// paint_revives: how often a failed painting was put back in line
// split_json: a creator fee SPLIT's recipients [{ kind, id, bps, address, label }] (null: holders or deployer);
// split_status: prepared | pending (live, the lock not confirmed yet) | locked | unlocked (the lock expired unsent: the
//   launcher signs it again from the token page) | failed; lock_hash / lock_tx: the separate lock transaction the wallet
//   signed with the launch (when it did not fit in one), its signed copy kept until it lands; lock_sig: its signature
for (const [col, def] of [['split_json', 'TEXT'], ['split_status', 'TEXT'], ['lock_hash', 'TEXT'], ['lock_tx', 'TEXT'], ['lock_sig', 'TEXT'], ['split_error', 'TEXT'], ['dev_buy_lamports', "TEXT NOT NULL DEFAULT '0'"], ['pair_mint', 'TEXT'], ['pair_symbol', 'TEXT'],
  ['message', 'TEXT'], ['message_sign', 'INTEGER NOT NULL DEFAULT 0'], ['message_sig', 'TEXT'], ['message_hidden', 'INTEGER NOT NULL DEFAULT 0'], ['paint_revives', 'INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare('PRAGMA table_info(launches)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE launches ADD COLUMN ${col} ${def}`);
}

export const now = () => Date.now();
export const one = (sql, ...params) => db.prepare(sql).get(...params);
export const all = (sql, ...params) => db.prepare(sql).all(...params);
export const run = (sql, ...params) => db.prepare(sql).run(...params);
export const getKv = (k, fallback = null) => { const r = one('SELECT value FROM kv WHERE key = ?', k); return r ? JSON.parse(r.value) : fallback; };
export const setKv = (k, v) => run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v));
