// HTTP API + the static site, one process; the painter runs inside it.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { num, PROD, ROOT } from './env.mjs';
import { ApiError } from './errors.mjs';
import * as sol from './sol.mjs';
import * as launch from './launch.mjs';
import * as coins from './coins.mjs';
import * as pairs from './pairs.mjs';
import * as rewards from './rewards.mjs';
import * as records from './records.mjs';
import * as edgelog from './edgelog.mjs';
import * as social from './social.mjs';
import * as images from './images.mjs';
import * as painter from './painter.mjs';
import * as official from './official.mjs';
import * as vanity from './vanity.mjs';
import * as edge from '../lib/edge.js';
import { imageToGrid, animationFrames, COLS, ROWS } from '../lib/paint.js';

const PORT = num('PORT', 5610);
const DIST = path.join(ROOT, 'web', 'dist');
const MAX_BODY = 8 * 1024 * 1024;

const buckets = new Map();
function limit(ip, key, perWindow, windowMs) {
  const k = `${key}:${ip}`, b = buckets.get(k), t = Date.now();
  if (!b || t - b.start > windowMs) { buckets.set(k, { start: t, n: 1 }); return; }
  if (++b.n > perWindow) throw new ApiError('Too many requests, slow down a little', 429);
}
setInterval(() => { const t = Date.now(); for (const [k, b] of buckets) if (t - b.start > 3_600_000) buckets.delete(k); }, 600_000).unref();

function send(res, status, body, headers = {}) {
  const json = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'content-type': json ? 'application/json; charset=utf-8' : headers['content-type'] || 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(json ? JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? String(v) : v)) : body);
}
async function readBody(req, max = MAX_BODY) {
  const parts = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new ApiError(`Request body is over ${Math.round(max / 1024 / 1024)} MB`, 413);
    parts.push(c);
  }
  const raw = Buffer.concat(parts);
  if (!raw.length) return {};
  let v;
  try { v = JSON.parse(raw.toString('utf8')); } catch { throw new ApiError('Body must be JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError('Body must be a JSON object');
  return v;
}

const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn });

