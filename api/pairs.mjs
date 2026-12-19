/**
 * Pairing with $EDGE. The pair is this site's own
 * official token: the option exists from the second it is live, and is offered while pump.fun accepts it as a pair (always,
 * except the few minutes between its curve completing and its PumpSwap pool opening).
 *
 * Dev buys against it need the pair lookup table (the multi-hop route does not fit 1,232 B without it). That table can only
 * be made once $EDGE exists: this module makes it by itself (scripts/make-lut.mjs ensurePairLut, paid by the lookup-table
 * authority), checking once a minute until it is recorded, then stops.
 */
import { env } from './env.mjs';
import { getKv, setKv, one, now } from './db.mjs';
import * as sol from './sol.mjs';
import { ApiError } from './errors.mjs';
import { resolveQuote, quoteReserves, readQuoteControl } from '../lib/pair.mjs';
import { loadLookupTable, USDC } from '../lib/pump.mjs';

let cache = { at: 0, mint: null, v: null }, inflight = null;
/**
 * { mint, symbol, q } for $EDGE, q = resolveQuote (q.ok false + reason while pump.fun refuses it), or null before $EDGE is
 * live. Cached 15 s; concurrent callers share one read; an RPC error keeps the last answer (the option must not vanish).
 */
export async function edgePair({ fresh = false } = {}) {
  const off = getKv('official', null);
  if (!off?.mint) return null;
  if (!fresh && cache.mint === off.mint && now() - cache.at < 15_000) return cache.v;
  if (!inflight) {
    inflight = resolveQuote(sol.conn, off.mint)
      .then((q) => { const v = { mint: off.mint, symbol: off.symbol || 'EDGE', q }; cache = { at: now(), mint: off.mint, v }; return v; })
      .finally(() => { inflight = null; });
  }
  try { return await inflight; } catch (e) { if (cache.mint === off.mint && cache.v) return cache.v; throw e; }
}

/** Why a launch against the pair cannot be prepared right now, in words for the form. */
export const pairRefusal = (p) => (p.q.code === 'pair-wait' ? `$${p.symbol} ${p.q.reason}` : `Pairing with $${p.symbol} is not available right now. Pair with SOL, or try again later.`);

const tables = new Map();
/** The pair's lookup table (loaded, cached 10 minutes), or null until it is recorded. "none yet" is never cached. */
export async function pairLut(mint) {
  const address = getKv(`pairLut:${mint}`, null);
  if (!address) return null;
  const c = tables.get(address);
  if (c && now() - c.at < 600_000) return c.t;
  const t = await loadLookupTable(sol.conn, address).catch(() => null);
  if (t) tables.set(address, { at: now(), t });
  return t;
}

let res = { at: 0, key: '', v: null, p: null };
/** quoteReserves(q), shared: one chain read per 2 s for everyone quoting a dev buy against the pair. */
export async function reserves(q) {
  const key = `${q.mint}:${q.kind}`;
  if (res.key === key && res.v && now() - res.at < 2000) return res.v;
  if (res.key === key && res.p) return res.p;
  const p = quoteReserves(sol.conn, q).then((v) => { if (res.p === p) res = { at: now(), key, v, p: null }; return v; }, (e) => { if (res.p === p) res.p = null; throw e; });
  res = { ...res, key, p, v: res.key === key ? res.v : null };
  return p;
}

/** What /api/config tells the form. */
export async function view() {
  const p = await edgePair().catch(() => null);
  if (!p) return null;
  return { key: 'edge', mint: p.mint, symbol: p.symbol, ready: p.q.ok, note: p.q.ok ? null : pairRefusal(p), devBuy: Boolean(getKv(`pairLut:${p.mint}`, null)) };
}

