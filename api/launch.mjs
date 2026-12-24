/**
 * Launch a pump.fun coin from the user's own wallet: prepare (validate, pin metadata, build create_v2, simulate) →
 * the wallet signs → submit (only the prepared message is relayed) → live → queued for painting on Edgenet.
 * SOL pair, no first buy, no custody.
 */
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { ed25519 } from '@noble/curves/ed25519.js';
import { env, num, PROD } from './env.mjs';
import * as edge from '../lib/edge.js';
import { messageStatement, messageMemo, MESSAGE_MAX_CHARS, hasLink } from '../lib/records.js';
import { all, one, run, now, getKv, db } from './db.mjs';
import * as sol from './sol.mjs';
import { ApiError } from './errors.mjs';
import * as images from './images.mjs';
import * as vanity from './vanity.mjs';
import { createV2Ix, bondingCurveAddress, buyExactSolInIx, ataIdempotentIx, holderRewardsAddress, loadGlobal, tokensForSol, loadLookupTable, ata } from '../lib/pump.mjs';
import { quoteReserves, quoteFirstBuy, firstBuyIxs } from '../lib/pair.mjs';
import * as pairs from './pairs.mjs';
import * as splits from './splits.mjs';
import { createSharingConfigIx } from '../lib/feeshare.mjs';

export const NAME_MAX = 32;
export const SYMBOL_MAX = 10;
export const DESCRIPTION_MAX = 1000;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** What a launch costs the wallet, roughly: pump.fun's accounts' rent + fees. Checked before anything is pinned. */
export const DEPLOY_COST_LAMPORTS = 25_000_000n;
// launching is never capped: a wallet launches as many tokens as it pays for (0 = no daily limit; a positive number sets one)
const LAUNCHES_PER_WALLET_DAY = num('LAUNCHES_PER_WALLET_DAY', 0);
/** DEV BUYS: the launcher's first buy rides IN the create transaction (nobody can buy before it).
 *  create + buy is ~1,295 B at the longest name, over Solana's 1,232: a dev-buy launch uses Edgenet's OWN frozen lookup
 *  table (scripts/make-lut.mjs → kv launchLut). Never another project's table: one that is not frozen can be closed. */
export const MAX_DEV_BUY_SOL = num('MAX_DEV_BUY_SOL', 50);
const lutShared = sol.shared(async () => { const a = env('LOOKUP_TABLE', '') || getKv('launchLut', null); return a ? loadLookupTable(sol.conn, a) : null; }, 600_000);
/** "no table yet" is never cached: the moment make-lut records one, the next launch uses it */
export const lookupTable = async () => { const t = await lutShared().catch(() => null); if (!t) lutShared.forget(); return t; };
const globalShared = sol.shared(() => loadGlobal(sol.conn), 600_000);
/**
 * Tokens a dev buy of `lamports` SOL gets on a fresh curve, and its share of the supply. Paired with $EDGE (`quote`, a
 * resolveQuote result): SOL → $EDGE at $EDGE's live price, then into the new curve at pump.fun's opening reserve for that
 * pair (lib/pair.mjs; matched pump.fun's own create to 0.001% in a mainnet simulation). Errs low on fees.
 */
export async function devBuyQuote(lamports, quote = null) {
  const g = await globalShared();
  let tokens;
  if (quote) {
    const reserves = await pairs.reserves(quote);
    if (!reserves) throw new ApiError('The pair could not be priced just now. Try again in a moment.', 503);
    tokens = quoteFirstBuy({ global: g, reserves, lamports });
  } else {
    tokens = tokensForSol({ virtual_token_reserves: g.initial_virtual_token_reserves, virtual_quote_reserves: g.initial_virtual_sol_reserves, real_token_reserves: g.initial_real_token_reserves }, lamports);
  }
  const supply = BigInt(g.token_total_supply.toString());
  return { global: g, tokens, pct: supply ? Number((tokens * 1_000_000n) / supply) / 10_000 : 0 };
}
const TICKER_LOCK_MS = num('TICKER_LOCK_HOURS', 24) * 3_600_000;
const PREPARE_HOLD_MS = 900_000;
const MAX_TX_BYTES = 1232;
const PRIORITY = num('PRIORITY_MICROLAMPORTS', 100_000);
/** CREATOR REWARDS: the launcher PICKS — holders (default) or the deployer's own wallet
 *  (create_v2 is_holder_reward false, creator = launcher, claimed on pump.fun). The choice is inside the prepared tx, which
 *  submit binds by hash, so it cannot change after prepare. Earlier rule, kept below for the official coin:
 *  EVERY coin has pump.fun's native holder rewards on (create_v2
 *  is_holder_reward = true: pump.fun makes the PDA ["holder-rewards", mint] the creator and pays the whole creator fee to
 *  the coin's holders), with ONE exception: the official coin, the first launch, made by OFFICIAL_WALLET while launching
 *  is still closed, keeps its creator rewards for that wallet. Once the official coin is live there is no exception left.
 *  No setting and no switch. e2e reads both cases back on chain. */