route('GET', '/api/config', async ({ query }) => ({
  launchReady: launch.configured(),
  launchOpen: launch.launchOpen() || launch.launchAllowed(query.get('wallet')),
  holderRewards: launch.holderRewardsFor(query.get('wallet') || ''),
  devBuy: { maxSol: launch.MAX_DEV_BUY_SOL, ready: Boolean(await launch.lookupTable()) },
  deployCostSol: Number(launch.DEPLOY_COST_LAMPORTS) / 1e9,
  limits: { name: launch.NAME_MAX, symbol: launch.SYMBOL_MAX, description: launch.DESCRIPTION_MAX },
  grid: { cols: COLS, rows: ROWS },
  edge: { rpc: edge.RPC, painter: painter.painter().addressB58, painterUrl: `${coins.EXPLORER}/address/${painter.painter().addressB58}?cluster=edgenet` },
  stats: painter.stats(),
  vanity: { suffix: vanity.SUFFIX, ready: vanity.freshCount() > 0 },
  official: (await import('./db.mjs')).getKv('official', null),
  // pairs besides SOL: $EDGE from the moment it is live
  pairs: { edge: await pairs.view() },
}));
route('GET', '/api/health', async () => ({ ok: true, rpc: sol.rpcUsage(), stats: painter.stats(), vanityFresh: vanity.freshCount() }));
route('GET', '/api/edge', async () => {
  const [slot, height] = await Promise.all([edge.rpc('getSlot', [{ commitment: 'confirmed' }]), edge.rpc('getBlockHeight', [{ commitment: 'confirmed' }])]);
  return { slot, height };
});
route('GET', '/api/coins', async ({ query }) => coins.list({ sort: query.get('sort') || 'new', launcher: query.get('launcher') || null }));
route('GET', '/api/explore', async ({ query, ip }) => {
  limit(ip, 'explore', 600, 600_000);
  return coins.explore({ board: query.get('board') || 'curve', sort: query.get('sort') || '', q: query.get('q') || '', limit: query.get('limit'), offset: query.get('offset') });
});
route('GET', '/api/coins/:mint', async ({ params }) => coins.get(String(params.mint)));
route('GET', '/api/coins/:mint/records', async ({ params }) => records.forToken(String(params.mint)));
route('GET', '/api/holders/:id', async ({ params }) => {
  const h = records.holdersList(String(params.id));
  if (!h) throw new ApiError('No such holder backup', 404);
  return h;
});
// the transparency log: checkpoints + anchors, its leaves, and proofs anyone can check in their browser (lib/log.js)
route('GET', '/api/log', async ({ ip }) => { limit(ip, 'log', 300, 600_000); return { ...edgelog.summary(), painter: painter.painter().addressB58 }; });
route('GET', '/api/log/leaves', async ({ query, ip }) => { limit(ip, 'logleaves', 300, 600_000); return { leaves: edgelog.leavesPage(Number(query.get('from') || 0), Number(query.get('limit') || 1000)) }; });
route('GET', '/api/log/proof', async ({ query, ip }) => { limit(ip, 'logproof', 600, 600_000); const n = query.get('size'); return edgelog.proof(String(query.get('tx') || ''), n ? Number(n) : null); });
route('GET', '/api/log/consistency', async ({ query, ip }) => {
  limit(ip, 'logcons', 600, 600_000);
  try { return edgelog.consistency(Number(query.get('from')), Number(query.get('to'))); } catch (e) { throw new ApiError(e.message, 400); }
});
// the logo rebuilt from Edgenet alone (Reed-Solomon shards, sha256 checked): independent of IPFS and of this site's copy
route('GET', '/api/coins/:mint/edgenet-logo', async ({ params, res, ip }) => {
  limit(ip, 'edgelogo', 120, 600_000);
  const out = await records.rebuildLogo(String(params.mint));
  if (!out) throw new ApiError('This logo is not fully on Edgenet yet', 404);
  send(res, 200, out.bytes, { 'content-type': out.mime, 'cache-control': 'public, max-age=86400' });
});
route('GET', '/api/gallery', async () => coins.gallery());
route('GET', '/api/coins/:mint/community', async ({ params }) => social.forToken(String(params.mint)));
route('GET', '/api/pq/id', async ({ query }) => social.idOf(String(query.get('wallet') || '')));
route('POST', '/api/pq/prepare', async ({ body, ip }) => { limit(ip, 'pqprep', 60, 600_000); return social.prepare(body || {}); });
route('POST', '/api/pq/submit', async ({ body, ip }) => { limit(ip, 'pqsub', 60, 600_000); return social.submit(body || {}); });
route('GET', '/api/launch/devbuy', async ({ query, ip }) => {
  limit(ip, 'devbuy', 240, 600_000);
  const sol_ = Number(query.get('sol') || 0);
  if (!(sol_ > 0 && sol_ <= launch.MAX_DEV_BUY_SOL)) return { tokens: '0', pct: 0 };
  let quote = null;
  if (query.get('pair') === 'edge') { const p = await pairs.edgePair(); if (!p?.q.ok) return { tokens: '0', pct: 0 }; quote = p.q; }
  const q = await launch.devBuyQuote(BigInt(Math.round(sol_ * 1e9)), quote);
  return { tokens: String(q.tokens), pct: q.pct };
});
// the pair picker: pump.fun's whole pair list + USDC, and any pasted address checked against pump.fun's rules
route('GET', '/api/pairs', async ({ ip }) => { limit(ip, 'pairs', 120, 600_000); return { pairs: await pairs.list() }; });
route('GET', '/api/pairs/:mint', async ({ params, ip }) => {
  limit(ip, 'pairlookup', 60, 600_000);
  try { return await pairs.lookup(String(params.mint)); } catch { return { ok: false, why: 'That token could not be checked just now. Try again in a moment.' }; }
});
route('GET', '/api/launch/ticker', async ({ query, ip }) => { limit(ip, 'tickercheck', 240, 600_000); return launch.tickerStatus(query.get('symbol')); });
// the picture a logo would become, before anything is launched
// the picture a logo would become, and for an animated one the frames Edgenet would record (lib/paint.js animationFrames)
route('POST', '/api/paint/preview', async ({ body, ip }) => {
  limit(ip, 'preview', 60, 600_000);
  const img = launch.readImage(body);
  const [g, anim] = await Promise.all([imageToGrid(img.bytes), animationFrames(img.bytes).catch(() => null)]);
  return { rows: g.rows, frames: anim?.frames || null, delayMs: anim?.delayMs || null };
});
route('POST', '/api/launch/prepare', async ({ body, ip }) => { limit(ip, 'prepare', 10, 3_600_000); return launch.prepare(body); });
route('GET', '/api/rewards', async ({ query, ip }) => { limit(ip, 'rewards', 240, 600_000); return rewards.view(await rewards.state(String(query.get('wallet') || ''))); });
route('POST', '/api/rewards/prepare', async ({ body, ip }) => { limit(ip, 'rewardsprep', 20, 600_000); return rewards.prepare(String(body.wallet || ''), body.key); });
route('POST', '/api/rewards/submit', async ({ body, ip }) => { limit(ip, 'rewardssend', 30, 600_000); return rewards.submit({ wallet: String(body.wallet || ''), transaction: body.transaction }); });
route('POST', '/api/launch/submit', async ({ body, ip }) => { limit(ip, 'submit', 20, 3_600_000); return launch.submit(body); });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.json': 'application/json', '.txt': 'text/plain', '.woff2': 'font/woff2' };
function serveStatic(req, res, pathname) {
  if (!fs.existsSync(DIST)) { send(res, 503, 'The site is not built yet (npm run build).'); return; }
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { send(res, 404, 'Not found'); return; }
  let file = path.join(DIST, path.normalize(decoded).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(DIST)) { send(res, 404, 'Not found'); return; }
  const isAsset = pathname.startsWith('/assets/');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (isAsset) { send(res, 404, 'Not found'); return; }
    file = path.join(DIST, 'index.html');
  }
  const ext = path.extname(file);
  res.writeHead(200, { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-store', 'x-content-type-options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
  try {
    if (url.pathname.startsWith('/api/logos/')) { if (!images.serveLogo(res, url.pathname.slice('/api/logos/'.length))) send(res, 404, 'Not found'); return; }
    for (const r of routes) {
      const m = url.pathname.match(r.re);
      if (!m || r.method !== req.method) continue;
      const body = req.method === 'POST' ? await readBody(req) : {};
      const out = await r.fn({ req, res, params: m.groups || {}, query: url.searchParams, body, ip });
      if (!res.headersSent) send(res, 200, out ?? {});
      return;
    }
    if (url.pathname.startsWith('/api/')) { send(res, 404, { error: 'Not found' }); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, 'Method not allowed'); return; }
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e instanceof ApiError) { send(res, e.status, { error: e.message, stage: e.stage ?? null }); return; }
    console.error(`[api] ${req.method} ${url.pathname}:`, e);
    send(res, 500, { error: 'Something went wrong on our side. Try again in a moment.' });
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`[edgepaint] http://127.0.0.1:${PORT} (${PROD ? 'production' : 'dev'}) solana=${new URL(sol.RPC_URL).host} edge=${new URL(edge.RPC).host} launch=${launch.configured() ? 'ready' : 'NOT CONFIGURED'}`));

setInterval(() => launch.reconcile().catch((e) => console.error('[reconcile]', e.message)), 30_000).unref();
vanity.startGrinder();
official.start();
pairs.start();
painter.start();
records.start();
edgelog.start();
social.start();
