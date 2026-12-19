// The stats page: Edgenet as it runs now (its own RPC, cached so visitors never multiply the reads) and what this site
// has written to it (the local database).
import { all, one } from './db.mjs';
import * as edge from '../lib/edge.js';
import * as edgelog from './edgelog.mjs';

const NETWORK_TTL_MS = 15_000;
let cached = null, inflight = null;

async function readNetwork() {
  const [epoch, perf, nodes, version] = await Promise.all([
    edge.rpc('getEpochInfo'),
    edge.rpc('getRecentPerformanceSamples', [60]),
    edge.rpc('getClusterNodes').catch(() => null),
    edge.rpc('getVersion').catch(() => null),
  ]);
  // performance samples are one a minute: transactions and slots over the last hour
  const txs = perf.reduce((s, p) => s + p.numTransactions, 0), secs = perf.reduce((s, p) => s + p.samplePeriodSecs, 0);
  const slots = perf.reduce((s, p) => s + p.numSlots, 0);
  return {
    transactions: epoch.transactionCount, slot: epoch.absoluteSlot, blockHeight: epoch.blockHeight, epoch: epoch.epoch,
    epochProgress: epoch.slotIndex / epoch.slotsInEpoch, nodes: nodes ? nodes.length : null, version: version?.['solana-core'] || null,
    txPerMinute: secs ? Math.round((txs / secs) * 60) : null, slotMs: slots ? Math.round((secs * 1000) / slots) : null,
    minutes: perf.length, at: Date.now(),
  };
}

/** Edgenet's numbers, at most NETWORK_TTL_MS old; on an RPC error the last good read is served (marked stale). */
export async function network() {
  if (cached && Date.now() - cached.at < NETWORK_TTL_MS) return cached;
  inflight ||= readNetwork().then((n) => (cached = n)).finally(() => { inflight = null; });
  try { return await inflight; } catch (e) { if (cached) return { ...cached, stale: true }; throw e; }
}

export function ours() {
  const kinds = Object.fromEntries(all('SELECT kind, COUNT(*) AS n FROM edge_log GROUP BY kind').map((r) => [r.kind, r.n]));
  const cps = edgelog.checkpoints().filter((c) => c.status === 'done');
  const anchors = one("SELECT COUNT(*) AS n FROM edge_anchors WHERE status = 'done'").n;
  const records = Object.values(kinds).reduce((s, n) => s + n, 0) + cps.length;
  const first = one("SELECT MIN(painted_at) AS t FROM launches WHERE paint_status = 'painted'").t;
  return {
    tokens: one("SELECT COUNT(*) AS n FROM launches WHERE paint_status = 'painted'").n,
    records, kinds: { ...kinds, checkpoint: cps.length }, anchors, since: first,
    signatureBytes: records * edge.SIG_LEN,
  };
}

export const SIZES = { ed25519: { signature: 64, publicKey: 32 }, mldsa44: { signature: edge.SIG_LEN, publicKey: edge.PK_LEN } };
