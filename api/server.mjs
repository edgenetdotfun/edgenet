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
import { all, getKv } from './db.mjs';
import * as painter from './painter.mjs';
import * as official from './official.mjs';
import * as vanity from './vanity.mjs';
import { ipKey } from './ip.mjs';
import * as stats from './stats.mjs';
import * as splits from './splits.mjs';
import * as twins from './twins.mjs';
import * as exposure from './exposure.mjs';
import * as og from './og.mjs';
import * as archive from './archive.mjs';
import * as edge from '../lib/edge.js';
import { imageToGrid, animationFrames, COLS, ROWS } from '../lib/paint.js';

const PORT = num('PORT', 5610);
const DIST = path.join(ROOT, 'web', 'dist');
// A request body is read only after its route's rate limit passed, and only up to the route's size: 8 MB where a
// logo is uploaded, 64 KB everywhere else.
const IMAGE_BODY = 8 * 1024 * 1024;
const SMALL_BODY = 64 * 1024;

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
async function readBody(req, max = SMALL_BODY) {
  const parts = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new ApiError(`Request body is over ${max >= 1024 * 1024 ? `${Math.round(max / 1024 / 1024)} MB` : `${Math.round(max / 1024)} KB`}`, 413);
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
/** opts.limit = [bucket, requests, window ms], checked BEFORE the body is read; opts.maxBody in bytes. */
const route = (method, pattern, fn, opts = {}) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn, ...opts });

// Launching is not capped: a launch that is sent frees its `edge` address at once. What is capped is HOLDING addresses
// without launching: one IP may have at most a few wallets with an unsent reservation (15 minutes each) at a time,
// so fresh wallet after fresh wallet cannot empty the pool. A wallet is counted for a minute after it asks even before
// its reservation exists, so parallel requests cannot slip past.
const holders = new Map(); // ip → Map(wallet → last prepare ms)
// launching is never limited by default: each of these is off unless set on the server (a positive number turns it on)
const LAUNCH_WALLETS_PER_IP = num('LAUNCH_WALLETS_PER_IP', 0), LAUNCH_PREPARES_PER_10MIN = num('LAUNCH_PREPARES_PER_10MIN', 0), LAUNCH_SUBMITS_PER_10MIN = num('LAUNCH_SUBMITS_PER_10MIN', 0);
function limitHolds(ip, wallet, max = LAUNCH_WALLETS_PER_IP) {
  if (!(max > 0)) return;
  const t = Date.now(), m = holders.get(ip) || new Map();
  for (const [w, at] of m) if (t - at > 16 * 60_000 || (t - at > 60_000 && !vanity.holds(w))) m.delete(w);
  if (!m.has(wallet) && m.size >= max) throw new ApiError('Too many unsent launches from here. Send one, or try again in 15 minutes.', 429);
  m.set(wallet, t);
  holders.set(ip, m);
}
setInterval(() => { const t = Date.now(); for (const [k, m] of holders) { for (const [w, at] of m) if (t - at > 16 * 60_000) m.delete(w); if (!m.size) holders.delete(k); } }, 600_000).unref();


