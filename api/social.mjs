/**
 * The community layer on Edgenet: every action is a memo signed by the USER'S OWN ML-DSA-44 key
 * (made and kept in their browser), co-signed by the painter, which pays the Edgenet fee. Proven on Edgenet: a
 * two-key v2 transaction of 8,192 B lands, leaving 574 B for the memo (edge.MAX_COSIGNED_MEMO_BYTES).
 *   id           QUANTUM ID: links a Solana wallet to an Edgenet key. The memo carries the wallet's own ed25519 signature
 *                over the statement, so anyone can check both directions from Edgenet alone.
 *   guestbook    a holder signs a short message onto a token's page (their balance at the time is written with it)
 *   canvas       a holder repaints up to 48 pixels of the token's block; the canvas is the painting plus every edit, in order
 *   announcement the token's launcher posts an update
 *   artsig       the token's launcher signs its painting (once)
 *   pqlaunch     SIGNED LAUNCH: the launcher's Quantum ID key signs that it launched this token (its mint and launch tx).
 *                The ID itself was linked by the wallet's own signature, so the post-quantum key is tied to the token;
 *                one key linked to several wallets gathers all their signed launches (a deployer record, /deployer/<key>)
 *   claim        QUANTUM CLAIM: the wallet's holdings at one slot (api/exposure.mjs) and its Quantum ID key, the
 *                statement signed by the wallet (ed25519) like an ID, the transaction by the ID key (ML-DSA-44)
 * Flow: prepare (the server builds the message; nothing is signed) → the browser checks the memo and signs with its key →
 * submit (the server checks that signature, adds the painter's, sends). A send is settled only on a positive chain answer.
 */
import * as archive from './archive.mjs';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { num } from './env.mjs';
import { db, all, one, run, now } from './db.mjs';
import { ApiError } from './errors.mjs';
import * as sol from './sol.mjs';
import * as edge from '../lib/edge.js';
import { painter, ensureFunds } from './painter.mjs';
import { TOKEN_2022 } from '../lib/pump.mjs';
import { hasLink, claimStatement } from '../lib/records.js';
import * as exposure from './exposure.mjs';

db.exec(`
CREATE TABLE IF NOT EXISTS pq_ids (
  wallet TEXT PRIMARY KEY, address TEXT NOT NULL, post_id INTEGER NOT NULL, linked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pq_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,            -- id | guestbook | canvas | announcement | artsig
  mint TEXT,                     -- the token (NULL for id)
  wallet TEXT NOT NULL,          -- the Solana wallet behind it
  address TEXT NOT NULL,         -- the user's Edgenet (ML-DSA-44) address that co-signs
  memo TEXT NOT NULL,
  data TEXT,                     -- JSON: message text, pixels, holding …
  msg TEXT,                      -- the prepared message, base64 (until sent)
  status TEXT NOT NULL,          -- prepared | sent | done | failed
  tx TEXT, slot INTEGER, last_valid INTEGER, error TEXT, hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, done_at INTEGER
);
CREATE INDEX IF NOT EXISTS pq_posts_mint ON pq_posts (mint, kind, id);
CREATE INDEX IF NOT EXISTS pq_posts_status ON pq_posts (status, id);
CREATE INDEX IF NOT EXISTS pq_posts_wallet ON pq_posts (wallet, kind, created_at);
`);

const log = (m) => console.log(`[social] ${m}`);
export const SIGNED_LAUNCH_HEAD = 'EDGENET SIGNED LAUNCH v1';
const PREPARED_TTL = 60_000;
const COLS = 36, ROWS = 25;
export const PALETTE = ['⬛', '⬜', '🟥', '🟧', '🟨', '🟩', '🟦', '🟪', '🟫'];
const MAX_PIXELS = 48;
const LIMITS = { // per wallet: [count, window ms]
  id: [5, 3_600_000], claim: [3, 3_600_000], pqlaunch: [30, 3_600_000], guestbook: [1, 60_000], canvas: [1, 20_000], announcement: [3, 3_600_000], artsig: [3, 3_600_000],
};
const GLOBAL_PER_HOUR = num('SOCIAL_PER_HOUR', 600);

