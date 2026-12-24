/**
 * QUANTUM TWINS on Edgenet (lib/twin.js has the format). For every live token the painter creates its twin, a
 * non-transferable Token-2022 mint on Edgenet, and keeps it equal to the token's latest holder backup: every holder
 * whose wallet has a Quantum ID holds, at that post-quantum address, what the wallet held at the backup's slot.
 * Holders without a Quantum ID are unclaimed until they link one; then the next sync mints theirs.
 *
 * Sends go through the painter when nothing else waits (painter.mjs → records.tick → twins.tick). A sync reads the twin
 * accounts from Edgenet right before it is built and mints or burns the DIFFERENCE to the target, so a resent sync never
 * mints twice. A send is called expired only on a positive chain answer, like every other record.
 * A new Edgenet cluster (a reset) starts with no twins: every twin is made again, from the same holder backups.
 */
import bs58 from 'bs58';
import * as archive from './archive.mjs';
import { env, num } from './env.mjs';
import { all, one, run, now } from './db.mjs';
import * as edge from '../lib/edge.js';
import * as T from '../lib/twin.js';
import { EXPLORER } from './coins.mjs';

const PUBLIC_URL = env('PUBLIC_URL', 'https://edgenet.fun');
const MAX_TRIES = 6;
const PER_TX = 16; // holders per sync tx: 16 new accounts + mints + the memo stay under Edgenet's 8,192 B
const log = (m) => console.log(`[twins] ${m}`);
const genesis = () => archive.status().genesis;
const enc = new TextEncoder();
const memoIx = (text) => ({ program: edge.MEMO_PROGRAM, keys: [], data: enc.encode(text) });
const edgeCluster = () => (/edgenet\.solana\.com/.test(edge.RPC) ? 'cluster=edgenet' : `cluster=custom&customUrl=${encodeURIComponent(edge.RPC)}`);
export const addressUrl = (a) => `${EXPLORER}/address/${a}?${edgeCluster()}`;

const rentCache = new Map();
async function rent(space) {
  if (!rentCache.has(space)) rentCache.set(space, await edge.rpc('getMinimumBalanceForRentExemption', [space]));
  return rentCache.get(space);
}
async function accounts(addrs) {
  const out = [];
  for (let i = 0; i < addrs.length; i += 100) {
    const r = await edge.rpc('getMultipleAccounts', [addrs.slice(i, i + 100), { encoding: 'base64', commitment: 'confirmed' }]);
    out.push(...r.value.map((v) => (v ? { owner: v.owner, data: Uint8Array.from(Buffer.from(v.data[0], 'base64')) } : null)));
  }
  return out;
}

/* ───────────── planning ───────────── */
const backupCache = new Map(); // edge_records.id → parsed holder list
function latestBackup(mint) {
  const r = one("SELECT id, tx, slot, memo FROM edge_records WHERE mint = ? AND kind = 'holders' AND status = 'done' AND data IS NOT NULL ORDER BY id DESC LIMIT 1", mint);
  if (!r) return null;
  if (!backupCache.has(r.id)) {
    if (backupCache.size > 500) backupCache.clear();
    backupCache.set(r.id, JSON.parse(one('SELECT data FROM edge_records WHERE id = ?', r.id).data));
  }
  return { ...r, list: backupCache.get(r.id) };
}
/** Target twin balances for a token: Quantum ID address → { wallet, amount } from its latest holder backup. */
function targets(list) {
  const ids = new Map(all('SELECT wallet, address FROM pq_ids').map((r) => [r.wallet, r.address]));
  const want = new Map();
  for (const [w, amt] of list) {
    const a = ids.get(w);
    if (!a) continue;
    const cur = want.get(a);
    want.set(a, { wallet: cur ? cur.wallet : w, amount: (BigInt(cur?.amount ?? 0) + BigInt(amt)).toString() });
  }
  return want;
}

