/**
 * Launching stays CLOSED until the official first coin lands: wallet OFFICIAL_WALLET may launch
 * while closed (through this site, or straight on pump.fun), and the moment a pump.fun create SIGNED by it confirms,
 * that coin becomes the official coin, it takes the first place in the painting line, and launching opens. The watcher
 * then stops (no reads once live).
 * A wallet watcher must check the wallet SIGNED the create: an address index also lists mere mentions.
 * pump.fun-site creates are VERSION-1 transactions, which @solana/web3.js 1.98.4 cannot read: raw RPC, version 1.
 * Only creates after the watcher was armed count (kv officialSinceSlot, a SLOT: block times can lag the wall clock, a
 *  time cutoff skipped a real create in tests): an old coin of the wallet never opens launching.
 */
import bs58 from 'bs58';
import { env, num } from './env.mjs';
import { one, run, now, getKv, setKv } from './db.mjs';
import * as sol from './sol.mjs';
import * as images from './images.mjs';
import { PUMP } from '../lib/pump.mjs';
import { markLive, onLive, OFFICIAL_WALLET, OFFICIAL_COIN, isOfficialCoin } from './launch.mjs';
import * as vanity from './vanity.mjs';

export { OFFICIAL_WALLET };
const DISC = { create: [24, 30, 200, 40, 5, 28, 7, 119], create_v2: [214, 144, 76, 236, 95, 139, 49, 180] };

const rpc = (method, params) => sol.conn._rpcRequest(method, params).then((r) => { if (r.error) throw new Error(`${method}: ${r.error.message}`); return r.result; });

/** name, symbol, uri (and is_holder_reward for create_v2) from a pump.fun create instruction's data, or null. */
export function parseCreate(data) {
  const kind = Object.keys(DISC).find((k) => DISC[k].every((b, i) => data[i] === b));
  if (!kind) return null;
  let o = 8;
  const str = () => { const n = data.readUInt32LE(o); o += 4; const s = data.subarray(o, o + n).toString('utf8'); o += n; return s; };
  try {
    const name = str(), symbol = str(), uri = str();
    o += 32; // creator
    let holderRewards = false;
    if (kind === 'create_v2') { o += 1 + 1 + 8; holderRewards = data[o] === 1; } // is_mayhem_mode, is_cashback_enabled, creator_fee_bps, is_holder_reward
    return { kind, name, symbol, uri, holderRewards };
  } catch { return null; }
}

/** The coin a transaction created, if it is a successful pump.fun create SIGNED by `wallet`. */
export function createdBy(tx, wallet) {
  if (!tx || tx.meta?.err) return null;
  const msg = tx.transaction.message;
  const keys = [...msg.accountKeys, ...(tx.meta?.loadedAddresses?.writable || []), ...(tx.meta?.loadedAddresses?.readonly || [])];
  const signers = keys.slice(0, msg.header.numRequiredSignatures);
  if (!signers.includes(wallet)) return null;
  for (const ix of msg.instructions) {
    if (keys[ix.programIdIndex] !== PUMP.toBase58()) continue;
    const c = parseCreate(Buffer.from(bs58.decode(ix.data)));
    if (c) return { mint: keys[ix.accounts[0]], ...c };
  }
  return null;
}

async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