const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** Plain one-line text: NFKC, invisible format characters removed, whitespace collapsed (NFKC alone misses zero-width characters). */
export const cleanText = (s, max) => String(s ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, max);
const isB58Key = (s) => { try { return bs58.decode(String(s)).length === 32; } catch { return false; } };
const token = (mint) => {
  const r = one("SELECT * FROM launches WHERE mint = ? AND status = 'live'", String(mint));
  if (!r) throw new ApiError('No such token here', 404);
  return r;
};
/** The wallet's balance of a token, raw units (6 decimals). */
// LOCAL previews only: wallets treated as holders of every token (never set in production)
const PREVIEW_HOLDERS = process.env.PREVIEW_HOLDERS ? process.env.PREVIEW_HOLDERS.split(',') : [];
async function holding(wallet, mint) {
  if (PREVIEW_HOLDERS.includes(wallet)) return 1_234_567_000000n;
  const r = await sol.conn.getTokenAccountsByOwner(new PublicKey(wallet), { mint: new PublicKey(mint), programId: TOKEN_2022 }, 'confirmed');
  return r.value.reduce((s, a) => s + a.account.data.readBigUInt64LE(64), 0n);
}
const fmtAmount = (u) => (Number(u) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 });
const linked = (wallet) => one('SELECT * FROM pq_ids WHERE wallet = ?', wallet);

/** The statement a wallet signs (ed25519, signMessage) to link an Edgenet key: also the head of the ID memo. */
export function idStatement(wallet, address, issued) {
  return `EDGENET ID v1\nwallet: ${wallet}\nedgenet key: ${address}\nissued: ${issued}`;
}

function rateCheck(kind, wallet) {
  const [n, ms] = LIMITS[kind];
  const used = one("SELECT COUNT(*) n FROM pq_posts WHERE wallet = ? AND kind = ? AND status IN ('sent', 'done') AND created_at > ?", wallet, kind, now() - ms).n;
  if (used >= n) throw new ApiError(kind === 'canvas' ? 'One canvas edit every 20 seconds: try again in a moment' : kind === 'guestbook' ? 'One message a minute: try again in a moment' : 'Too many for now, try again later', 429);
  if (one("SELECT COUNT(*) n FROM pq_posts WHERE status IN ('sent', 'done') AND created_at > ?", now() - 3_600_000).n >= GLOBAL_PER_HOUR) throw new ApiError('Edgenet is busy, try again in a few minutes', 503);
}

/**
 * Step 1: build the memo + message for the user's key to sign. Body: { kind, wallet, address, mint?, text?, pixels?,
 * issued?, walletSig? }. Returns { id, message (base64), memo }.
 */