export const OFFICIAL_WALLET = env('OFFICIAL_WALLET', 'EDGEjnfBGbSKXZmZ2En2xzw7SgvpdKAL98WASC1JTdDi');
/** The official coin is $EDGE "Edgenet": only THAT launch by OFFICIAL_WALLET keeps creator rewards
 *  and opens launching; while it is pending the wallet may launch nothing else (a test coin would take its place). */
export const OFFICIAL_COIN = { symbol: env('OFFICIAL_SYMBOL', 'EDGE').toUpperCase(), name: env('OFFICIAL_NAME', 'Edgenet') };
export const isOfficialCoin = (c) => String(c?.symbol ?? '').trim().toUpperCase() === OFFICIAL_COIN.symbol && String(c?.name ?? '').trim().toLowerCase() === OFFICIAL_COIN.name.toLowerCase();
export const officialPending = (launcher) => String(launcher) === OFFICIAL_WALLET && !getKv('official', null);
/** `coin` omitted (the form, before a name is typed): what this wallet's official launch would get. */
export const holderRewardsFor = (launcher, coin) => !(officialPending(launcher) && (coin === undefined || isOfficialCoin(coin)));
/** Called (after commit) every time a coin goes live; official.mjs listens to open launching the same second. */
export const onLive = [];
// a split launch: its lock is sent (or, locked in the launch itself, read back) the moment the token is live
onLive.push((row) => (row.split_json ? splits.afterLive(row) : null));
export const PUBLIC_URL = env('PUBLIC_URL', `http://127.0.0.1:${num('PORT', 5610)}`).replace(/\/$/, '');
export const configured = () => Boolean(PUBLIC_URL) && (!PROD || /^https:\/\//.test(PUBLIC_URL));
/** Launching opens on command (scripts/launch-gate.mjs open|close, or LAUNCH_OPEN=1). */
export const launchOpen = () => env('LAUNCH_OPEN', '') === '1' || Boolean(getKv('launchOpen', false));
export const launchAllowed = (wallet) => Boolean(wallet) && (getKv('launchAllow', []) || []).includes(String(wallet));
const msgHash = (tx) => createHash('sha256').update(tx.message.serialize()).digest('hex');

/* ───────────── validation ───────────── */

const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}]/gu;
const clean = (s, max) => String(s ?? '').normalize('NFKC').replace(INVISIBLE, '').trim().slice(0, max);
/** The deployer's message: plain text, line breaks kept (at most one blank line in a row), invisible and control
 *  characters removed (NFKC alone misses zero-width characters). No word list; no links. */
export function cleanMessage(s) {
  return String(s ?? '').normalize('NFKC').replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => (c === '\n' ? '\n' : '')).replace(/[ ]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

export const cleanUrl = (u, hosts = null) => {
  const s = clean(u, 300);
  if (!s) return null;
  let url;
  try { url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { throw new ApiError(`Not a link: ${s.slice(0, 60)}`); }
  if (url.protocol !== 'https:') throw new ApiError('Links must start with https://');
  if (hosts && !hosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))) throw new ApiError(`That link must be on ${hosts.join(' or ')}`);
  return url.toString().slice(0, 200);
};