let timer = null, busy = false, lastLog = 0, tick = async () => {};
/** Called the second $EDGE goes official (official.mjs): make the pair table now, not at the next poll. */
export const kick = () => { tick().catch(() => {}); };
export function start() {
  if (env('PAIR_LUT_AUTO', '1') !== '1') return;
  tick = async () => {
    const off = getKv('official', null);
    if (!off?.mint || getKv(`pairLut:${off.mint}`, null) || busy) return;
    busy = true;
    try {
      const { ensurePairLut } = await import('../scripts/make-lut.mjs');
      const quiet = now() - lastLog < 3_600_000; // an unfunded authority is said once an hour, not every minute
      const lines = [];
      const a = await ensurePairLut(off.mint, { log: (l) => lines.push(l) });
      if (a || !quiet) { lines.forEach((l) => console.log(`[pairs] ${l}`)); lastLog = now(); }
      if (a) console.log(`[pairs] dev buys against $${off.symbol} are on (pair lookup table ${a})`);
    } catch (e) { console.error('[pairs]', e.message); } finally { busy = false; }
  };
  // until $EDGE is official a tick is one kv read; after the table exists, one more: cheap at 3 s
  timer = setInterval(tick, Number(env('PAIR_LUT_POLL_MS', '3000')));
  setTimeout(tick, 2000);
}
export const stop = () => { clearInterval(timer); timer = null; };

/* ───────────── every pair pump.fun accepts ─────────────
 * The picker lists pump.fun's own custom-pair list (its
 * quote-control account, read from chain) + USDC, with no liquidity floor, and any pump.fun token paired with SOL or USDC
 * can be pasted by address (on its curve or on its PumpSwap pool). Dev buys stay on SOL and $EDGE: the SOL → pair → token
 * route only fits a transaction with a pair lookup table, which exists for $EDGE.
 * Names, tickers and logos come from Jupiter's token API, then DexScreener for what Jupiter misses (display only; the server
 * is shared, so Jupiter may 429 it). The list is kept in kv `pairList` and refreshed every 6 hours; a failed refresh keeps
 * the last list. */
const USDC_B58 = USDC.toBase58(), WSOL_B58 = 'So11111111111111111111111111111111111111112';
const USDC_ENTRY = { mint: USDC_B58, symbol: 'USDC', name: 'USD Coin', icon: 'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/logo.png', liquidity: null, kind: 'usdc' };
const JUP = env('JUPITER_API', 'https://lite-api.jup.ag');
const cleanText = (x, n) => String(x ?? '').normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '').trim().slice(0, n);
const cleanIcon = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(u) ? u.slice(0, 300) : null);