route('GET', '/api/config', async ({ query }) => ({
  launchReady: launch.configured(),
  launchOpen: launch.launchOpen() || launch.launchAllowed(query.get('wallet')),
  holderRewards: launch.holderRewardsFor(query.get('wallet') || ''),
  devBuy: { maxSol: launch.MAX_DEV_BUY_SOL, ready: Boolean(await launch.lookupTable()) },
  deployCostSol: Number(launch.DEPLOY_COST_LAMPORTS) / 1e9,
  limits: { name: launch.NAME_MAX, symbol: launch.SYMBOL_MAX, description: launch.DESCRIPTION_MAX },
  grid: { cols: COLS, rows: ROWS },
  edge: { rpc: edge.RPC, online: archive.online(), status: archive.status().status, painter: painter.painter().addressB58, painterUrl: `${coins.EXPLORER}/address/${painter.painter().addressB58}?cluster=edgenet` },
  stats: painter.stats(),
  vanity: { suffix: vanity.SUFFIX, ready: vanity.freshCount() > 0 },
  official: getKv('official', null),
  // pairs besides SOL: $EDGE from the moment it is live
  pairs: { edge: await pairs.view() },
  // creator fee splits: up to 10 recipients; GitHub accounts and charities on SOL-paired tokens
  split: { max: 10 },
}));
route('GET', '/api/health', async () => ({ ok: true, stats: painter.stats() }));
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
route('GET', '/api/stats', async ({ ip }) => { limit(ip, 'stats', 300, 600_000); // Edgenet down: this site's own numbers still, and no wait on an RPC that does not answer
  const network = archive.online() ? await stats.network().catch(() => null) : null;
  return { network, edge: archive.status(), ours: stats.ours(), sizes: stats.SIZES }; });