export function validate(body) {
  const name = clean(body.name, NAME_MAX + 1);
  const symbol = clean(body.symbol, SYMBOL_MAX + 1).toUpperCase();
  if (!name || Buffer.byteLength(name) > NAME_MAX) throw new ApiError(`A name of 1 to ${NAME_MAX} characters is required (special characters count double)`);
  if (!/^[A-Z0-9]{1,10}$/.test(symbol)) throw new ApiError('The ticker is 1 to 10 letters or numbers, no spaces');
  const description = clean(body.description, DESCRIPTION_MAX);
  const socials = {
    // a coin launched without a website gets ours: pump.fun and wallets show it as the coin's site
    website: cleanUrl(body.website) || (/^https:\/\//.test(PUBLIC_URL) ? PUBLIC_URL : null),
    twitter: cleanUrl(body.twitter, ['x.com', 'twitter.com']),
    telegram: cleanUrl(body.telegram, ['t.me', 'telegram.me']),
  };
  const devBuy = Number(body.devBuySol || 0);
  if (!Number.isFinite(devBuy) || devBuy < 0 || devBuy > MAX_DEV_BUY_SOL) throw new ApiError(`The dev buy is 0 to ${MAX_DEV_BUY_SOL} SOL`);
  const devBuyLamports = BigInt(Math.round(devBuy * 1e9));
  if (devBuyLamports > 0n && devBuyLamports < 1_000_000n) throw new ApiError('The smallest dev buy is 0.001 SOL');
  // SOL, $EDGE, or the address of any token pump.fun pairs with (api/pairs.mjs)
  const raw = String(body.pair || 'sol').trim();
  const pair = ['sol', 'edge'].includes(raw.toLowerCase()) ? raw.toLowerCase() : raw;
  if (!['sol', 'edge'].includes(pair) && !sol.isAddress(pair)) throw new ApiError('Pick a pair: SOL, $EDGE or a token address.');
  // who earns the creator fee: 'holders' (pump.fun's holder rewards), 'deployer' (the launching wallet), or 'split'
  // (shared between up to 10 recipients through pump.fun's fee sharing, locked at launch: api/splits.mjs)
  const rewards = String(body.rewards || 'holders').toLowerCase();
  if (!['holders', 'deployer', 'split'].includes(rewards)) throw new ApiError('Creator rewards go to holders, to the deployer, or are split.');
  const split = rewards === 'split' ? body.split : null;
  // the deployer's message for Edgenet (optional), and whether their wallet signs it
  const message = cleanMessage(body.message);
  if ([...message].length > MESSAGE_MAX_CHARS) throw new ApiError(`The message is at most ${MESSAGE_MAX_CHARS} characters.`);
  if (hasLink(message)) throw new ApiError('Links cannot be written to Edgenet: take the link out of the message.');
  const signMessage = Boolean(message) && body.signMessage === true;
  return { name, symbol, description, socials, devBuyLamports, pair, rewards, split, message, signMessage };
}

/** An uploaded image (base64 data URL). The type comes from the bytes, never from the label. */
export function readImage(body) {
  const m = String(body.imageData || '').match(/^data:[a-z0-9.+/-]*;base64,([A-Za-z0-9+/=]+)$/i);
  if (!m) throw new ApiError('Every token needs a logo: upload a PNG, JPG, WebP or GIF');
  const bytes = Buffer.from(m[1], 'base64');
  if (bytes.length > IMAGE_MAX_BYTES) throw new ApiError('The image is over 5 MB');
  const type = images.imageType(bytes);
  if (!type) throw new ApiError('The image must be a PNG, JPG, WebP or GIF file');
  return { bytes, type };
}

/* ───────────── metadata on IPFS (Pinata) ───────────── */

/** ipfs.io only answers browsers running its service worker: coins record gateway.pinata.cloud URIs. */
export const PINATA_GATEWAY = env('PINATA_GATEWAY', 'https://gateway.pinata.cloud').replace(/\/$/, '');
// Pinata refused (plan limit, outage): launches store their image + metadata on this server instead (selfHost) and
// skip Pinata for PINATA_RETRY_MS. PIN_MODE=self always self-hosts, PIN_MODE=pinata never does.
let pinataDownUntil = 0;
const PUBLIC_BASE = env('PUBLIC_URL', 'https://edgenet.fun').replace(/\/$/, '');
function selfHost({ image, form }) {
  const ext = { 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' }[image.type] || '.jpg';
  const img = images.storeMeta(Buffer.from(image.bytes), ext);
  const metadata = metadataJson(form, `${PUBLIC_BASE}/m/${img}`);
  const json = images.storeMeta(Buffer.from(JSON.stringify(metadata)), '.json');
  return { uri: `${PUBLIC_BASE}/m/${json}`, metadata, host: 'self' };
}
const metadataJson = (form, image) => ({
  name: form.name, symbol: form.symbol, description: form.description, image, showName: true, createdOn: 'https://pump.fun',
  ...(form.socials.twitter ? { twitter: form.socials.twitter } : {}), ...(form.socials.telegram ? { telegram: form.socials.telegram } : {}), ...(form.socials.website ? { website: form.socials.website } : {}),
});
export async function pinMetadata(args) {
  const mode = env('PIN_MODE', 'auto');
  if (mode === 'self' || (mode === 'auto' && (Date.now() < pinataDownUntil || !env('PINATA_JWT', '')))) return selfHost(args);
  try { return await pinPinata(args); } catch (e) {
    if (mode === 'pinata') throw e;
    pinataDownUntil = Date.now() + num('PINATA_RETRY_MS', 30 * 60_000);
    console.warn(`[launch] Pinata refused (${e.message}); self-hosting metadata for the next ${Math.round(num('PINATA_RETRY_MS', 30 * 60_000) / 60_000)} min`);
    return selfHost(args);
  }
}
async function pinPinata({ image, form }) {
  const jwt = env('PINATA_JWT', '');
  if (!jwt) throw new ApiError('Launching is not set up on this server yet (no IPFS key).', 503);
  const base = env('PINATA_UPLOADS', 'https://uploads.pinata.cloud');
  const pin = async (blob, name) => {
    const f = new FormData();
    f.append('file', blob, name);
    f.append('network', 'public');
    f.append('name', name);
    const r = await fetch(`${base}/v3/files`, { method: 'POST', headers: { authorization: `Bearer ${jwt}` }, body: f, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new ApiError(`The image host refused the ${name.endsWith('.json') ? 'metadata' : 'image'} (${r.status}). Nothing was sent.`, 502);
    const cid = (await r.json().catch(() => ({})))?.data?.cid;
    if (!/^[A-Za-z0-9]{40,100}$/.test(cid || '')) throw new ApiError('The image host returned no content hash. Nothing was sent.', 502);
    return cid;
  };
  const ext = { 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' }[image.type] || '.jpg';
  const imageCid = await pin(new Blob([image.bytes], { type: image.type }), `${form.symbol}-image${ext}`);
  const metadata = metadataJson(form, `${PINATA_GATEWAY}/ipfs/${imageCid}`);
  const metaCid = await pin(new Blob([JSON.stringify(metadata)], { type: 'application/json' }), `${form.symbol}-metadata.json`);
  return { uri: `${PINATA_GATEWAY}/ipfs/${metaCid}`, metadata };
}
/** Tests only (PIN_STUB=1, never in production): a fake URI instead of a Pinata upload. */
const pinOrStub = async (args) => (env('PIN_STUB', '') === '1' && !PROD ? { uri: `https://example.invalid/${args.form.symbol}.json` } : pinMetadata(args));

/* ───────────── the transaction ───────────── */

/**
 * The launch: ONE transaction, create_v2 (+ the dev buy). `quote` (a resolveQuote result): paired with that token, and the
 * dev buy is pump.fun's multi_hop_swap SOL → pair → coin in the same transaction, through the pair lookup table.
 * `split` (recipients with addresses, api/splits.mjs): fee sharing switched on and locked in the SAME transaction when it
 * fits; otherwise the lock (and, if need be, the switch) is a second transaction, signed by the wallet with the first and
 * sent the moment the launch lands. The dev buy comes before fee sharing, so it is the same buy as without a split.
 */
export async function buildLaunchTx({ mint, launcher, form, uri, holderRewards = true, quote = null, split = null }) {
  const l = new PublicKey(launcher);
  const create = await createV2Ix(sol.conn, { mint: mint.publicKey, user: l, name: form.name, symbol: form.symbol, uri, creator: l, holderRewards: split ? false : holderRewards, quote });
  const dev = form.devBuyLamports || 0n;
  const buyIxs = [];
  if (dev > 0n && quote) {
    // minOut 90% of the estimate: the estimate already errs low on fees; the rest covers $EDGE moving while the wallet signs
    const { global, tokens } = await devBuyQuote(dev, quote);
    buyIxs.push(...(await firstBuyIxs(sol.conn, global, { mint: mint.publicKey, user: l, q: quote, lamports: dev, minOut: (tokens * 90n) / 100n })));
  } else if (dev > 0n) {
    // the curve's creator is the holder-rewards PDA, or the launcher (deployer rewards, or a split before it is switched on)
    const creator = holderRewards && !split ? holderRewardsAddress(mint.publicKey) : l;
    const { global, tokens } = await devBuyQuote(dev);
    buyIxs.push(ataIdempotentIx(l, l, mint.publicKey));
    buyIxs.push(await buyExactSolInIx(sol.conn, global, { mint: mint.publicKey, user: l, creator, lamports: dev, minTokensOut: (tokens * 97n) / 100n }));
  }
  const units = (dev > 0n ? (quote ? 450_000 : 320_000) : quote ? 250_000 : 200_000);
  const budget = (u) => [ComputeBudgetProgram.setComputeUnitLimit({ units: u }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY })];
  const { blockhash } = await sol.conn.getLatestBlockhash('confirmed');
  const build = (ixs, luts) => new VersionedTransaction(new TransactionMessage({ payerKey: l, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(luts));
  const size = (t) => { try { return t.serialize().length; } catch { return Infinity; } }; // over the limit, serialize throws
  // the smallest form of a transaction: no table, the launch table, + the pair's table (paired dev buy)
  const smallest = async (ixs, { pairTable = false } = {}) => {
    let tx = build(ixs, []);
    if (size(tx) <= MAX_TX_BYTES) return tx;
    const lut = await lookupTable();
    if (!lut && dev > 0n && ixs.includes(buyIxs[buyIxs.length - 1])) throw new ApiError('Dev buys are not switched on yet. Launch without one, or try again later.', 503);
    const tables = lut ? [lut] : [];
    if (pairTable) {
      const pl = await pairs.pairLut(quote.mint);
      if (!pl) throw new ApiError('Dev buys with this pair switch on shortly. Launch without one, or pair with SOL.', 503);
      tables.push(pl);
    }
    tx = build(ixs, tables);
    return size(tx) <= MAX_TX_BYTES ? tx : null;
  };
  const pairTable = Boolean(quote && dev > 0n);
  if (!split) {
    const tx = await smallest([...budget(units), create, ...buyIxs], { pairTable });
    if (!tx) throw new ApiError('This launch does not fit in one transaction. Try a shorter name.', 400);
    tx.sign([mint]);
    return { tx, hash: msgHash(tx) };
  }
  const m = mint.publicKey.toBase58(), charities = split.filter((r) => r.kind === 'charity').length;
  const lockUnits = 160_000 + 15_000 * split.length + 40_000 * charities; // sweep + update_fee_shares (+ its distribute), per charity its open
  const config = await createSharingConfigIx(sol.conn, { mint: m, creator: l });
  const lock = await splits.lockIxs({ mint: m, launcher, recipients: split, quote: quote ? { mint: quote.mint, tokenProgram: quote.tokenProgram } : null, configExists: true });
  // 1. everything in the launch itself
  const one_ = await smallest([...budget(units + 60_000 + lockUnits), create, ...buyIxs, config, ...lock], { pairTable });
  if (one_) { one_.sign([mint]); return { tx: one_, hash: msgHash(one_), lockTx: null }; }
  // 2. sharing switched on in the launch, the lock second; 3. both second
  for (const configFirst of [true, false]) {
    const first = await smallest([...budget(units + (configFirst ? 60_000 : 0)), create, ...buyIxs, ...(configFirst ? [config] : [])], { pairTable });
    if (!first) continue;
    const second = await smallest([...budget(lockUnits + (configFirst ? 0 : 60_000)), ...(configFirst ? [] : [config]), ...lock]);
    if (!second) throw new ApiError(charities ? 'This split does not fit in a transaction: use fewer charities.' : 'This split does not fit in a transaction: use fewer recipients.', 400);
    first.sign([mint]);
    return { tx: first, hash: msgHash(first), lockTx: second, lockHash: msgHash(second) };
  }
  throw new ApiError('This launch does not fit in one transaction. Try a shorter name.', 400);
}

/** The submitted transaction must be THE prepared one: same message bytes, paid by the launcher, signed by both. */
export function checkLaunchTx(tx, row) {
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  if (keys[0] !== row.launcher) throw new ApiError('Not paid by the launching wallet', 400);
  if (!row.tx_hash || msgHash(tx) !== row.tx_hash) throw new ApiError('Not the transaction this launch prepared', 400);
  if (!tx.signatures[0] || tx.signatures[0].every((b) => b === 0)) throw new ApiError('Not signed by the wallet', 400);
  if (!tx.signatures[1] || tx.signatures[1].every((b) => b === 0)) throw new ApiError('The token signature is missing', 400);
}

/* ───────────── ticker lock ───────────── */

/**
 * Ticker protection is OFF (anyone can launch the same ticker): every ticker is
 * always free. Set TICKER_LOCK=1 to bring back the old lock (a ticker launched here held TICKER_LOCK_HOURS, another
 * wallet's unsigned prepare 15 minutes).
 */
const TICKER_LOCK = env('TICKER_LOCK', '0') === '1';
export function tickerHold(symbol, launcher, { landedOnly = false } = {}) {
  if (!TICKER_LOCK) return null;
  const t = now();
  const r = one(`SELECT status, created_at FROM launches WHERE symbol = ? COLLATE NOCASE AND status <> 'failed'
    AND ((status <> 'prepared' AND created_at > ?) OR (status = 'prepared' AND ? = 0 AND launcher <> ? AND created_at > ?))
    ORDER BY created_at DESC LIMIT 1`, symbol, t - TICKER_LOCK_MS, landedOnly ? 1 : 0, launcher, t - PREPARE_HOLD_MS);
  if (!r) return null;
  const preparing = r.status === 'prepared';
  return { left: r.created_at + (preparing ? PREPARE_HOLD_MS : TICKER_LOCK_MS) - t, preparing };
}
const leftText = (ms) => (ms >= 3_600_000 ? `${Math.ceil(ms / 3_600_000)} hours` : `${Math.max(1, Math.ceil(ms / 60_000))} minutes`);
export function tickerStatus(symbol) {
  const s = String(symbol ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{1,10}$/.test(s)) return { symbol: s, locked: false };
  const h = tickerHold(s, '', { landedOnly: true });
  return h ? { symbol: s, locked: true, text: `${s} was launched here recently. Pick another ticker, or come back in ${leftText(h.left)}.` } : { symbol: s, locked: false };
}

/* ───────────── prepare / submit ───────────── */

const preparing = new Set();
export async function prepare(body) {
  if (!configured()) throw new ApiError('Launching is not set up on this server yet.', 503);
  const launcher = String(body.wallet || '');
  if (!launchOpen() && !launchAllowed(launcher)) throw new ApiError('Launching opens soon. Check back in a little while.', 503);
  if (!sol.isAddress(launcher)) throw new ApiError('Connect a wallet first.', 401);
  if (preparing.has(launcher)) throw new ApiError('This wallet is already preparing a launch. Wait for it to finish.', 409);
  preparing.add(launcher);
  try { return await prepareFor(launcher, body); } finally { preparing.delete(launcher); }
}

async function prepareFor(launcher, body) {
  const form = validate(body);
  let quote = null;
  if (form.pair === 'edge') {
    const p = await pairs.edgePair({ fresh: true });
    if (!p) throw new ApiError('Pairing with $EDGE opens the moment $EDGE launches. Pair with SOL for now.', 409);
    if (!p.q.ok) throw new ApiError(pairs.pairRefusal(p), 503);
    quote = { ...p.q, symbol: p.symbol };
  } else if (form.pair !== 'sol') {
    const off = getKv('official', null);
    if (off?.mint && form.pair === off.mint) return prepareFor(launcher, { ...body, pair: 'edge' });
    quote = await pairs.quoteOf(form.pair);
    if (form.devBuyLamports > 0n) throw new ApiError('Dev buys are offered when the token is paired with SOL or $EDGE. Launch without one, or pick one of those pairs.');
  }
  if (officialPending(launcher) && form.pair !== 'sol') throw new ApiError(`$${OFFICIAL_COIN.symbol} itself pairs with SOL.`, 409);
  if (officialPending(launcher) && !isOfficialCoin(form)) throw new ApiError(`This wallet launches $${OFFICIAL_COIN.symbol} (name ${OFFICIAL_COIN.name}) first: that token opens launching. Nothing was prepared.`, 409);
  const tickerFree = () => {
    const h = tickerHold(form.symbol, launcher);
    if (h) throw new ApiError(h.preparing ? `The ticker ${form.symbol} is being launched by another wallet right now. Pick another one, or try again in ${leftText(h.left)}.` : `The ticker ${form.symbol} was launched here recently. Pick another one, or try again in ${leftText(h.left)}.`, 409);
  };
  tickerFree();
  // a split's recipients are checked (GitHub usernames looked up, charities found in the directory) before anything is pinned
  const pairKey = quote ? quote.mint : 'sol';
  let recipients = null;
  if (form.rewards === 'split') {
    if (officialPending(launcher)) throw new ApiError(`$${OFFICIAL_COIN.symbol} keeps its creator fee for its wallet. Nothing was prepared.`, 409);
    recipients = await splits.resolveRecipients(form.split, { pair: pairKey });
  }
  const image = readImage(body);
  const balance = BigInt(await sol.conn.getBalance(new PublicKey(launcher)));
  // a paired dev buy also opens a wrapped-SOL account for the swap (closed in the same transaction, rent back)
  // a split also pays the rent of pump.fun's sharing config and of each charity's account
  const needed = DEPLOY_COST_LAMPORTS + form.devBuyLamports + (quote && form.devBuyLamports ? 4_000_000n : 0n) + (recipients ? 10_000_000n : 0n);
  if (balance < needed) throw new ApiError(`This wallet holds ${(Number(balance) / 1e9).toFixed(4)} SOL; this launch needs about ${(Number(needed) / 1e9).toFixed(3)} SOL${form.devBuyLamports ? ' with the dev buy' : ''}`);
  const recent = LAUNCHES_PER_WALLET_DAY > 0 ? one("SELECT COUNT(*) AS n FROM launches WHERE launcher = ? AND created_at > ? AND status <> 'failed'", launcher, now() - 86_400_000).n : 0;
  if (LAUNCHES_PER_WALLET_DAY > 0 && recent >= LAUNCHES_PER_WALLET_DAY) throw new ApiError('This wallet has launched enough tokens for today', 429);
  // every CA ends in `edge`: the pool is checked BEFORE the logo is pinned (refusing costs nothing), a key taken after
  const reserved = vanity.pinnedFor(launcher) || one("SELECT 1 AS x FROM vanity WHERE state = 'issued' AND launcher = ? AND issued_at > ?", launcher, now() - 15 * 60_000);
  if (!reserved && vanity.freshCount() === 0) throw new ApiError('No edge address is ready right now. Try again in a few minutes.', 503);
  const shownImage = images.storeImage(image.bytes);
  const meta = await pinOrStub({ image, form });
  let mint = vanity.issueKey(launcher);
  // the wallet's reserved key may already carry its previous launch: spent, take another
  // paired: create_v2 makes the curve's pair-token account NON-idempotently, so a key whose account someone already
  //  made could never launch: retire it like a spent one
  // A key is used only if a token really exists at it. SOL sent to an address is NOT use: anyone can send dust to an
  //  announced CA, and pump.fun launches on a pre-funded mint and curve fine (checked locally). A system-owned
  //  account at the mint is that dust; anything else there means the address is spent.
  const taken = async (k) => {
    const info = await sol.conn.getAccountInfo(k.publicKey, 'confirmed');
    if (info && !info.owner.equals(SystemProgram.programId)) return true;
    return quote ? Boolean(await sol.conn.getAccountInfo(ata(bondingCurveAddress(k.publicKey), new PublicKey(quote.mint), new PublicKey(quote.tokenProgram)), 'confirmed')) : false;
  };
  // a PINNED CA (announced in advance) is never swapped for another one: stop and say so
  const pinned = vanity.pinnedFor(launcher);
  if (pinned && mint?.publicKey.toBase58() === pinned && (await taken(mint))) {
    throw new ApiError(`The reserved address ${pinned} cannot be launched on any more. Nothing was prepared.`, 409);
  }
  for (let i = 0; mint && i < 3 && (await taken(mint)); i++) { vanity.markLaunched(mint.publicKey.toBase58()); mint = vanity.issueKey(launcher); }
  if (!mint) throw new ApiError('No edge address is ready right now. Try again in a few minutes.', 503);
  const m = mint.publicKey.toBase58();
  const prior = one('SELECT * FROM launches WHERE mint = ?', m);
  if (prior && (prior.launcher !== launcher || !['prepared', 'failed'].includes(prior.status))) throw new ApiError('This launch is already in progress. Start again in 15 minutes.', 409);
  // Anyone can ask to prepare for any wallet, so a new prepare must not cancel one the wallet is signing right now:
  // the earlier one is kept, and submit takes whichever the wallet actually signed.
  if (prior?.status === 'prepared' && prior.tx_hash) run('INSERT OR REPLACE INTO launch_preps (hash, mint, row, created_at) VALUES (?, ?, ?, ?)', prior.tx_hash, m, JSON.stringify(prior), now());
  if (prior) run('DELETE FROM launches WHERE mint = ?', m);
  // the message must fit one Edgenet transaction with room for the deployer's signature line
  const msg = form.message ? { symbol: form.symbol, mint: m, deployer: launcher, text: form.message } : null;
  if (msg && Buffer.byteLength(messageMemo(msg, '1'.repeat(88))) > edge.MAX_MEMO_BYTES) throw new ApiError('The message is too long for one Edgenet transaction (emoji and some characters take more room): shorten it.');
  const holderRewards = form.rewards === 'deployer' || recipients ? false : holderRewardsFor(launcher, form);
  const split = recipients ? splits.withAddresses(m, recipients, pairKey) : null;
  const { tx, hash, lockTx, lockHash } = await buildLaunchTx({ mint, launcher, form, uri: meta.uri, holderRewards, quote, split });
  // Simulated BEFORE the wallet is asked to sign: whatever pump.fun would refuse is refused here, with a reason.
  const sim = await sol.conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true }).catch(() => null);
  if (sim?.value?.err) {
    const why = JSON.stringify(sim.value.err), logs = (sim.value.logs || []).join(' ');
    console.error(`[launch] prepare simulation failed for ${m}: ${why} ${(sim.value.logs || []).slice(-3).join(' | ').slice(0, 300)}`);
    // something already sits at the new token's address (taken() missed it): retire the key so the next try gets another
    if (new RegExp(`${m}.{0,40}already in use|already in use.{0,40}${m}`).test(logs)) {
      vanity.retire(m);
      throw new ApiError('That token address could not be used. Press launch again for a new one. Nothing was sent.', 409);
    }
    throw new ApiError(/InsufficientFunds|insufficient lamports/i.test(why + logs) ? 'This launch would be refused on chain: the wallet does not hold enough SOL for it. Nothing was sent.' : `This launch would be refused on chain (${why.slice(0, 120)}). Nothing was sent.`, 400);
  }
  // checked AGAIN with no await between the check and the insert (sqlite is synchronous)
  tickerFree();
  run(`INSERT INTO launches (mint, launcher, name, symbol, description, image, metadata_uri, socials_json, holder_rewards, tx_hash, mint_secret, status, created_at, updated_at, dev_buy_lamports, pair_mint, pair_symbol, message, message_sign, split_json, split_status, lock_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  m, launcher, form.name, form.symbol, form.description, shownImage, meta.uri, JSON.stringify(form.socials), holderRewards ? 1 : 0, hash, JSON.stringify([...mint.secretKey]), now(), now(), String(form.devBuyLamports), quote ? quote.mint : null, quote ? quote.symbol || null : null,
  form.message || null, form.signMessage ? 1 : 0, split ? JSON.stringify(split) : null, split ? 'prepared' : null, lockHash || null);
  // with signMessage the wallet signs this exact statement (ed25519) before the launch is sent
  return { mint: m, transaction: sol.b64(tx), lockTransaction: lockTx ? sol.b64(lockTx) : null, split: split ? split.map(({ kind, id, bps, label }) => ({ kind, id, bps, label })) : null,
    costSol: Number(DEPLOY_COST_LAMPORTS) / 1e9, holderRewards, pair: quote ? quote.mint : null, messageStatement: form.signMessage ? messageStatement(msg) : null };
}

/** Live: the coin exists on pump.fun. It takes the next place in the painting line (same statement, so no two share one). */
export function markLive(row, sig) {
  db.exec('BEGIN IMMEDIATE');
  try {
    vanity.markLaunched(row.mint);
    const cur = one('SELECT status, paint_seq FROM launches WHERE mint = ?', row.mint);
    if (cur.paint_seq == null) {
      const seq = (one('SELECT MAX(paint_seq) AS m FROM launches').m || 0) + 1;
      run("UPDATE launches SET paint_seq = ?, paint_status = 'queued' WHERE mint = ?", seq, row.mint);
    }
    run("UPDATE launches SET status = 'live', sig = COALESCE(?, sig), mint_secret = NULL, error = NULL, live_at = COALESCE(live_at, ?), updated_at = ? WHERE mint = ?", sig, now(), now(), row.mint);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  for (const f of onLive) Promise.resolve().then(() => f(row, sig)).catch((e) => console.error('[live]', e.message));
}

export const onChain = (mint) => sol.exists(bondingCurveAddress(new PublicKey(mint)).toBase58());

const inFlight = new Set();
/** The prepared launch this signed transaction belongs to: the current one, or an earlier one kept by a later prepare. */
export function signedPrepare(row, tx) {
  if (row.status !== 'prepared' || msgHash(tx) === row.tx_hash) return row;
  const kept = one('SELECT row FROM launch_preps WHERE hash = ? AND mint = ? AND created_at > ?', msgHash(tx), row.mint, now() - 10 * 60_000);
  if (!kept) return row;
  const r = JSON.parse(kept.row), cols = Object.keys(r);
  db.exec('BEGIN IMMEDIATE');
  try {
    run("DELETE FROM launches WHERE mint = ? AND status = 'prepared'", row.mint);
    run(`INSERT INTO launches (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((c) => r[c]));
    run('DELETE FROM launch_preps WHERE mint = ?', row.mint);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return one('SELECT * FROM launches WHERE mint = ?', row.mint);
}

export async function submit({ mint, transaction, lockTransaction, messageSig }) {
  let row = one('SELECT * FROM launches WHERE mint = ?', String(mint || ''));
  if (!row) throw new ApiError('Unknown launch', 404);
  if (row.status === 'live') return { mint, status: 'live', sig: row.sig };
  const tx = sol.parseTx(transaction, 'The launch');
  row = signedPrepare(row, tx);
  // a message the deployer chose to sign is checked BEFORE the launch is sent: nothing lands with a bad signature
  if (row.message && row.message_sign && !row.message_sig) {
    const statement = messageStatement({ symbol: row.symbol, mint: row.mint, deployer: row.launcher, text: row.message });
    let sig = null;
    try { sig = bs58.decode(String(messageSig || '')); } catch { sig = null; }
    if (!sig || sig.length !== 64 || !ed25519.verify(sig, new TextEncoder().encode(statement), bs58.decode(row.launcher))) throw new ApiError('Your wallet\'s signature on the message does not match. Nothing was sent.', 400);
    run('UPDATE launches SET message_sig = ? WHERE mint = ?', bs58.encode(sig), row.mint);
  }
  // an official-coin launch (by OFFICIAL_WALLET, the official name) may not land once another coin is official
  const off = getKv('official', null);
  if (row.launcher === OFFICIAL_WALLET && isOfficialCoin(row) && off && off.mint !== row.mint) throw new ApiError('The first token is already live. Prepare this launch again.', 409);
  checkLaunchTx(tx, row);
  // a split whose lock is a second transaction: the wallet signed both, and the signed lock is kept BEFORE the launch is
  // sent, so it can be sent the moment the launch lands (and again, until it lands or expires)
  if (row.lock_hash && row.status === 'prepared') {
    const lock = sol.parseTx(lockTransaction, 'The split');
    if (msgHash(lock) !== row.lock_hash) throw new ApiError('Not the split this launch prepared. Nothing was sent.', 400);
    if (lock.message.staticAccountKeys[0].toBase58() !== row.launcher || !lock.signatures[0] || lock.signatures[0].every((b) => b === 0)) throw new ApiError('The split is not signed by the launching wallet. Nothing was sent.', 400);
    run('UPDATE launches SET lock_tx = ? WHERE mint = ?', sol.b64(lock), row.mint);
  }
  if (row.status === 'prepared') { const h = tickerHold(row.symbol, row.launcher, { landedOnly: true }); if (h) throw new ApiError(`The ticker ${row.symbol} was launched here while you were signing. Pick another one. Nothing was sent.`, 409); }
  if (inFlight.has(mint)) throw new ApiError('This launch is already being sent.', 409);
  inFlight.add(mint);
  try {
    const sig0 = bs58.encode(tx.signatures[0]);
    let sig;
    try {
      sig = await sol.sendSigned(tx, 'The launch');
    } catch (e) {
      if (await onChain(mint).catch(() => false)) { markLive(row, sig0); return { mint, status: 'live', sig: sig0 }; }
      const definite = e.stage === 'refused' || e.stage === 'failed' || e.stage === 'expired';
      run("UPDATE launches SET status = ?, sig = ?, error = ?, updated_at = ? WHERE mint = ? AND status <> 'live'", definite ? 'failed' : 'created', sig0, e.message.slice(0, 300), now(), mint);
      if (definite) throw e;
      return { mint, status: 'created', sig: sig0, note: e.message };
    }
    run("UPDATE launches SET status = 'created', sig = ?, updated_at = ? WHERE mint = ? AND status <> 'live'", sig, now(), mint);
    if (await onChain(mint).catch(() => false)) markLive(row, sig);
    else { await sol.sleep(1500); if (await onChain(mint).catch(() => false)) markLive(row, sig); }
    return { mint, status: one('SELECT status FROM launches WHERE mint = ?', mint).status, sig };
  } finally {
    inFlight.delete(mint);
  }
}

/** A row left 'created' (a submit that died after the send) goes live once the chain shows the curve. */
export async function reconcile() {
  let n = 0;
  for (const r of all("SELECT * FROM launches WHERE status = 'created' AND updated_at < ?", now() - 30_000)) {
    try {
      if (await onChain(r.mint)) { markLive(r, r.sig); n++; }
      else if (now() - r.updated_at > 10 * 60_000) run("UPDATE launches SET status = 'failed', error = 'never landed', updated_at = ? WHERE mint = ?", now(), r.mint);
    } catch {}
  }
  for (const r of all("SELECT * FROM launches WHERE status = 'failed' AND sig IS NOT NULL AND updated_at > ?", now() - 3_600_000)) {
    try { if (await onChain(r.mint)) { markLive(r, r.sig); n++; } } catch {}
  }
  run("UPDATE launches SET status = 'failed', updated_at = ? WHERE status = 'prepared' AND created_at < ?", now(), now() - 30 * 60_000);
  await splits.reconcile().catch((e) => console.error('[split]', e.message));
  run('DELETE FROM launch_preps WHERE created_at < ?', now() - 3_600_000);
  await vanity.recycle().catch((e) => console.error('[vanity]', e.message));
  return n;
}