/** The official coin landed: it is THE coin (first in the painting line) and launching opens. */
let going = null;
export async function goLive(c, sig) {
  if (getKv('official', null)) return;
  if (going) return going; // the site's submit and the watcher can see the same create: one go-live
  going = goLiveOnce(c, sig).finally(() => { going = null; });
  return going;
}
async function goLiveOnce(c, sig) {
  let row = one('SELECT * FROM launches WHERE mint = ?', c.mint);
  if (!row) {
    // launched straight on pump.fun: listed from the chain (its metadata JSON gives the logo to paint)
    let image = null, description = '', socials = {};
    for (let i = 0; i < 3 && !image; i++) {
      try {
        const meta = await fetchJson(c.uri);
        description = String(meta.description || '').slice(0, 1000);
        socials = { twitter: meta.twitter || null, telegram: meta.telegram || null, website: meta.website || null };
        image = await images.cacheImage(meta.image);
      } catch (e) { console.error('[official] metadata', e.message); }
      if (!image) await sol.sleep(3000);
    }
    run(`INSERT INTO launches (mint, launcher, name, symbol, description, image, metadata_uri, socials_json, holder_rewards, status, sig, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?)`, c.mint, OFFICIAL_WALLET, c.name.slice(0, 64), c.symbol.slice(0, 16), description, image, c.uri, JSON.stringify(socials), c.holderRewards ? 1 : 0, sig, now(), now());
    row = one('SELECT * FROM launches WHERE mint = ?', c.mint);
  }
  if (row.status !== 'live') markLive(row, sig);
  setKv('official', { mint: c.mint, symbol: c.symbol, sig, at: now() });
  vanity.retirePinned(OFFICIAL_WALLET); // launched elsewhere: the promised CA is never handed to anyone
  setKv('launchOpen', true);
  setKv('launchAllow', (getKv('launchAllow', []) || []).filter((w) => w !== OFFICIAL_WALLET));
  console.log(`[official] $${c.symbol} ${c.mint} created by ${OFFICIAL_WALLET} (${sig}): official, launching OPEN`);
  import('./pairs.mjs').then((p) => p.kick()).catch(() => {}); // dev buys against $EDGE: its lookup table, now
}

let timer = null, busy = false;
// signatures already read and found not to be the create: each transaction is fetched once, not on every poll
const seen = new Set();
/** One look at the wallet's newest transactions. Returns the coin when it went live. */
export async function check() {
  if (getKv('official', null)) return null;
  const sinceSlot = getKv('officialSinceSlot', 0);
  const sigs = await rpc('getSignaturesForAddress', [OFFICIAL_WALLET, { limit: 25, commitment: 'confirmed' }]);
  for (const s of sigs.reverse()) {
    if (s.err || seen.has(s.signature) || s.slot < sinceSlot) continue;
    const tx = await rpc('getTransaction', [s.signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }]);
    const c = createdBy(tx, OFFICIAL_WALLET);
    // only $EDGE "Edgenet" is the official coin: another coin of this wallet (a test) never opens launching
    if (c && !isOfficialCoin(c)) console.log(`[official] ${OFFICIAL_WALLET} created $${c.symbol} ${c.mint}: not $${OFFICIAL_COIN.symbol} ${OFFICIAL_COIN.name}, ignored`);
    if (c && isOfficialCoin(c)) { await goLive(c, s.signature); return c; }
    if (tx) seen.add(s.signature); // not found yet (null) is asked again next poll
  }
  return null;
}

export function start() {
  if (getKv('official', null) || env('OFFICIAL_WATCH', '1') !== '1') return;
  const arm = async () => { if (!getKv('officialSinceSlot', 0)) setKv('officialSinceSlot', Math.max(0, (await rpc('getSlot', [{ commitment: 'confirmed' }])) - 150)); };
  const allow = new Set(getKv('launchAllow', []) || []);
  if (!allow.has(OFFICIAL_WALLET)) { allow.add(OFFICIAL_WALLET); setKv('launchAllow', [...allow]); }
  if (getKv('launchOpen', false)) { setKv('launchOpen', false); console.log('[official] launching CLOSED until the official coin lands'); }
  // a launch through this site opens everything the moment it is live (no polling wait)
  onLive.push((row, sig) => {
    if (row.launcher !== OFFICIAL_WALLET || getKv('official', null) || !isOfficialCoin(row)) return;
    return goLive({ mint: row.mint, symbol: row.symbol, name: row.name, uri: row.metadata_uri, holderRewards: Boolean(row.holder_rewards) }, sig).then(() => { clearInterval(timer); timer = null; });
  });
  console.log(`[official] watching ${OFFICIAL_WALLET} for its $${OFFICIAL_COIN.symbol} (${OFFICIAL_COIN.name}) create; launching closed until then`);
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await arm(); if (await check()) { clearInterval(timer); timer = null; } } catch (e) { console.error('[official]', e.message); } finally { busy = false; }
  };
  timer = setInterval(tick, num('OFFICIAL_POLL_MS', 5000));
  tick();
}