/** { mint → { symbol, name, icon, liquidity } } from Jupiter (100 a call), then DexScreener (30 a call) for the rest. */
async function tokenMeta(mints) {
  const meta = new Map();
  for (let i = 0; i < mints.length; i += 100) {
    try {
      const r = await fetch(`${JUP}/tokens/v2/search?query=${mints.slice(i, i + 100).join(',')}`, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`Jupiter ${r.status}`);
      for (const t of await r.json()) if (t?.id && t.symbol) meta.set(t.id, { symbol: cleanText(t.symbol, 16), name: cleanText(t.name, 48), icon: cleanIcon(t.icon), liquidity: Number(t.liquidity) > 0 ? Math.round(Number(t.liquidity)) : 0 });
    } catch (e) { console.error('[pairs] token names from Jupiter:', e.message); break; }
  }
  const rest = mints.filter((m) => !meta.has(m));
  for (let i = 0; i < rest.length; i += 30) {
    try {
      const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${rest.slice(i, i + 30).join(',')}`, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`DexScreener ${r.status}`);
      for (const p of await r.json()) {
        const b = p?.baseToken;
        if (!b?.address || !rest.includes(b.address)) continue;
        const liq = Math.round(Number(p.liquidity?.usd) || 0), had = meta.get(b.address);
        if (had && had.liquidity >= liq) continue; // the deepest pool names it
        meta.set(b.address, { symbol: cleanText(b.symbol, 16), name: cleanText(b.name, 48), icon: cleanIcon(p.info?.imageUrl), liquidity: liq });
      }
    } catch (e) { console.error('[pairs] token names from DexScreener:', e.message); }
  }
  return meta;
}

const LIST_TTL = 6 * 3_600_000;
let listBusy = null;
async function refreshList() {
  const mints = (await readQuoteControl(sol.conn)).filter((m) => m !== USDC_B58 && m !== WSOL_B58);
  if (!mints.length) throw new Error("pump.fun's pair list is unreadable");
  const meta = await tokenMeta(mints);
  const old = new Map((getKv('pairList', null)?.list || []).map((p) => [p.mint, p]));
  const list = mints.map((m) => ({ mint: m, ...(meta.get(m) || old.get(m) || { symbol: null, name: null, icon: null, liquidity: 0 }), kind: 'listed' }))
    .filter((p) => p.symbol) // a token nobody can name is still pairable by pasting its address
    .sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0));
  setKv('pairList', { at: now(), list });
  return list;
}
/** The picker's list: USDC, then pump.fun's list by liquidity. Served from kv; refreshed in the background when stale. */
export async function list() {
  const k = getKv('pairList', null);
  const stale = !k || now() - k.at > LIST_TTL;
  if (stale && !listBusy) listBusy = refreshList().catch((e) => { console.error('[pairs] list:', e.message); return null; }).finally(() => { listBusy = null; });
  const l = k?.list || (await listBusy) || [];
  const edge = getKv('official', null)?.mint;
  return [USDC_ENTRY, ...l.filter((p) => p.mint !== edge)];
}

/** One token's name and logo for the picker: the list, a token of this site, else Jupiter / DexScreener. */
async function describe(mint) {
  const inList = (await list()).find((p) => p.mint === mint);
  if (inList) return inList;
  const own = one("SELECT symbol, name, image FROM launches WHERE mint = ? AND status = 'live'", mint);
  if (own) return { mint, symbol: own.symbol, name: own.name, icon: own.image || null, liquidity: null };
  const m = (await tokenMeta([mint]).catch(() => new Map())).get(mint);
  return { mint, symbol: m?.symbol || null, name: m?.name || null, icon: m?.icon || null, liquidity: m?.liquidity ?? null };
}

// resolveQuote's reasons are either whole sentences or start lower case after the token's name
const sentence = (who, reason) => (/^[A-Z]/.test(reason || '') ? reason : `${who} ${reason || 'cannot be paired with right now.'}`);
const resolved = sol.sharedMap((mint) => resolveQuote(sol.conn, mint), 20_000, 500);
/** A pasted address: { ok, pair } or { ok: false, why }. Pump tokens qualify when paired with SOL or USDC. */
export async function lookup(mint) {
  if (!sol.isAddress(mint)) return { ok: false, why: 'That is not a token address.' };
  const edge = getKv('official', null);
  if (edge?.mint === mint) return { ok: true, pair: { mint, symbol: edge.symbol || 'EDGE', kind: 'edge' } };
  if (mint === WSOL_B58) return { ok: false, why: 'That is wrapped SOL: pick SOL.' };
  const q = await resolved(mint);
  if (!q.ok) return { ok: false, why: sentence('This token', q.reason) };
  const d = await describe(mint);
  return { ok: true, pair: { ...d, symbol: d.symbol || `${mint.slice(0, 4)}…`, kind: q.kind === 'listed' ? (mint === USDC_B58 ? 'usdc' : 'listed') : 'pump' } };
}

/** The pair a launch is prepared against, checked fresh: a resolveQuote result plus its ticker. Throws when unusable. */
export async function quoteOf(mint) {
  if (!sol.isAddress(mint)) throw new ApiError('That pair is not a token address.');
  if (mint === WSOL_B58) throw new ApiError('That is wrapped SOL: pick SOL.');
  resolved.forget(mint);
  const q = await resolved(mint);
  if (!q.ok) throw new ApiError(sentence('That pair', q.reason), q.code === 'pair-wait' ? 503 : 400);
  const d = await describe(mint).catch(() => null);
  return { ...q, symbol: d?.symbol || null };
}