export async function prepare(body) {
  const kind = String(body.kind || '');
  if (!LIMITS[kind]) throw new ApiError('Unknown kind', 400);
  const wallet = String(body.wallet || ''), address = String(body.address || '');
  if (!sol.isKey(wallet)) throw new ApiError('Connect a wallet first', 400);
  if (!isB58Key(address)) throw new ApiError('Bad Edgenet key', 400);
  rateCheck(kind, wallet);
  let memo, data = {}, mint = null;

  if (kind === 'id') {
    const issued = String(body.issued || '');
    const t = Date.parse(issued);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(issued) || !(Math.abs(now() - t) < 10 * 60_000)) throw new ApiError('The link request is out of date, try again', 400);
    const statement = idStatement(wallet, address, issued);
    let sig;
    try { sig = bs58.decode(String(body.walletSig || '')); } catch { sig = null; }
    if (!sig || sig.length !== 64 || !ed25519.verify(sig, new TextEncoder().encode(statement), bs58.decode(wallet))) throw new ApiError('The wallet signature does not match', 400);
    memo = `${statement}\nwallet signature: ${bs58.encode(sig)}`;
  } else if (kind === 'claim') {
    const id = linked(wallet);
    if (!id) throw new ApiError('Create your Quantum ID first', 409);
    if (id.address !== address) throw new ApiError('This browser holds a different key than your Quantum ID: link this one, or import your key backup', 409);
    const snap = exposure.snapshotRow(body.snapshot);
    if (!snap || snap.wallet !== wallet || now() - snap.created_at > 10 * 60_000) throw new ApiError('The holdings read is out of date, try again', 400);
    const issued = String(body.issued || '');
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(issued) || !(Math.abs(now() - Date.parse(issued)) < 10 * 60_000)) throw new ApiError('The claim request is out of date, try again', 400);
    const list = JSON.parse(snap.data);
    const statement = claimStatement({ wallet, address, issued, slot: snap.slot, tokens: list.filter(([m]) => m !== 'So11111111111111111111111111111111111111112').length, lamports: snap.lamports, root: snap.root, listUrl: exposure.listUrl(snap.id) });
    let sig;
    try { sig = bs58.decode(String(body.walletSig || '')); } catch { sig = null; }
    if (!sig || sig.length !== 64 || !ed25519.verify(sig, new TextEncoder().encode(statement), bs58.decode(wallet))) throw new ApiError('The wallet signature does not match', 400);
    memo = `${statement}\nwallet signature: ${bs58.encode(sig)}`;
    data.snapshot = snap.id;
  } else {
    const id = linked(wallet);
    if (!id) throw new ApiError('Create your Quantum ID first', 409);
    if (id.address !== address) throw new ApiError('This browser holds a different key than your Quantum ID: link this one, or import your key backup', 409);
    const t = token(body.mint); mint = t.mint;
    const tokenLine = `token: $${t.symbol} ${t.mint}`;
    if (kind === 'guestbook' || kind === 'canvas') {
      const h = await holding(wallet, mint);
      if (h <= 0n) throw new ApiError(`Only holders of $${t.symbol} can ${kind === 'canvas' ? 'paint its canvas' : 'sign its guestbook'}`, 403);
      data.holding = h.toString();
    } else if (t.launcher !== wallet) throw new ApiError(`Only the wallet that launched $${t.symbol} can do this`, 403);

    if (kind === 'pqlaunch') {
      if (!t.sig) throw new ApiError('The launch is not confirmed yet', 409);
      if (one("SELECT 1 x FROM pq_posts WHERE mint = ? AND kind = 'pqlaunch' AND status IN ('sent', 'done')", mint)) throw new ApiError('This launch is already signed', 409);
      memo = `${SIGNED_LAUNCH_HEAD}\n${tokenLine}\ndeployer: ${wallet}\nedgenet key: ${address}\nlaunch tx: ${t.sig}`;
    }

    if (kind === 'guestbook') {
      const text = cleanText(body.text, 280);
      if (!text) throw new ApiError('Write a message first', 400);
      if (hasLink(text)) throw new ApiError('Links cannot be written to Edgenet: take the link out of the message.', 400);
      data.text = text;
      memo = `EDGENET GUESTBOOK v1\n${tokenLine}\nwallet: ${wallet}\nholding: ${fmtAmount(data.holding)}\nmessage: ${text}`;
    } else if (kind === 'announcement') {
      const text = cleanText(body.text, 300);
      if (!text) throw new ApiError('Write the announcement first', 400);
      if (hasLink(text)) throw new ApiError('Links cannot be written to Edgenet: take the link out of the announcement.', 400);
      data.text = text;
      memo = `EDGENET ANNOUNCEMENT v1\n${tokenLine}\nlauncher: ${wallet}\nmessage: ${text}`;
    } else if (kind === 'canvas') {
      if (t.paint_status !== 'painted') throw new ApiError('The token is not painted yet', 409);
      const px = Array.isArray(body.pixels) ? body.pixels : [];
      const seen = new Map();
      for (const p of px) {
        const [x, y, c] = (Array.isArray(p) ? p : []).map(Number);
        if (![x, y, c].every(Number.isInteger) || x < 0 || x >= COLS || y < 0 || y >= ROWS || c < 0 || c >= PALETTE.length) throw new ApiError('A pixel is off the canvas', 400);
        seen.set(`${x}.${y}`, c);
      }
      if (!seen.size) throw new ApiError('Paint at least one pixel', 400);
      if (seen.size > MAX_PIXELS) throw new ApiError(`At most ${MAX_PIXELS} pixels at a time`, 400);
      data.pixels = [...seen].map(([k, c]) => [...k.split('.').map(Number), c]);
      memo = `EDGENET CANVAS v1\n${tokenLine}\nwallet: ${wallet}\npixels: ${data.pixels.map(([x, y, c]) => `${x}.${y}.${c}`).join(' ')}`;
    } else if (kind === 'artsig') {
      if (t.paint_status !== 'painted') throw new ApiError('The token is not painted yet', 409);
      if (one("SELECT 1 FROM pq_posts WHERE mint = ? AND kind = 'artsig' AND status IN ('sent', 'done')", mint)) throw new ApiError('The artwork is already signed', 409);
      memo = `EDGENET ART SIGNATURE v1\n${tokenLine}\nlauncher: ${wallet}\npainting: Edgenet block ${t.paint_slot}, tx ${t.paint_tx}\nartwork sha256: ${Buffer.from(sha256(new TextEncoder().encode(t.paint_grid))).toString('hex')}`;
    }
  }
  if (new TextEncoder().encode(memo).length > edge.MAX_COSIGNED_MEMO_BYTES) throw new ApiError('Too long to fit one Edgenet transaction: shorten it', 400);
  if (!archive.online()) throw new ApiError('Edgenet, the post-quantum test cluster, is offline right now. Nothing was sent.', 503);
  const s = painter();
  const { value } = await edge.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const msg = edge.buildMemoMessage({ payer: s.address, cosigners: [bs58.decode(address)], blockhash: value.blockhash, memo });
  const id = Number(run("INSERT INTO pq_posts (kind, mint, wallet, address, memo, data, msg, status, last_valid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)",
    kind, mint, wallet, address, memo, JSON.stringify(data), Buffer.from(msg).toString('base64'), value.lastValidBlockHeight, now()).lastInsertRowid);
  return { id, message: Buffer.from(msg).toString('base64'), memo, payer: s.addressB58 };
}

