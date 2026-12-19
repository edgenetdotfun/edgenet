/**
 * One still logo → a looping GIF, made in the browser, right on the launch page. Pick an effect, get a 320 × 320 GIF that loops seamlessly; it is then launched like
 * any uploaded GIF: pump.fun shows it animated, and Edgenet paints up to 8 of its frames (lib/paint.js animationFrames).
 * Transparent logos stay transparent (one-bit alpha, each frame cleared before the next).
 */
import { GIFEncoder, quantize, applyPalette } from 'gifenc';

const SIZE = 320;
const TAU = Math.PI * 2;
// name → { frames, delay (ms), draw(ctx, src, t ∈ [0,1)) }. Every effect returns to its start at t = 1: the loop has no seam.
export const EFFECTS = {
  pulse: { label: 'Pulse', frames: 16, delay: 60, draw(c, s, t) { const k = 1 + 0.09 * Math.sin(TAU * t); place(c, s, { scale: k }); } },
  spin: { label: 'Spin', frames: 24, delay: 50, draw(c, s, t) { place(c, s, { rotate: TAU * t, scale: 0.86 }); } },
  flip: { label: 'Flip', frames: 24, delay: 50, draw(c, s, t) { const x = Math.cos(TAU * t); place(c, s, { sx: Math.abs(x) < 0.04 ? 0.04 : x }); } },
  bounce: {
    label: 'Bounce', frames: 18, delay: 50,
    draw(c, s, t) {
      const h = Math.abs(Math.sin(Math.PI * t)); // 0 at the floor, 1 at the top
      const squash = h < 0.15 ? 1 - (0.15 - h) * 0.8 : 1;
      place(c, s, { scale: 0.82, dy: -SIZE * 0.06 - h * SIZE * 0.12, sx: 2 - squash, sy: squash, anchorBottom: true });
    },
  },
  shake: { label: 'Shake', frames: 12, delay: 50, draw(c, s, t) { place(c, s, { scale: 0.92, rotate: 0.12 * Math.sin(TAU * t * 2), dx: SIZE * 0.025 * Math.sin(TAU * t) }); } },
  wave: {
    label: 'Wave', frames: 16, delay: 60,
    draw(c, s, t) {
      const strip = 4, amp = SIZE * 0.035;
      for (let y = 0; y < SIZE; y += strip) c.drawImage(s, 0, y, SIZE, strip, amp * Math.sin(TAU * (y / SIZE) * 1.5 + TAU * t), y, SIZE, strip);
    },
  },
  rainbow: {
    label: 'Rainbow', frames: 20, delay: 70,
    draw(c, s, t) { c.drawImage(s, 0, 0); hueRotate(c, 360 * t); },
  },
};

/** Draws the fitted logo with a transform, about the centre (or the bottom edge for a bounce). */
function place(c, s, { scale = 1, rotate = 0, sx = 1, sy = 1, dx = 0, dy = 0, anchorBottom = false }) {
  c.save();
  const ay = anchorBottom ? SIZE : SIZE / 2;
  c.translate(SIZE / 2 + dx, ay + dy);
  c.rotate(rotate);
  c.scale(scale * sx, scale * sy);
  c.drawImage(s, -SIZE / 2, anchorBottom ? -SIZE : -SIZE / 2);
  c.restore();
}

/** Hue rotation by matrix, per pixel (canvas `filter` is missing in some Safari versions). */
function hueRotate(c, deg) {
  const d = c.getImageData(0, 0, SIZE, SIZE), p = d.data;
  const a = (deg * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
  const m = [
    0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928,
    0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.14, 0.072 - cos * 0.072 - sin * 0.283,
    0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072,
  ];
  for (let i = 0; i < p.length; i += 4) {
    const r = p[i], g = p[i + 1], b = p[i + 2];
    p[i] = m[0] * r + m[1] * g + m[2] * b;
    p[i + 1] = m[3] * r + m[4] * g + m[5] * b;
    p[i + 2] = m[6] * r + m[7] * g + m[8] * b;
  }
  c.putImageData(d, 0, 0);
}

const loadImage = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('That image could not be read')); i.src = src; });

/** The logo cropped to a centred square (like pump.fun shows it), on a SIZE canvas. */
async function fitted(dataUrl) {
  const img = await loadImage(dataUrl);
  const cv = document.createElement('canvas'); cv.width = cv.height = SIZE;
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  cv.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, SIZE, SIZE);
  return cv;
}

/** A data URL of the animated GIF. Yields to the page between frames, so the form stays responsive. */
export async function animateImage(dataUrl, effect) {
  const fx = EFFECTS[effect];
  if (!fx) throw new Error('Unknown effect');
  const src = await fitted(dataUrl);
  const cv = document.createElement('canvas'); cv.width = cv.height = SIZE;
  const c = cv.getContext('2d', { willReadFrequently: true });
  c.imageSmoothingQuality = 'high';
  const gif = GIFEncoder();
  for (let f = 0; f < fx.frames; f++) {
    c.clearRect(0, 0, SIZE, SIZE);
    fx.draw(c, src, f / fx.frames);
    const { data } = c.getImageData(0, 0, SIZE, SIZE);
    const palette = quantize(data, 256, { format: 'rgba4444', oneBitAlpha: true });
    const index = applyPalette(data, palette, 'rgba4444');
    const ti = palette.findIndex((x) => x[3] === 0);
    gif.writeFrame(index, SIZE, SIZE, { palette, delay: fx.delay, transparent: ti >= 0, transparentIndex: Math.max(0, ti), dispose: 2 });
    if (f % 4 === 3) await new Promise((r) => setTimeout(r, 0));
  }
  gif.finish();
  const bytes = gif.bytes();
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { dataUrl: `data:image/gif;base64,${btoa(bin)}`, bytes: bytes.length };
}
