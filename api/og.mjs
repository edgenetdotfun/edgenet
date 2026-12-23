// Share previews: a token link posted on X, Telegram or Discord shows a card with the token's painting as Edgenet holds it
// (the exact grid of its block), its ticker and name, and where it was painted. Crawlers do not run the page's script, so
// /coin/<mint> is served with its own preview tags (pageTags) and the card is drawn here (GET /og/<mint>.png).
import sharp from 'sharp';
import { one } from './db.mjs';
import { PALETTE, COLS, ROWS, TILE_ASPECT } from '../lib/paint.js';

const W = 1200, H = 630;
const COLOR = new Map(PALETTE.map(([e, rgb]) => [e, `rgb(${rgb.join(',')})`]));
const xml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const num = (n) => Number(n).toLocaleString('en-US');
const SANS = "'Nimbus Sans', 'Helvetica Neue', Helvetica, 'DejaVu Sans', Arial, 'Droid Sans Fallback', sans-serif";
const MONO = "'DejaVu Sans Mono', 'Noto Sans Mono', Menlo, monospace";
// the largest font size (up to `max`) at which `text` fits `width`: measured by drawing it once at 100px and trimming
async function fit(text, width, max, { family = SANS, weight = 400 } = {}) {
  const probe = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.max(400, [...text].length * 110)}" height="160"><text x="10" y="120" font-family="${family}" font-weight="${weight}" font-size="100" fill="#fff">${xml(text)}</text></svg>`;
  const { info } = await sharp(Buffer.from(probe)).trim({ threshold: 10 }).toBuffer({ resolveWithObject: true }).catch(() => ({ info: { width: [...text].length * 70 } }));
  return Math.max(16, Math.min(max, Math.floor((width / Math.max(1, info.width)) * 100)));
}

const live = (mint) => one("SELECT mint, name, symbol, paint_status, paint_grid, paint_slot, pair_symbol, pair_mint, holder_rewards, split_json FROM launches WHERE mint = ? AND status = 'live'", mint);