function plan() {
  const g = genesis();
  if (!g || !archive.online()) return;
  // a twin for every live, painted token on this cluster
  for (const l of all(`SELECT mint, symbol FROM launches l WHERE status = 'live' AND paint_status = 'painted'
      AND NOT EXISTS (SELECT 1 FROM twin_txs t WHERE t.mint = l.mint AND t.genesis = ? AND t.kind = 'twin' AND t.status != 'failed') ORDER BY paint_seq`, g)) {
    run("INSERT INTO twin_txs (mint, genesis, kind, created_at) VALUES (?, ?, 'twin', ?)", l.mint, g, now());
    log(`$${l.symbol}: twin queued`);
  }
  // syncs: one token at a time each, after its twin landed
  const made = all(`SELECT t.mint, l.symbol FROM twin_txs t JOIN launches l ON l.mint = t.mint WHERE t.genesis = ? AND t.kind = 'twin' AND t.status = 'done'
      AND NOT EXISTS (SELECT 1 FROM twin_txs s WHERE s.mint = t.mint AND s.genesis = t.genesis AND s.status IN ('queued', 'sent'))
      AND NOT EXISTS (SELECT 1 FROM twin_txs f WHERE f.mint = t.mint AND f.genesis = t.genesis AND f.kind = 'twin-sync' AND f.status = 'failed' AND f.created_at > ?)`, g, now() - 30 * 60_000);
  for (const m of made) {
    const b = latestBackup(m.mint);
    if (!b) continue;
    const want = targets(b.list);
    const have = new Map(all('SELECT owner, wallet, amount FROM twin_balances WHERE mint = ? AND genesis = ?', m.mint, g).map((r) => [r.owner, r]));
    const changes = [];
    for (const [owner, w] of want) if (have.get(owner)?.amount !== w.amount) changes.push([owner, w.wallet, w.amount]);
    for (const [owner, h] of have) if (!want.has(owner) && h.amount !== '0') changes.push([owner, h.wallet, '0']);
    if (!changes.length) continue;
    for (let i = 0; i < changes.length; i += PER_TX) {
      run("INSERT INTO twin_txs (mint, genesis, kind, backup_id, changes, created_at) VALUES (?, ?, 'twin-sync', ?, ?, ?)", m.mint, g, b.id, JSON.stringify(changes.slice(i, i + PER_TX)), now());
    }
    log(`$${m.symbol}: ${changes.length} twin balance${changes.length === 1 ? '' : 's'} to sync (holder backup #${b.id})`);
  }
}

/* ───────────── building ───────────── */
const launchOf = (mint) => one('SELECT mint, symbol, name FROM launches WHERE mint = ?', mint);
export const twinMemo = (l, twin) => `EDGENET TWIN v1\ntoken: $${l.symbol} ${l.mint}\ntwin: ${twin}`;
export const syncMemo = (l, twin, b) => `EDGENET TWIN SYNC v1\ntoken: $${l.symbol} ${l.mint}\ntwin: ${twin}\nholder backup: ${b.tx}\nsolana slot: ${b.slot}`;

/** Instructions for one queued row, from what Edgenet holds now; null when there is nothing left to do. */
async function build(row, painter) {
  const l = launchOf(row.mint);
  const P = painter.addressB58, twin = T.twinAddress(P, row.mint);
  if (row.kind === 'twin') {
    const [acc] = await accounts([twin]);
    if (acc) {
      if (acc.owner !== T.TOKEN_2022) throw new Error(`twin address ${twin} is taken by another program`);
      return null; // made already (an earlier send landed)
    }
    const name = T.twinName(l.name), symbol = T.twinSymbol(l.symbol), uri = `${PUBLIC_URL}/api/twin/${row.mint}.json`;
    const mintRent = await rent(T.MINT_SPACE + T.metadataSpace(name, symbol, uri));
    return [...T.createTwinIxs({ painter: P, mint: row.mint, name, symbol, uri, mintRent }), memoIx(twinMemo(l, twin))];
  }
  const changes = JSON.parse(row.changes);
  const addrs = changes.map(([owner]) => T.holderAccount(P, twin, owner));
  const accs = await accounts(addrs);
  const acctRent = await rent(T.ACCOUNT_SPACE);
  const ixs = [];
  changes.forEach(([owner, , target], i) => {
    const want = BigInt(target), a = accs[i];
    if (!a) {
      if (want === 0n) return;
      ixs.push(...T.openAccountIxs({ painter: P, twin, owner, rent: acctRent }), T.ix.mintTo(twin, addrs[i], P, want));
      return;
    }
    const d = T.decodeAccount(a.data);
    if (a.owner !== T.TOKEN_2022 || d?.mint !== twin || d.owner !== owner) throw new Error(`twin account ${addrs[i]} does not match`);
    if (d.amount < want) ixs.push(T.ix.mintTo(twin, addrs[i], P, want - d.amount));
    else if (d.amount > want) ixs.push(T.ix.burn(addrs[i], twin, P, d.amount - want));
  });
  if (!ixs.length) return null;
  const b = one('SELECT tx, slot FROM edge_records WHERE id = ?', row.backup_id);
  return [...ixs, memoIx(syncMemo(l, twin, b))];
}

function applyDone(row) {
  if (row.kind !== 'twin-sync') return;
  for (const [owner, wallet, amount] of JSON.parse(row.changes)) {
    run(`INSERT INTO twin_balances (mint, genesis, owner, wallet, amount, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(mint, genesis, owner) DO UPDATE SET wallet = excluded.wallet, amount = excluded.amount, updated_at = excluded.updated_at`, row.mint, row.genesis, owner, wallet, amount, now());
  }
}

