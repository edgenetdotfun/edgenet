// The X / link-preview card (1200×630) from the banner (brand/edgenet-banner-source.png, 1200×400).
// The banner sits at native size in the middle; its grid (measured: rows every 32 px from y=16, columns every 30.15 px
// from x=23.2, 3 px lines on rgb(11,12,19)) is drawn on above and below, the banner edges fade into it, the url under.
import sharp from 'sharp';
const W = 1200, H = 630, SRC = 'brand/edgenet-banner-source.png';
const TOP = 112; // a multiple of 32: the banner's row lines land on the drawn ones
const FADE = 36;
const lines = [];
for (let y = 0; y <= H; y += 32) lines.push(`<rect x="0" y="${y - 1.5}" width="${W}" height="3" fill="url(#hl)"/>`);
for (let x = 23.2; x <= W; x += 30.15) lines.push(`<rect x="${(x - 1.5).toFixed(2)}" y="0" width="3" height="${H}" fill="url(#vl)"/>`);
const grid = Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="hl" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="rgb(16,17,28)"/><stop offset="0.5" stop-color="rgb(24,25,36)"/><stop offset="1" stop-color="rgb(16,17,28)"/></linearGradient>
    <linearGradient id="vl" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="rgb(16,17,28)"/><stop offset="0.5" stop-color="rgb(24,25,36)"/><stop offset="1" stop-color="rgb(16,17,28)"/></linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="rgb(11,12,19)"/>${lines.join('')}
</svg>`);
// the banner with its top and bottom FADE px faded out
const mask = Buffer.from(`<svg width="${W}" height="400" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="m" x1="0" x2="0" y1="0" y2="1">
  <stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="${FADE / 400}" stop-color="#fff"/><stop offset="${1 - FADE / 400}" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>
  <rect width="${W}" height="400" fill="url(#m)"/></svg>`);
const banner = await sharp(SRC).ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
const text = Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="t" x1="0" x2="1"><stop offset="0" stop-color="#b78cff"/><stop offset="0.5" stop-color="#7fd6ff"/><stop offset="1" stop-color="#3ff0a8"/></linearGradient>
    <radialGradient id="v" cx="0.5" cy="0.5" r="0.75"><stop offset="0.6" stop-color="#05060a" stop-opacity="0"/><stop offset="1" stop-color="#05060a" stop-opacity="0.55"/></radialGradient>
    <filter id="g" x="-20%" y="-50%" width="140%" height="200%"><feGaussianBlur stdDeviation="10"/></filter>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#v)"/>
  <text x="${W / 2}" y="${H - 46}" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial" font-weight="500" font-size="38" letter-spacing="2" fill="url(#t)" opacity="0.55" filter="url(#g)">edgenet.fun</text>
  <text x="${W / 2}" y="${H - 46}" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial" font-weight="500" font-size="38" letter-spacing="2" fill="url(#t)">edgenet.fun</text>
</svg>`);
await sharp(grid).composite([{ input: banner, left: 0, top: TOP }, { input: text }]).png({ compressionLevel: 9 }).toFile('web/public/og.png');
console.log('web/public/og.png');
