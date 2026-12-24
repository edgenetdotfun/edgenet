// EDGENET IS A TEST CLUSTER (created 2026-12-17 with a seven-day lifetime). Two things here keep this site honest when it
// goes away, or is replaced by a new one:
//   1. HEALTH: Edgenet is asked for its genesis hash every minute. Down (3 misses in a row) or a different genesis (a new
//      cluster) pauses the painter, the records and the log, without spending their tries; the same cluster coming
//      back resumes them by itself. A new cluster stays paused until it is accepted by hand (kv edgeGenesisAccept).
//   2. ARCHIVE: the signed bytes of every Edgenet transaction this site sent (paintings, records, Quantum ID posts and
//      the log's own checkpoints), each checked with ML-DSA-44 before it is kept. A signature verifies from the bytes
//      alone, and the log's roots are anchored on Solana mainnet, so every record stays provable without Edgenet:
//      the browser falls back to these bytes (GET /api/archive/tx/<sig>), and GET /api/archive.json is all of it.
import { all, one, run, db, getKv, setKv } from './db.mjs';
import * as edge from '../lib/edge.js';
import { env, num } from './env.mjs';

const log = (...a) => console.log('[archive]', ...a);
// the Edgenet every record so far landed on (created 2026-12-17): a cluster answering with any other genesis is a new one
const KNOWN_GENESIS = env('EDGE_GENESIS', 'wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk');
const knownGenesis = () => getKv('edgeGenesis', null) || KNOWN_GENESIS || null;
const now = () => Date.now();

db.exec(`
CREATE TABLE IF NOT EXISTS edge_archive (
  tx TEXT PRIMARY KEY,
  kind TEXT NOT NULL,        -- painting | cert | holders | … | log (a checkpoint) | id | guestbook | …
  ref TEXT,                  -- the token (or wallet) it belongs to
  slot INTEGER,
  raw TEXT NOT NULL,         -- the signed transaction, base64, exactly as Edgenet served it
  genesis TEXT,              -- the Edgenet it landed on
  at INTEGER NOT NULL
);
`);

/* ───────────── health ───────────── */

let state = { status: 'unknown', genesis: knownGenesis(), checkedAt: 0, misses: 0, since: now() };
const set = (status) => { if (state.status !== status) { log(`Edgenet ${state.status} → ${status}`); state = { ...state, status, since: now() }; } };
export async function check() {
  let g = null;
  try { g = await edge.rpc('getGenesisHash', [], { timeoutMs: 8_000 }); } catch {}
  state.checkedAt = now();
  // a running Edgenet must miss three checks in a row; one that has not answered since start is down at once
  if (!g) { state.misses++; if (state.misses >= 3 || state.status === 'unknown') set('down'); return state; }
  state.misses = 0;
  const known = knownGenesis();
  if (!known) { setKv('edgeGenesis', g); state.genesis = g; set('up'); return state; }
  if (g === known) { set('up'); return state; }
  // a new cluster: nothing is written to it until it is accepted (records name slots of the old one)
  if (getKv('edgeGenesisAccept', null) === g) { setKv('edgeGenesisPrev', [...(getKv('edgeGenesisPrev', []) || []), known]); setKv('edgeGenesis', g); state.genesis = g; set('up'); return state; }
  state.newGenesis = g;
  set('new');
  return state;
}
/** True while writing to Edgenet makes sense: the known cluster answered the last check. */
export const online = () => state.status === 'up';
/** A send found Edgenet not answering: check now rather than at the next minute. */
export function missed() { if (!checking) { checking = true; check().finally(() => { checking = false; }); } }
let checking = false;
export const status = () => ({ status: state.status, genesis: state.genesis, since: state.since, checkedAt: state.checkedAt, ...(state.newGenesis && state.status === 'new' ? { newGenesis: state.newGenesis } : {}) });

/* ───────────── archive ───────────── */

function keep(tx, kind, ref, slot, raw) {
  run('INSERT OR IGNORE INTO edge_archive (tx, kind, ref, slot, raw, genesis, at) VALUES (?, ?, ?, ?, ?, ?, ?)', tx, kind, ref ?? null, slot ?? null, raw, knownGenesis(), now());
}
// every Edgenet transaction this site sent and saw land, not archived yet
const missing = (limit) => all(`
  SELECT tx, kind, ref, slot FROM (
    SELECT paint_tx tx, 'painting' kind, mint ref, paint_slot slot FROM launches WHERE paint_status = 'painted' AND paint_tx IS NOT NULL
    UNION ALL SELECT tx, kind, mint, slot FROM edge_records WHERE status = 'done' AND tx IS NOT NULL
    UNION ALL SELECT tx, kind, COALESCE(mint, wallet), slot FROM pq_posts WHERE status = 'done' AND tx IS NOT NULL
    UNION ALL SELECT tx, kind, mint, slot FROM twin_txs WHERE status = 'done' AND tx IS NOT NULL
  ) WHERE tx NOT IN (SELECT tx FROM edge_archive) LIMIT ?`, limit);