async function svg(r) {
  // the painting: COLS × ROWS tiles of TILE_ASPECT (width : height), as the site and the block draw them
  const th = 19, tw = th * TILE_ASPECT, gap = 2.2;
  const gw = COLS * tw, gh = ROWS * th, gx = 72, gy = (H - gh) / 2;
  const rows = String(r.paint_grid).split('\n');
  let tiles = '';
  for (let y = 0; y < ROWS; y++) {
    const cells = Array.from(rows[y] || '');
    for (let x = 0; x < COLS; x++) {
      const c = COLOR.get(cells[x]) || COLOR.get('⬛');
      tiles += `<rect x="${(gx + x * tw + gap / 2).toFixed(1)}" y="${(gy + y * th + gap / 2).toFixed(1)}" width="${(tw - gap).toFixed(1)}" height="${(th - gap).toFixed(1)}" rx="2" fill="${c}"/>`;
    }
  }
  const tx = gx + gw + 64, tw2 = W - tx - 64;
  const sym = `$${r.symbol}`;
  const symSize = await fit(sym, tw2, 104, { weight: 700 }), nameSize = await fit(r.name, tw2, 40);
  const facts = [
    `Painted in Edgenet block ${num(r.paint_slot)}`,
    'Signed with ML-DSA-44, post quantum',
    r.split_json ? `Creator fee split ${JSON.parse(r.split_json).length} ways` : r.holder_rewards ? 'Creator fee to holders' : null,
    r.pair_mint ? `Trades against $${r.pair_symbol || 'pair'}` : null,
  ].filter(Boolean);
  let y = 250;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="g" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#b06bff"/><stop offset=".55" stop-color="#5aa9e6"/><stop offset="1" stop-color="#14f195"/></linearGradient>
    <pattern id="grid" width="30" height="30" patternUnits="userSpaceOnUse"><path d="M30 0H0V30" fill="none" stroke="#ffffff" stroke-opacity=".045" stroke-width="1"/></pattern>
    <radialGradient id="glow" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#8f5cff" stop-opacity=".28"/><stop offset="1" stop-color="#8f5cff" stop-opacity="0"/></radialGradient>
    <filter id="soft" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="14"/></filter>
  </defs>
  <rect width="${W}" height="${H}" fill="#060709"/>
  <rect width="${W}" height="${H}" fill="url(#grid)"/>
  <ellipse cx="${gx + gw / 2}" cy="${H / 2}" rx="${gw * 0.75}" ry="${gh * 0.7}" fill="url(#glow)"/>
  <rect x="${gx - 14}" y="${gy - 14}" width="${gw + 28}" height="${gh + 28}" rx="16" fill="#0b0d11" stroke="#ffffff" stroke-opacity=".09"/>
  <g filter="url(#soft)" opacity=".35">${tiles}</g>
  <g>${tiles}</g>
  <text x="${tx}" y="128" font-family="${MONO}" font-size="22" letter-spacing="6" fill="url(#g)">EDGENET</text>
  <text x="${tx}" y="${y}" font-family="${SANS}" font-weight="700" font-size="${symSize}" fill="url(#g)">${xml(sym)}</text>
  <text x="${tx}" y="${(y += 22 + nameSize)}" font-family="${SANS}" font-size="${nameSize}" fill="#e9ebef">${xml(r.name)}</text>
  ${facts.map((f, i) => `<text x="${tx}" y="${y + 74 + i * 38}" font-family="${MONO}" font-size="21" fill="#9aa1ad">${xml(f)}</text>`).join('')}
  <text x="${tx}" y="${H - 72}" font-family="${SANS}" font-weight="600" font-size="34" fill="url(#g)">edgenet.fun</text>
</svg>`;
}

// drawn once per painting (the card changes only when a token is painted); kept for the most recent 400 tokens
const cache = new Map();
export async function card(mint) {
  const r = live(mint);
  if (!r || r.paint_status !== 'painted' || !r.paint_grid) return null;
  const key = `${mint}:${r.paint_slot}`;
  if (cache.has(key)) return cache.get(key);
  const png = await sharp(Buffer.from(await svg(r))).png({ compressionLevel: 9, palette: false }).toBuffer();
  if (cache.size >= 400) cache.delete(cache.keys().next().value);
  cache.set(key, png);
  return png;
}

/** The preview tags of a token page, or null (not a live, painted token here: the site's own tags stay). */
export function pageTags(mint) {
  const r = live(mint);
  if (!r) return null;
  const painted = r.paint_status === 'painted' && r.paint_grid;
  const title = `$${r.symbol} ${r.name} on Edgenet`;
  const desc = painted ? `$${r.symbol} launched on pump.fun, its logo painted into Edgenet block ${num(r.paint_slot)} and signed with ML-DSA-44.` : `$${r.symbol} launched on pump.fun, its logo painted into a post-quantum Solana Edgenet block.`;
  return { title, desc, url: `https://edgenet.fun/coin/${r.mint}`, image: painted ? `https://edgenet.fun/og/${r.mint}.png?v=${r.paint_slot}` : 'https://edgenet.fun/og.png' };
}

/** index.html with a token's own preview tags in place of the site's. */
export function withTags(html, t) {
  const set = (re, v) => { html = html.replace(re, (m, a, b) => `${a}${xml(v)}${b}`); };
  set(/(<title>)[^<]*(<\/title>)/, t.title);
  set(/(<meta property="og:title" content=")[^"]*(">)/, t.title);
  set(/(<meta name="twitter:title" content=")[^"]*(">)/, t.title);
  set(/(<meta property="og:description" content=")[^"]*(">)/, t.desc);
  set(/(<meta name="twitter:description" content=")[^"]*(">)/, t.desc);
  set(/(<meta property="og:url" content=")[^"]*(">)/, t.url);
  set(/(<meta property="og:image" content=")[^"]*(">)/, t.image);
  set(/(<meta name="twitter:image" content=")[^"]*(">)/, t.image);
  return html;
}
