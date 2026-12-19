// A logo → a grid of coloured square emoji, the picture an Edgenet memo carries.
// Colours measured by drawing each emoji in Chrome on macOS (Apple Color Emoji), centre 16×16 average.
// The explorer draws each emoji 14 px wide on a 20 px line, so a tile is 0.7 as wide as it is tall: a square logo
// is sampled at COLS × round(COLS × 0.7) to come out square.
import sharp from 'sharp';

export const PALETTE = [
  ['⬛', [9, 8, 7]],
  ['⬜', [217, 217, 217]],
  ['🟥', [213, 40, 21]],
  ['🟧', [255, 141, 11]],
  ['🟨', [246, 193, 7]],
  ['🟩', [9, 179, 7]],
  ['🟦', [13, 98, 242]],
  ['🟪', [187, 56, 255]],
  ['🟫', [121, 70, 36]],
];
export const TILE_ASPECT = 14 / 20;
export const COLS = Number(process.env.PAINT_COLS || 36);
export const ROWS = Math.round(COLS * TILE_ASPECT);

// sRGB → CIELAB (D65), for a nearest colour that looks nearest
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
export function lab([r, g, b]) {
  const R = lin(r), G = lin(g), B = lin(b);
  const x = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
  const y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  const z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
const PAL_LAB = PALETTE.map(([e, rgb]) => [e, lab(rgb), rgb]);
export function nearest(rgb) {
  const [L, A, B] = lab(rgb);
  // a grey (anti-aliased edges, shadows) is black or white, never the nearest brown
  const chroma = Math.hypot(A, B);
  if (chroma < 10) return L < 50 ? 0 : 1;
  // a clearly coloured pixel keeps a colour, matched by HUE first: plain Lab distance pulls muted teals and
  // lavenders to brown (the palette's only low-chroma colour). Lightness breaks ties (orange vs brown, red vs brown).
  if (chroma >= 22 && L > 12 && L < 92) {
    const h = Math.atan2(B, A);
    let best = 2, bs = Infinity;
    for (let i = 2; i < PAL_LAB.length; i++) {
      const [, [l, a, b]] = PAL_LAB[i];
      let dh = Math.abs(h - Math.atan2(b, a)) * 180 / Math.PI;
      if (dh > 180) dh = 360 - dh;
      const score = dh + Math.abs(L - l) * 0.6;
      if (score < bs) { bs = score; best = i; }
    }
    return best;
  }
  let best = 0, bd = Infinity;
  for (let i = 0; i < PAL_LAB.length; i++) {
    const [, [l, a, b]] = PAL_LAB[i];
    const d = (L - l) ** 2 + (A - a) ** 2 + (B - b) ** 2;
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

/**
 * Image bytes (PNG/JPG/WebP/GIF first frame) → { rows: string[], indices: number[][] }.
 * Transparent areas become black (the explorer's dark page). `dither` spreads the colour error (photos);
 * logos look cleaner without it.
 */
export async function imageToGrid(bytes, { cols = COLS, rows = ROWS, dither = false, background = { r: 9, g: 8, b: 7 }, page = 0 } = {}) {
  const square = await sharp(bytes, { animated: false, page, limitInputPixels: 64e6 })
    .flatten({ background })
    // square first (centre crop), THEN squeeze to cols × rows: the explorer's tiles are taller than wide, so the
    // squeezed grid is drawn square again. Resizing straight to cols × rows would crop the top and bottom off.
    .resize(512, 512, { fit: 'cover', position: 'centre' })
    .png().toBuffer();
  const { data, info } = await sharp(square)
    .resize(cols, rows, { fit: 'fill', kernel: 'lanczos3' })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const px = Float32Array.from(data);
  const indices = [];
  for (let y = 0; y < info.height; y++) {
    const row = [];
    for (let x = 0; x < info.width; x++) {
      const o = (y * info.width + x) * 3;
      const rgb = [px[o], px[o + 1], px[o + 2]].map((v) => Math.max(0, Math.min(255, v)));
      const k = nearest(rgb);
      row.push(k);
      if (dither) {
        const pr = PALETTE[k][1], err = [rgb[0] - pr[0], rgb[1] - pr[1], rgb[2] - pr[2]];
        const spread = (dx, dy, w) => {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || xx >= info.width || yy >= info.height) return;
          const p = (yy * info.width + xx) * 3;
          for (let c = 0; c < 3; c++) px[p + c] += err[c] * w;
        };
        spread(1, 0, 7 / 16); spread(-1, 1, 3 / 16); spread(0, 1, 5 / 16); spread(1, 1, 1 / 16);
      }
    }
    indices.push(row);
  }
  return { indices, rows: indices.map((r) => r.map((k) => PALETTE[k][0]).join('')) };
}

/** The memo text: one header line naming the coin, then the picture. */
export function memoText({ symbol, mint, seq }, grid) {
  const head = `${process.env.BRAND_TAG || 'EDGE'} #${seq} $${symbol} ${mint}`;
  return `${head}\n${grid.rows.join('\n')}`;
}

/**
 * An animated logo (GIF / WebP) → its frames as grids, at most `max`, evenly picked; frames that come out identical to the
 * one before are dropped (a grid this coarse often loses small motion). { frames: rows[][], delayMs } or null if not animated.
 */
export const MAX_FRAMES = Number(process.env.PAINT_MAX_FRAMES || 8);
export async function animationFrames(bytes, { max = MAX_FRAMES } = {}) {
  const meta = await sharp(bytes, { animated: true, limitInputPixels: 64e6 }).metadata().catch(() => null);
  const pages = meta?.pages || 1;
  if (pages < 2) return null;
  const picks = [...new Set(Array.from({ length: Math.min(max, pages) }, (_, i) => Math.floor((i * pages) / Math.min(max, pages))))];
  const frames = [];
  for (const page of picks) {
    const g = await imageToGrid(bytes, { page });
    if (!frames.length || frames.at(-1).join('\n') !== g.rows.join('\n')) frames.push(g.rows);
  }
  if (frames.length < 2) return null;
  // the whole loop plays in the same time as the original
  const total = (meta.delay || []).reduce((a, b) => a + (b || 100), 0) || pages * 100;
  return { frames, delayMs: Math.max(120, Math.min(1500, Math.round(total / frames.length))) };
}

/** A later frame's memo: the same header as the painting, plus its place in the animation. */
export function frameMemoText({ symbol, mint, seq }, rows, i, n) {
  return `${process.env.BRAND_TAG || 'EDGE'} #${seq} $${symbol} ${mint} frame ${i}/${n}\n${rows.join('\n')}`;
}
