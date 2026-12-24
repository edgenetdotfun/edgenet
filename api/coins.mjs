// The board: coins launched here, their painting, and their market cap.
// Market caps: one batched curve read for the whole board, shared and cached 30 s (an RPC limit is a BURST limit).
// A graduated coin's curve reads ALL ZEROES: it is priced from its PumpSwap pool, never from the curve.
import * as splits from './splits.mjs';
import { sharingConfigAddress } from '../lib/feeshare.mjs';
import { PublicKey } from '@solana/web3.js';
import { all, one, getKv } from './db.mjs';
import * as sol from './sol.mjs';
import { ApiError } from './errors.mjs';
import { bondingCurveAddress, decodeBondingCurve, coinState, holderRewardsAddress, CURVE_TOKENS_FOR_SALE } from '../lib/pump.mjs';
import { placeInLine } from './painter.mjs';
import * as archive from './archive.mjs';
import { RPC as EDGE_RPC } from '../lib/edge.js';

const SUPPLY = 1_000_000_000;
export const EXPLORER = 'https://explorer.solana.com';
const edgeCluster = () => (/edgenet\.solana\.com/.test(EDGE_RPC) ? 'cluster=edgenet' : `cluster=custom&customUrl=${encodeURIComponent(EDGE_RPC)}`);
export const explorerTxUrl = (id) => `${EXPLORER}/tx/${id}?${edgeCluster()}`;
export const explorerBlockUrl = (slot) => `${EXPLORER}/block/${slot}?${edgeCluster()}`;
// links on the site go through /tx/<sig> (api/server.mjs): the explorer while the cluster that holds it runs, this site's archived
// copy once Edgenet was reset (slots restart with each cluster, so an old block number would open a stranger's block)
export const edgeTxUrl = (id) => `/tx/${id}`;
export const edgeBlockUrl = (slot, id) => (id ? `/tx/${id}?view=block` : null);

const capsShared = sol.shared(async () => {
  const rows = all("SELECT mint, pair_mint FROM launches WHERE status = 'live'");
  const out = {}, inQ = {}; // inQ: a paired coin's cap in its pair token, converted below
  const usd = await sol.solUsd().catch(() => null);
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const infos = await sol.conn.getMultipleAccountsInfo(chunk.map((r) => bondingCurveAddress(new PublicKey(r.mint))));
    for (let k = 0; k < chunk.length; k++) {
      const info = infos[k], row = chunk[k];
      if (!info) continue;
      const c = decodeBondingCurve(info.data);
      if (c.complete) { out[row.mint] = { graduated: true, progress: 1 }; continue; }
      // the quote in its own units: SOL has 9 decimals, a pair token its own (pump tokens 6, USDC 6, BONK 5, …)
      const qDec = row.pair_mint ? await pairDecimals(row.pair_mint).catch(() => null) : 9;
      if (qDec == null) continue;
      const vt = Number(c.virtual_token_reserves.toString()) / 1e6, vq = Number(c.virtual_quote_reserves.toString()) / 10 ** qDec;
      const capQuote = vt > 0 ? (vq / vt) * SUPPLY : null;
      // how far along its curve: the share of the curve's tokens already sold (pump.fun's own progress bar)
      const progress = Math.max(0, Math.min(1, 1 - Number(c.real_token_reserves.toString()) / Number(CURVE_TOKENS_FOR_SALE)));
      out[row.mint] = { capSol: row.pair_mint ? null : capQuote, capUsd: !row.pair_mint && capQuote && usd ? capQuote * usd : null, graduated: false, progress };
      if (row.pair_mint) inQ[row.mint] = { pair: row.pair_mint, capQ: capQuote };
    }
  }
  // graduated coins: their pool (rare, one read each); a paired coin's pool trades against its pair
  const pairOf = Object.fromEntries(rows.map((r) => [r.mint, r.pair_mint]));
  for (const [mint, v] of Object.entries(out)) {
    if (!v.graduated) continue;
    const s = await coinState(sol.conn, mint, { quoteMint: pairOf[mint] || null }).catch(() => null);
    if (pairOf[mint]) { if (s?.capQ) inQ[mint] = { pair: pairOf[mint], capQ: s.capQ }; }
    else if (s?.capSol) Object.assign(v, { capSol: s.capSol, capUsd: usd ? s.capSol * usd : null });
  }
  // paired coins: cap in the pair × the pair's SOL price: a token of this site (e.g. $EDGE) is priced above, any other
  // pair from its dollar price (DexScreener, shared a minute) over SOL's
  for (const [mint, { pair, capQ }] of Object.entries(inQ)) {
    const pairPriceSol = out[pair]?.capSol ? out[pair].capSol / SUPPLY : await outsidePriceSol(pair, usd);
    if (capQ == null || pairPriceSol == null) continue;
    const capSol = capQ * pairPriceSol;
    Object.assign(out[mint], { capSol, capUsd: usd ? capSol * usd : null, capPair: capQ });
  }
  // LOCAL design previews only (scripts/preview.mjs): numbers for demo tokens that do not exist on chain. Never set in prod.
  if (PREVIEW_CAPS) for (const [m, v] of Object.entries(PREVIEW_CAPS)) out[m] = { ...out[m], ...v, ...(v.capSol && usd ? { capUsd: v.capSol * usd } : {}) };
  return out;
}, 30_000);
export const capsNow = () => capsShared();
/** A pair token's decimals, read once (a mint's decimals never change). */
const pairDecimals = sol.sharedMap(async (mint) => {
  const info = await sol.conn.getAccountInfo(new PublicKey(mint));
  if (!info || info.data.length < 82) throw new Error('pair mint unreadable');
  return info.data[44];
}, 365 * 86_400_000, 1000);
async function outsidePriceSol(pair, solUsd) {
  if (!(solUsd > 0)) return null;
  const p = await sol.quoteUsdOf(pair).catch(() => null);
  return p > 0 ? p / solUsd : null;
}
const PREVIEW_CAPS = process.env.PREVIEW_CAPS ? JSON.parse((await import('node:fs')).readFileSync(process.env.PREVIEW_CAPS, 'utf8')) : null;