// Edgenet's own state, and the archive of every signed Edgenet transaction (api/archive.mjs)
route('GET', '/api/edgenet', async () => ({ ...archive.status(), ...archive.counts() }));
route('GET', '/api/archive/tx/:sig', async ({ params, ip }) => {
  limit(ip, 'archivetx', 1200, 600_000);
  const t = archive.tx(params.sig);
  if (!t) throw new ApiError('This site has no copy of that transaction.', 404);
  return t;
});
route('GET', '/api/archive.json', async ({ res, ip }) => {
  limit(ip, 'archivedump', 20, 600_000);
  const body = archive.dump(painter.painter().addressB58);
  res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="edgenet-archive.json"', 'cache-control': 'public, max-age=300' });
  res.end(body);
});
route('GET', '/api/log/archive', async ({ query, ip }) => { limit(ip, 'logarchive', 120, 600_000); return { transactions: edgelog.archivePage(Number(query.get('from') || 0), Number(query.get('limit') || 50)) }; });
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
// quantum twins on Edgenet (api/twins.mjs)
route('GET', '/api/coins/:mint/twin', async ({ params }) => ({ twin: twins.forToken(String(params.mint), painter.painter().addressB58) }));
route('GET', '/api/twins', async ({ query, ip }) => { limit(ip, 'twins', 300, 600_000); const w = String(query.get('wallet') || ''); if (!sol.isKey(w)) throw new ApiError('Not a Solana wallet address', 400); return twins.forWallet(w, painter.painter().addressB58); });
route('GET', '/api/twin/:file', async ({ params }) => {
  const m = twins.metadata(String(params.file).replace(/\.json$/, ''));
  if (!m) throw new ApiError('No such token here', 404);
  return m;
});
// quantum exposure check + claim (api/exposure.mjs; the claim itself is signed through /api/pq/prepare, kind 'claim')
route('GET', '/api/exposure', async ({ query, ip }) => { limit(ip, 'exposure', 30, 600_000); return exposure.check(String(query.get('wallet') || '')); });
route('POST', '/api/claim/snapshot', async ({ body }) => exposure.snapshot(String(body.wallet || '')), { limit: ['claimsnap', 10, 600_000] });
route('GET', '/api/claim/:id', async ({ params }) => {
  const c = exposure.claimView(String(params.id));
  if (!c) throw new ApiError('No such claim', 404);
  return c;
});
route('GET', '/api/coins/:mint/community', async ({ params }) => social.forToken(String(params.mint)));
route('GET', '/api/coins/:mint/deployer', async ({ params }) => social.deployerOf(String(params.mint)));
route('GET', '/api/deployer/:address', async ({ params, ip }) => { limit(ip, 'deployer', 300, 600_000); return social.deployer(String(params.address)); });
route('GET', '/api/pq/id', async ({ query }) => social.idOf(String(query.get('wallet') || '')));
route('POST', '/api/pq/prepare', async ({ body }) => social.prepare(body || {}), { limit: ['pqprep', 60, 600_000] });
route('POST', '/api/pq/submit', async ({ body }) => social.submit(body || {}), { limit: ['pqsub', 60, 600_000] });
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
route('POST', '/api/paint/preview', async ({ body }) => {
  const img = launch.readImage(body);
  const [g, anim] = await Promise.all([imageToGrid(img.bytes), animationFrames(img.bytes).catch(() => null)]);
  return { rows: g.rows, frames: anim?.frames || null, delayMs: anim?.delayMs || null };
}, { limit: ['preview', 60, 600_000], maxBody: IMAGE_BODY });
route('POST', '/api/launch/prepare', async ({ body, ip }) => { limitHolds(ip, String(body.wallet || '')); return launch.prepare(body); }, { limit: LAUNCH_PREPARES_PER_10MIN > 0 ? ['prepare', LAUNCH_PREPARES_PER_10MIN, 600_000] : null, maxBody: IMAGE_BODY });
route('GET', '/api/rewards', async ({ query, ip }) => { limit(ip, 'rewards', 240, 600_000); return rewards.view(await rewards.state(String(query.get('wallet') || ''))); });
route('POST', '/api/rewards/prepare', async ({ body }) => rewards.prepare(String(body.wallet || ''), body.key), { limit: ['rewardsprep', 20, 600_000] });
route('POST', '/api/rewards/submit', async ({ body }) => rewards.submit({ wallet: String(body.wallet || ''), transaction: body.transaction }), { limit: ['rewardssend', 30, 600_000] });
// creator fee splits (api/splits.mjs)
route('GET', '/api/split/charities', async ({ query, ip }) => { limit(ip, 'charities', 600, 600_000); return { charities: splits.searchCharities(query.get('q') || '') }; });
route('GET', '/api/split/github/:login', async ({ params, ip }) => {
  limit(ip, 'github', 120, 600_000);
  const u = await splits.githubUser(String(params.login));
  if (!u) throw new ApiError('There is no GitHub account with that name.', 404);
  return u;
});
route('POST', '/api/split/lock/prepare', async ({ body }) => splits.prepareRelock({ mint: String(body.mint || ''), wallet: String(body.wallet || '') }), { limit: ['splitlock', 60, 600_000] });
route('POST', '/api/split/lock/submit', async ({ body }) => splits.submitRelock({ mint: String(body.mint || ''), wallet: String(body.wallet || ''), transaction: body.transaction }), { limit: ['splitlocksub', 60, 600_000] });
route('POST', '/api/split/payout/prepare', async ({ body }) => splits.preparePayout({ mint: String(body.mint || ''), wallet: String(body.wallet || '') }), { limit: ['payout', 60, 600_000] });
route('POST', '/api/split/payout/submit', async ({ body }) => splits.submitPayout({ mint: String(body.mint || ''), wallet: String(body.wallet || ''), transaction: body.transaction }), { limit: ['payoutsub', 60, 600_000] });
route('POST', '/api/launch/submit', async ({ body }) => launch.submit(body), { limit: LAUNCH_SUBMITS_PER_10MIN > 0 ? ['submit', LAUNCH_SUBMITS_PER_10MIN, 600_000] : null });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.json': 'application/json', '.txt': 'text/plain', '.woff2': 'font/woff2' };
// The page loads only its own scripts; the browser's verification talks to Edgenet and two mainnet RPCs directly.
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https:",
  "connect-src 'self' https://api.github.com https://edgenet.solana.com https://solana-rpc.publicnode.com https://api.mainnet-beta.solana.com",
  "font-src 'self' data:", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');