/* ───────────── sending ───────────── */
async function settle(row) {
  const t = await edge.rpc('getTransaction', [row.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
  if (t) {
    if (t.meta?.err) {
      run('UPDATE twin_txs SET status = ?, error = ?, tx = NULL, last_valid = NULL WHERE id = ?', row.tries >= MAX_TRIES ? 'failed' : 'queued', JSON.stringify(t.meta.err).slice(0, 200), row.id);
      return 'error';
    }
    run("UPDATE twin_txs SET status = 'done', slot = ?, done_at = ?, error = NULL WHERE id = ?", t.slot, t.blockTime ? t.blockTime * 1000 : now(), row.id);
    applyDone(row);
    log(`${row.kind} #${row.id} landed in Edgenet block ${t.slot}: ${row.tx}`);
    return 'done';
  }
  const height = await edge.rpc('getBlockHeight', [{ commitment: 'confirmed' }]);
  if (height > row.last_valid) {
    const again = await edge.rpc('getTransaction', [row.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
    if (again) return 'wait';
    run("UPDATE twin_txs SET status = 'queued', tx = NULL, last_valid = NULL, error = 'expired, sent again' WHERE id = ?", row.id);
    return 'expired';
  }
  return 'wait';
}

export async function tick(signer, ensureFunds) {
  if (env('TWINS', '1') !== '1') return 'idle';
  const sent = one("SELECT * FROM twin_txs WHERE status = 'sent' ORDER BY id LIMIT 1");
  if (sent) return settle(sent);
  const g = genesis();
  const row = one("SELECT * FROM twin_txs WHERE status = 'queued' AND genesis = ? ORDER BY CASE kind WHEN 'twin' THEN 0 ELSE 1 END, id LIMIT 1", g);
  if (!row) return 'idle';
  // a row with a height but no tx may have been sent just before a crash: wait until that send can no longer land,
  // then build again from what Edgenet holds (build() always reads the accounts first)
  if (row.last_valid && !row.tx) {
    if ((await edge.rpc('getBlockHeight', [{ commitment: 'confirmed' }])) <= row.last_valid) return 'wait';
    run('UPDATE twin_txs SET last_valid = NULL WHERE id = ?', row.id);
  }
  run('UPDATE twin_txs SET tries = tries + 1 WHERE id = ?', row.id);
  try {
    const ixs = await build(row, signer);
    if (!ixs) { // nothing to send: Edgenet already holds the target
      run("UPDATE twin_txs SET status = 'done', done_at = ?, error = 'already on Edgenet' WHERE id = ?", now(), row.id);
      applyDone(row);
      return 'done';
    }
    await ensureFunds(signer);
    const { value } = await edge.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]).catch((e) => { if (!e.rpc) e.unsent = true; throw e; });
    const tx = edge.signTx(T.buildMessage({ payer: signer.address, blockhash: value.blockhash, instructions: ixs }), signer);
    // the height first: a crash after the send never sends it again before that send expired
    run('UPDATE twin_txs SET last_valid = ? WHERE id = ?', value.lastValidBlockHeight, row.id);
    const id = await edge.rpc('sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    run("UPDATE twin_txs SET status = 'sent', tx = ? WHERE id = ?", id, row.id);
    log(`${row.kind} #${row.id} sent (${tx.length} B): ${id}`);
    return 'sent';
  } catch (e) {
    if (e.unsent) { run('UPDATE twin_txs SET tries = tries - 1 WHERE id = ?', row.id); archive.missed(); return 'wait'; }
    run('UPDATE twin_txs SET status = ?, error = ? WHERE id = ?', row.tries + 1 >= MAX_TRIES ? 'failed' : 'queued', e.message.slice(0, 200), row.id);
    throw e;
  }
}

let timer = null, busy = false;
export function start() {
  if (env('PAINTER', '1') !== '1' || env('TWINS', '1') !== '1') return;
  const loop = () => { if (busy) return; busy = true; try { plan(); } catch (e) { log(e.message); } finally { busy = false; } };
  timer = setInterval(loop, num('TWINS_POLL_MS', 60_000));
  setTimeout(loop, 15_000);
}

/* ───────────── views ───────────── */
/** A token's twin on the running cluster: its address, who claimed it, and how it matches the holder backup. */
export function forToken(mint, painterAddr) {
  const g = genesis();
  const made = one("SELECT * FROM twin_txs WHERE mint = ? AND genesis = ? AND kind = 'twin' AND status != 'failed' ORDER BY id DESC LIMIT 1", mint, g);
  if (!made) return null;
  const twin = T.twinAddress(painterAddr, mint);
  const rows = all("SELECT owner, wallet, amount FROM twin_balances WHERE mint = ? AND genesis = ? AND amount != '0'", mint, g)
    .sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1));
  const lastSync = one("SELECT * FROM twin_txs WHERE mint = ? AND genesis = ? AND kind = 'twin-sync' AND status = 'done' AND tx IS NOT NULL ORDER BY id DESC LIMIT 1", mint, g);
  const synced = one("SELECT MAX(backup_id) b FROM twin_txs WHERE mint = ? AND genesis = ? AND kind = 'twin-sync' AND status = 'done'", mint, g)?.b;
  const pending = one("SELECT COUNT(*) n FROM twin_txs WHERE mint = ? AND genesis = ? AND status IN ('queued', 'sent')", mint, g).n;
  const b = latestBackup(mint);
  const sum = (xs) => xs.reduce((s, x) => s + BigInt(x), 0n).toString();
  return {
    twin, url: addressUrl(twin), status: made.status, genesis: g, painter: painterAddr,
    created: made.status === 'done' ? { tx: made.tx, txUrl: made.tx ? `/tx/${made.tx}` : null, slot: made.slot, at: made.done_at } : null,
    clusters: one("SELECT COUNT(DISTINCT genesis) n FROM twin_txs WHERE mint = ? AND kind = 'twin' AND status = 'done'", mint).n,
    backup: b ? { id: b.id, tx: b.tx, slot: b.slot, holders: b.list.length, held: sum(b.list.map((x) => x[1])), synced: synced === b.id } : null,
    claimed: rows.slice(0, 100).map((r) => ({ wallet: r.wallet, address: r.owner, amount: r.amount, account: T.holderAccount(painterAddr, twin, r.owner) })),
    claimedCount: rows.length, claimedAmount: sum(rows.map((r) => r.amount)),
    lastSync: lastSync ? { tx: lastSync.tx, txUrl: `/tx/${lastSync.tx}`, slot: lastSync.slot, at: lastSync.done_at } : null,
    syncing: pending > 0,
  };
}

/** A wallet's twins: what its Quantum ID holds on Edgenet, and what it would hold once linked (unclaimed). */
export function forWallet(wallet, painterAddr) {
  const g = genesis();
  const id = one('SELECT address FROM pq_ids WHERE wallet = ?', wallet);
  const held = new Map(all("SELECT b.mint, b.owner, b.amount FROM twin_balances b WHERE b.wallet = ? AND b.genesis = ? AND b.amount != '0'", wallet, g).map((r) => [r.mint, r]));
  const out = [];
  for (const l of all("SELECT mint, symbol, name, image FROM launches WHERE status = 'live' AND paint_status = 'painted' ORDER BY paint_seq DESC")) {
    const b = latestBackup(l.mint);
    const inBackup = b?.list.find(([w]) => w === wallet)?.[1] ?? null;
    const h = held.get(l.mint);
    if (!inBackup && !h) continue;
    const twin = T.twinAddress(painterAddr, l.mint);
    out.push({ mint: l.mint, symbol: l.symbol, name: l.name, image: l.image, twin, twinUrl: addressUrl(twin), backupAmount: inBackup, twinAmount: h?.amount ?? null,
      account: id ? T.holderAccount(painterAddr, twin, id.address) : null, state: h ? (h.amount === inBackup ? 'mirrored' : 'syncing') : id ? 'syncing' : 'unclaimed' });
  }
  return { address: id?.address ?? null, twins: out };
}

/** Token metadata JSON the twin's TokenMetadata points at. */
export function metadata(mint) {
  const l = one("SELECT mint, symbol, name, image FROM launches WHERE mint = ? AND status = 'live'", mint);
  if (!l) return null;
  return {
    name: T.twinName(l.name), symbol: T.twinSymbol(l.symbol), image: l.image ? new URL(l.image, PUBLIC_URL).href : undefined,
    description: `The post-quantum twin of $${l.symbol} (${l.mint}) on Solana Edgenet. Each holder with a Quantum ID holds here what their wallet held at the latest holder backup. Not transferable.`,
    external_url: `${PUBLIC_URL}/coin/${l.mint}`,
  };
}

export const totals = () => ({
  twins: one("SELECT COUNT(*) n FROM twin_txs WHERE kind = 'twin' AND status = 'done' AND genesis = ?", genesis()).n,
  claimed: one("SELECT COUNT(DISTINCT owner) n FROM twin_balances WHERE genesis = ? AND amount != '0'", genesis()).n,
});
// used by the e2e test
export const _plan = plan;