const paintView = (r) => ({
  seq: r.paint_seq,
  status: r.paint_status,
  place: r.paint_status === 'queued' || r.paint_status === 'sent' ? placeInLine(r.paint_seq) : null,
  tx: r.paint_tx && r.paint_status === 'painted' ? r.paint_tx : null,
  txUrl: r.paint_tx && r.paint_status === 'painted' ? edgeTxUrl(r.paint_tx) : null,
  slot: r.paint_slot,
  blockUrl: r.paint_slot ? edgeBlockUrl(r.paint_slot, r.paint_tx) : null,
  // painted on an earlier Edgenet cluster (since reset): its block lives on in this site's archive only
  archived: Boolean(r.paint_tx && r.paint_status === 'painted' && archive.linkFor(r.paint_tx).archived),
  alone: r.paint_alone == null ? null : Boolean(r.paint_alone),
  bytes: r.paint_bytes,
  paintedAt: r.painted_at,
});
// where the creator fee goes: the holder-rewards account, a split's sharing config (pump.fun's own), or the launcher
const rewardsAccount = (r) => (r.holder_rewards ? holderRewardsAddress(new PublicKey(r.mint)).toBase58() : r.split_json ? sharingConfigAddress(r.mint).toBase58() : r.launcher);
// the Edgenet key that signed the launch, or null
const pqSigned = (mint) => { try { return one("SELECT address FROM pq_posts WHERE mint = ? AND kind = 'pqlaunch' AND status IN ('sent', 'done') AND hidden = 0 ORDER BY id LIMIT 1", mint)?.address ?? null; } catch { return null; } };
const coinView = (r, caps, { grid = false } = {}) => ({
  mint: r.mint, name: r.name, symbol: r.symbol, description: r.description, image: r.image, launcher: r.launcher,
  socials: JSON.parse(r.socials_json || '{}'), holderRewards: Boolean(r.holder_rewards), splitRewards: Boolean(r.split_json), liveAt: r.live_at,
  pumpUrl: `https://pump.fun/coin/${r.mint}`,
  official: getKv('official', null)?.mint === r.mint,
  // the launcher's Quantum ID key signed this launch on Edgenet (api/social.mjs kind 'pqlaunch')
  pqSigned: pqSigned(r.mint),
  devBuySol: Number(BigInt(r.dev_buy_lamports || '0')) / 1e9,
  // the token it trades against: SOL, or (pair) another token: this site's (e.g. $EDGE) or any pump.fun pair
  pair: r.pair_mint ? { mint: r.pair_mint, symbol: one('SELECT symbol FROM launches WHERE mint = ?', r.pair_mint)?.symbol ?? r.pair_symbol ?? null } : null,
  // the proof: every link a visitor needs to check the coin and its painting for themselves
  proof: {
    mintUrl: `https://solscan.io/token/${r.mint}`,
    launcherUrl: `https://solscan.io/account/${r.launcher}`,
    launchTx: r.sig || null,
    launchTxUrl: r.sig ? `https://solscan.io/tx/${r.sig}` : null,
    rewardsAccount: rewardsAccount(r),
    rewardsUrl: `https://solscan.io/account/${rewardsAccount(r)}`,
    metadataUrl: /^https:\/\//.test(r.metadata_uri || '') ? r.metadata_uri : null,
  },
  cap: caps?.[r.mint] ?? null,
  paint: { ...paintView(r), ...(grid ? { grid: r.paint_grid ? r.paint_grid.split('\n') : null } : {}) },
});