// link preview fetchers (X, Telegram, Discord, Slack, WhatsApp, Facebook, LinkedIn, Reddit, iMessage, Bluesky, Mastodon)
const PREVIEW_BOT = /Twitterbot|TelegramBot|Discordbot|Slackbot|WhatsApp|facebookexternalhit|LinkedInBot|redditbot|Applebot|Bluesky|Mastodon|Embedly|Iframely/i;
const PAGE_HEADERS = { 'content-security-policy': CSP, 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin' };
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
  // a token page: its own share preview (X, Telegram and Discord read these tags; they do not run the page's script)
  const coin = /^\/coin\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/.exec(pathname), etx = /^\/tx\/([0-9A-Za-z]{32,100})\/?$/.exec(pathname);
  const tags = !file.endsWith('index.html') ? null : coin ? og.pageTags(coin[1]) : etx ? og.txTags(etx[1]) : null;
  if (tags) {
    res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...PAGE_HEADERS });
    res.end(og.withTags(fs.readFileSync(file, 'utf8'), tags));
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-store', 'x-content-type-options': 'nosniff', ...(ext === '.html' ? PAGE_HEADERS : {}) });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = ipKey((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?');
  try {
    const card = /^\/og\/([1-9A-HJ-NP-Za-km-z]{32,44})\.png$/.exec(url.pathname);
    if (card) {
      limit(ip, 'og', 600, 600_000);
      const png = await og.card(card[1]);
      if (!png) { res.writeHead(302, { location: '/og.png', 'cache-control': 'no-store' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
      res.end(png);
      return;
    }
    const txc = /^\/og\/tx\/([0-9A-Za-z]{32,100})\.png$/.exec(url.pathname);
    if (txc) {
      limit(ip, 'og', 600, 600_000);
      const png = await og.txCard(txc[1]);
      if (!png) { res.writeHead(302, { location: '/og.png', 'cache-control': 'no-store' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
      res.end(png);
      return;
    }
    // an Edgenet transaction link (api/coins.mjs edgeTxUrl): the explorer, or for an earlier cluster the archive page.
    // A link preview bot (it does not follow to the explorer's own preview) gets the page's tags and card instead.
    const etx = /^\/tx\/([0-9A-Za-z]{32,100})\/?$/.exec(url.pathname);
    if (etx && req.method === 'GET') {
      const l = archive.linkFor(etx[1]);
      if (!l.archived && !(PREVIEW_BOT.test(req.headers['user-agent'] || '') && archive.tx(etx[1]))) {
        const to = url.searchParams.get('view') === 'block' && l.slot ? coins.explorerBlockUrl(l.slot) : coins.explorerTxUrl(etx[1]);
        res.writeHead(302, { location: to, 'cache-control': 'no-store' }); res.end(); return;
      }
    }
    if (url.pathname.startsWith('/m/')) { if (!images.serveMeta(res, url.pathname.slice(3))) send(res, 404, 'Not found'); return; }
    if (url.pathname.startsWith('/api/logos/')) { if (!images.serveLogo(res, url.pathname.slice('/api/logos/'.length))) send(res, 404, 'Not found'); return; }
    for (const r of routes) {
      const m = url.pathname.match(r.re);
      if (!m || r.method !== req.method) continue;
      if (r.limit) limit(ip, ...r.limit);
      const body = req.method === 'POST' ? await readBody(req, r.maxBody) : {};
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

server.listen(PORT, '127.0.0.1', () => console.log(`[edgenet] http://127.0.0.1:${PORT} (${PROD ? 'production' : 'dev'}) solana=${new URL(sol.RPC_URL).host} edge=${new URL(edge.RPC).host} launch=${launch.configured() ? 'ready' : 'NOT CONFIGURED'}`));

setInterval(() => launch.reconcile().catch((e) => console.error('[reconcile]', e.message)), 30_000).unref();
// logos of launches that never went live (older than a day) are deleted every hour
const sweepLogos = () => {
  try {
    const n = images.gc(all("SELECT image FROM launches WHERE status <> 'failed' AND image IS NOT NULL").map((r) => r.image));
    if (n) console.log(`[images] removed ${n} unused logos`);
  } catch (e) { console.error('[images]', e.message); }
};
setInterval(sweepLogos, 3_600_000).unref();
sweepLogos();
vanity.startGrinder();
official.start();
pairs.start();
archive.start();
painter.start();
records.start();
edgelog.start();
social.start();
twins.start();