/** Step 2: the user's typed ML-DSA-44 signature (base64, 3,734 B) over the prepared message → checked, co-signed, sent. */
export async function submit(body) {
  const p = one("SELECT * FROM pq_posts WHERE id = ? AND status = 'prepared'", Number(body.id));
  if (!p || now() - p.created_at > PREPARED_TTL) throw new ApiError('That request expired, try again', 410);
  const sig = new Uint8Array(Buffer.from(String(body.signature || ''), 'base64'));
  if (sig.length !== 1 + 1 + 1312 + 2420 || sig[0] !== 1) throw new ApiError('Bad signature', 400);
  const pk = sig.slice(2, 1314), derived = edge.typedSignerAddress(pk);
  if (derived.bump !== sig[1] || bs58.encode(derived.address) !== p.address) throw new ApiError('The signature is not from this Edgenet key', 400);
  const msg = new Uint8Array(Buffer.from(p.msg, 'base64'));
  if (!ml_dsa44.verify(sig.slice(1314), msg, pk, { context: derived.address })) throw new ApiError('The signature does not verify', 400);
  // claim the row before signing: a double submit sends once (an in-process flag is not a lock)
  if (run("UPDATE pq_posts SET status = 'sent' WHERE id = ? AND status = 'prepared'", p.id).changes !== 1) throw new ApiError('Already sent', 409);
  const s = painter();
  try {
    await ensureFunds(s);
    const tx = edge.signTx(msg, s, [sig]);
    const id = await edge.rpc('sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    run('UPDATE pq_posts SET tx = ?, msg = NULL WHERE id = ?', id, p.id);
    log(`${p.kind} #${p.id} sent: ${id}`);
    kick();
    return { id: p.id, tx: id };
  } catch (e) {
    run("UPDATE pq_posts SET status = 'failed', error = ? WHERE id = ?", e.message.slice(0, 200), p.id);
    throw new ApiError(`Edgenet refused it: ${e.message.replace(/^sendTransaction: /, '')}`, 502);
  }
}

/* ───────────── settling ───────────── */
async function settleOne(p) {
  if (!p.tx) { if (now() - p.created_at > 120_000) run("UPDATE pq_posts SET status = 'failed', error = 'not sent' WHERE id = ?", p.id); return; }
  const t = await edge.rpc('getTransaction', [p.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
  if (t) {
    if (t.meta?.err) { run("UPDATE pq_posts SET status = 'failed', error = ? WHERE id = ?", JSON.stringify(t.meta.err).slice(0, 200), p.id); return; }
    run("UPDATE pq_posts SET status = 'done', slot = ?, done_at = ? WHERE id = ?", t.slot, t.blockTime ? t.blockTime * 1000 : now(), p.id);
    if (p.kind === 'id') run('INSERT INTO pq_ids (wallet, address, post_id, linked_at) VALUES (?, ?, ?, ?) ON CONFLICT(wallet) DO UPDATE SET address = excluded.address, post_id = excluded.post_id, linked_at = excluded.linked_at', p.wallet, p.address, p.id, now());
    log(`${p.kind} #${p.id} recorded in Edgenet block ${t.slot}`);
    return;
  }
  const height = await edge.rpc('getBlockHeight', [{ commitment: 'confirmed' }]);
  if (height > p.last_valid) {
    const again = await edge.rpc('getTransaction', [p.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
    if (!again) run("UPDATE pq_posts SET status = 'failed', error = 'expired' WHERE id = ?", p.id);
  }
}
let busy = false, timer = null;
async function loop() {
  if (busy || !archive.online()) return;
  busy = true;
  try {
    run("DELETE FROM pq_posts WHERE status = 'prepared' AND created_at < ?", now() - 10 * 60_000);
    for (const p of all("SELECT * FROM pq_posts WHERE status = 'sent' ORDER BY id LIMIT 20")) await settleOne(p).catch((e) => log(e.message));
  } finally { busy = false; }
}
export function kick() { setTimeout(loop, 1500); setTimeout(loop, 4000); }
export function start() { timer = setInterval(loop, 5000); }

/* ───────────── views ───────────── */
const shown = "status IN ('sent', 'done') AND hidden = 0";
const txUrl = (tx) => `/tx/${tx}`; // api/server.mjs: the explorer, or the archive for an earlier Edgenet
const postView = (p) => {
  const d = JSON.parse(p.data || '{}');
  return { id: p.id, kind: p.kind, wallet: p.wallet, address: p.address, text: d.text ?? null, holding: d.holding ? fmtAmount(d.holding) : null,
    pixels: d.pixels?.length ?? null, status: p.status, tx: p.tx, txUrl: p.tx ? txUrl(p.tx) : null, slot: p.slot, at: p.done_at || p.created_at, memo: p.memo };
};

/** The canvas: the painting with every edit applied in order (sent edits included, so a fresh edit shows at once). */
export function canvas(t) {
  if (!t.paint_grid) return null;
  const grid = t.paint_grid.split('\n').map((r) => [...r].filter((ch) => PALETTE.includes(ch)));
  const edits = all(`SELECT wallet, data FROM pq_posts WHERE mint = ? AND kind = 'canvas' AND ${shown} ORDER BY id`, t.mint);
  for (const e of edits) for (const [x, y, c] of JSON.parse(e.data).pixels) if (grid[y]?.[x] !== undefined) grid[y][x] = PALETTE[c];
  return { rows: grid.map((r) => r.join('')), edits: edits.length, painters: new Set(edits.map((e) => e.wallet)).size };
}

export function forToken(mint) {
  const t = token(mint);
  return {
    guestbook: all(`SELECT * FROM pq_posts WHERE mint = ? AND kind = 'guestbook' AND ${shown} ORDER BY id DESC LIMIT 100`, mint).map(postView),
    announcements: all(`SELECT * FROM pq_posts WHERE mint = ? AND kind = 'announcement' AND ${shown} ORDER BY id DESC LIMIT 30`, mint).map(postView),
    canvasEdits: all(`SELECT * FROM pq_posts WHERE mint = ? AND kind = 'canvas' AND ${shown} ORDER BY id DESC LIMIT 20`, mint).map(postView),
    artsig: (() => { const a = one(`SELECT * FROM pq_posts WHERE mint = ? AND kind = 'artsig' AND status IN ('sent', 'done') ORDER BY id LIMIT 1`, mint); return a ? postView(a) : null; })(),
    canvas: canvas(t),
    launcher: t.launcher,
    limits: { maxPixels: MAX_PIXELS, guestbookChars: 280, announcementChars: 300 },
  };
}

/** A wallet's Quantum ID: the address it linked, and the record on Edgenet. */
export function idOf(wallet) {
  const l = linked(String(wallet));
  const pending = one("SELECT id, address, tx FROM pq_posts WHERE wallet = ? AND kind = 'id' AND status = 'sent' ORDER BY id DESC LIMIT 1", String(wallet));
  if (!l) return { linked: null, pending: pending ? { address: pending.address, txUrl: pending.tx ? txUrl(pending.tx) : null } : null };
  const p = one('SELECT * FROM pq_posts WHERE id = ?', l.post_id);
  return { linked: { address: l.address, at: l.linked_at, tx: p.tx, txUrl: txUrl(p.tx), slot: p.slot, memo: p.memo }, pending: pending && pending.address !== l.address ? { address: pending.address } : null };
}

/** Admin: hide a post from the site (it stays on Edgenet). */
export const hide = (id, on = true) => run('UPDATE pq_posts SET hidden = ? WHERE id = ?', on ? 1 : 0, Number(id)).changes;

export const totals = () => ({
  ids: one('SELECT COUNT(*) n FROM pq_ids').n,
  posts: one("SELECT COUNT(*) n FROM pq_posts WHERE status = 'done'").n,
});

/* ───────────── signed launches: the deployer record of a post-quantum key ───────────── */
const signedRow = (mint) => one("SELECT * FROM pq_posts WHERE mint = ? AND kind = 'pqlaunch' AND status IN ('sent', 'done') ORDER BY id LIMIT 1", mint);
export const isSigned = (mint) => Boolean(signedRow(mint));
function keyLaunches(address) {
  return all(`SELECT p.mint, p.tx, p.status, p.done_at, p.created_at, l.symbol, l.name, l.image, l.launcher, l.live_at FROM pq_posts p JOIN launches l ON l.mint = p.mint
    WHERE p.kind = 'pqlaunch' AND p.address = ? AND p.status IN ('sent', 'done') AND p.hidden = 0 ORDER BY l.live_at DESC`, address)
    .map((r) => ({ mint: r.mint, symbol: r.symbol, name: r.name, image: r.image, wallet: r.launcher, liveAt: r.live_at, tx: r.tx, txUrl: r.tx ? txUrl(r.tx) : null, status: r.status }));
}
/** A token's signed launch, and how many launches the same post-quantum key has signed. */
export function deployerOf(mint) {
  const p = signedRow(String(mint));
  if (!p) return { signed: null };
  const launches = keyLaunches(p.address);
  return { signed: { address: p.address, wallet: p.wallet, tx: p.tx, txUrl: p.tx ? txUrl(p.tx) : null, slot: p.slot, status: p.status, memo: p.memo, at: p.done_at || p.created_at },
    launches: launches.length, wallets: new Set(launches.map((x) => x.wallet)).size };
}
/** Everything one post-quantum key has signed as a deployer: its wallets and its launches. */
export function deployer(address) {
  if (!isB58Key(address)) throw new ApiError('Not an Edgenet key', 400);
  const ids = all("SELECT wallet, tx, slot, done_at FROM pq_posts WHERE kind = 'id' AND address = ? AND status = 'done' ORDER BY id", address);
  const launches = keyLaunches(address);
  if (!ids.length && !launches.length) throw new ApiError('No Quantum ID with this key', 404);
  return { address, since: ids[0]?.done_at ?? null,
    wallets: [...new Map(ids.map((r) => [r.wallet, { wallet: r.wallet, tx: r.tx, txUrl: txUrl(r.tx), at: r.done_at }])).values()],
    launches };
}