export async function list({ sort = 'new', launcher = null } = {}) {
  const rows = launcher
    ? all("SELECT * FROM launches WHERE status = 'live' AND launcher = ? ORDER BY live_at DESC LIMIT 500", launcher)
    : all("SELECT * FROM launches WHERE status = 'live' ORDER BY live_at DESC LIMIT 500");
  const caps = await capsShared().catch(() => ({}));
  let coins = rows.map((r) => ({ ...coinView(r, caps), grid: r.paint_grid ? r.paint_grid.split('\n') : null }));
  if (sort === 'cap') coins.sort((a, b) => (b.cap?.capSol ?? 0) - (a.cap?.capSol ?? 0));
  else if (sort === 'painted') coins = coins.filter((c) => c.paint.status === 'painted').sort((a, b) => b.paint.seq - a.paint.seq);
  else if (sort === 'line') coins = coins.filter((c) => c.paint.status === 'queued' || c.paint.status === 'sent').sort((a, b) => a.paint.seq - b.paint.seq);
  return coins;
}

/**
 * The explore page: two boards, coins still on their pump.fun curve and coins that graduated (curve complete).
 * Search runs here (name, ticker, or a full or partial mint), then sort, then a page. A coin whose curve could not be read
 * yet is shown on the curve, never as graduated.
 */
const EXPLORE_SORTS = { curve: ['new', 'cap', 'progress'], graduated: ['cap', 'new'] };
export async function explore({ board = 'curve', sort, q = '', limit = 24, offset = 0 } = {}) {
  if (!EXPLORE_SORTS[board]) throw new ApiError('Unknown board', 400);
  if (!EXPLORE_SORTS[board].includes(sort)) sort = EXPLORE_SORTS[board][0];
  limit = Math.max(1, Math.min(96, Number(limit) || 24));
  offset = Math.max(0, Number(offset) || 0);
  const rows = all("SELECT * FROM launches WHERE status = 'live' ORDER BY live_at DESC LIMIT 5000");
  const caps = await capsShared().catch(() => ({}));
  const ql = String(q || '').trim().toLowerCase().slice(0, 64);
  let coins = rows
    .filter((r) => Boolean(caps[r.mint]?.graduated) === (board === 'graduated'))
    .filter((r) => !ql || r.name.toLowerCase().includes(ql) || r.symbol.toLowerCase().includes(ql) || r.mint.toLowerCase().includes(ql))
    .map((r) => ({ ...coinView(r, caps), grid: r.paint_grid ? r.paint_grid.split('\n') : null }));
  if (sort === 'cap') coins.sort((a, b) => (b.cap?.capSol ?? -1) - (a.cap?.capSol ?? -1) || b.liveAt - a.liveAt);
  else if (sort === 'progress') coins.sort((a, b) => (b.cap?.progress ?? -1) - (a.cap?.progress ?? -1) || b.liveAt - a.liveAt);
  return { board, sort, total: coins.length, coins: coins.slice(offset, offset + limit) };
}

export async function get(mint) {
  if (!sol.isKey(mint)) throw new ApiError('That is not a token address', 400);
  const r = one('SELECT * FROM launches WHERE mint = ?', mint);
  if (!r) throw new ApiError('No such token here', 404);
  if (r.status !== 'live') return { mint, status: r.status, name: r.name, symbol: r.symbol, image: r.image, error: r.status === 'failed' ? r.error : null };
  const caps = await capsShared().catch(() => ({}));
  // a split's recipients and lock status (and what waits to be paid out, read from the chain)
  const split = r.split_json ? await splits.view(r).catch(() => null) : null;
  return { status: 'live', ...coinView(r, caps, { grid: true }), split };
}

/** The Edgenet gallery: every painted block by height, with what this site has written to Edgenet in total. */
export async function gallery() {
  const { totals, animation } = await import('./records.mjs');
  const rows = all("SELECT * FROM launches WHERE status = 'live' AND paint_status = 'painted' ORDER BY painted_at DESC, paint_seq DESC LIMIT 1000");
  const t = totals(), soc = (await import('./social.mjs')).totals();
  // a community record carries two signatures: the member's key and the painter's (which pays the fee)
  Object.assign(t, { ids: soc.ids, community: soc.posts, transactions: t.transactions + soc.posts, signatureBytes: t.signatureBytes + soc.posts * 2 * 2420 });
  return {
    totals: t,
    blocks: rows.map((r) => {
      const a = animation(r.mint);
      return { mint: r.mint, symbol: r.symbol, name: r.name, seq: r.paint_seq, slot: r.paint_slot, bytes: r.paint_bytes, paintedAt: r.painted_at,
        blockUrl: edgeBlockUrl(r.paint_slot, r.paint_tx), archived: archive.linkFor(r.paint_tx).archived, grid: r.paint_grid ? r.paint_grid.split('\n') : null,
        frames: a ? [r.paint_grid.split('\n'), ...a.frames.filter((f) => f.tx).map((f) => f.grid)] : null, delayMs: a?.delayMs ?? null };
    }),
  };
}