/** Copies the log's own kept bytes (no network), then fetches what is left from Edgenet, a few at a time. */
export async function sweep(max = num('ARCHIVE_PER_ROUND', 40)) {
  // the transparency log already holds most of them, checked when they were logged
  run(`INSERT OR IGNORE INTO edge_archive (tx, kind, ref, slot, raw, genesis, at)
    SELECT tx, kind, ref, slot, raw, ?, ? FROM edge_log WHERE raw IS NOT NULL`, knownGenesis(), now());
  if (!online()) return 0;
  let n = 0;
  for (const r of missing(max)) {
    let t;
    try { t = await edge.rpc('getTransaction', [r.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }], { timeoutMs: 15_000 }); } catch (e) { log(`${r.tx}: ${e.message}`); break; }
    if (!t) continue; // not served (yet): next round
    const raw = Uint8Array.from(Buffer.from(Array.isArray(t.transaction) ? t.transaction[0] : t.transaction, 'base64'));
    if (!edge.inspectV2(raw).ok) { log(`${r.tx}: does not verify, not archived`); continue; }
    keep(r.tx, r.kind, r.ref, t.slot ?? r.slot, Buffer.from(raw).toString('base64'));
    n++;
  }
  if (n) log(`${n} transactions archived (${counts().archived} of ${counts().sent})`);
  return n;
}
export const counts = () => ({
  archived: one('SELECT COUNT(*) n FROM edge_archive').n,
  sent: one(`SELECT (SELECT COUNT(*) FROM launches WHERE paint_status = 'painted' AND paint_tx IS NOT NULL)
    + (SELECT COUNT(*) FROM edge_records WHERE status = 'done' AND tx IS NOT NULL)
    + (SELECT COUNT(*) FROM pq_posts WHERE status = 'done' AND tx IS NOT NULL)
    + (SELECT COUNT(*) FROM twin_txs WHERE status = 'done' AND tx IS NOT NULL) n`).n,
});

/** Where a link to an Edgenet transaction goes: the explorer while its cluster runs, else this site's archived copy. */
export function linkFor(sig) {
  const r = one('SELECT genesis, slot FROM edge_archive WHERE tx = ?', String(sig || ''));
  if (r && r.genesis && r.genesis !== knownGenesis()) return { archived: true };
  return { archived: false, slot: r?.slot ?? null };
}

/** One archived transaction, for the browser to check itself when Edgenet does not answer. */
export function tx(sig) {
  const r = one('SELECT tx, kind, ref, slot, raw, genesis FROM edge_archive WHERE tx = ?', String(sig || ''));
  return r || null;
}

let dumpCache = null;
/** Everything: every signed transaction, the log's checkpoints and their Solana mainnet anchors. */
export function dump(painter = null) {
  if (dumpCache && now() - dumpCache.at < 300_000) return dumpCache.body;
  const anchors = all(`SELECT r.tx checkpoint, r.data, a.sig, a.slot FROM edge_records r LEFT JOIN edge_anchors a ON a.record_id = r.id AND a.status = 'done'
    WHERE r.kind = 'log' AND r.status = 'done' ORDER BY r.id`).map((a) => ({ checkpoint: a.checkpoint, ...JSON.parse(a.data || '{}'), mainnetAnchor: a.sig ? { sig: a.sig, slot: a.slot } : null }));
  const body = JSON.stringify({
    about: 'Every Solana Edgenet transaction edgenet.fun sent, as signed (base64). Each verifies with ML-DSA-44 from its bytes alone (lib/edge.js inspectV2); the transparency log (lib/log.js) commits to them, and its checkpoints are anchored on Solana mainnet.',
    generatedAt: new Date().toISOString(),
    edgenet: { rpc: edge.RPC, genesis: knownGenesis(), earlierGeneses: getKv('edgeGenesisPrev', []) || [] },
    painter,
    checkpoints: anchors,
    // genesis: the Edgenet cluster it landed on (slots restart with each cluster); logIndex: its entry in the
    // transparency log (null for the log's own checkpoints)
    transactions: all('SELECT a.tx, a.kind, a.ref, a.slot, a.genesis, l.idx logIndex, a.raw FROM edge_archive a LEFT JOIN edge_log l ON l.tx = a.tx ORDER BY a.at, a.slot, a.tx'),
  });
  dumpCache = { at: now(), body };
  return body;
}

let timer = null, busy = false;
export function start() {
  if (env('ARCHIVE', '1') !== '1') return;
  const loop = async () => {
    if (busy) return;
    busy = true;
    try { await check(); await sweep(); } catch (e) { log(e.message); } finally { busy = false; }
  };
  timer = setInterval(loop, num('EDGE_HEALTH_MS', 60_000));
  loop();
}
