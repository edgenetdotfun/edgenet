/**
 * CREATOR FEE SPLITS: a launcher can share the token's creator fee between up to 10 recipients (wallets, GitHub accounts,
 * charities) through pump.fun's own fee sharing, locked for ever at launch (lib/feeshare.mjs, lib/split.js).
 *
 * The launch and the lock are signed by the launcher's wallet in ONE prompt: in the launch transaction itself when it
 * fits, otherwise as a second transaction signed with it. The signed lock is kept and sent the moment the launch lands, and
 * sent again until it lands or expires. Until the chain shows the lock, the token page says the split is not locked yet
 * (and, until then, pump.fun pays any creator fee to the launcher, the config's only shareholder). An expired lock is
 * signed again by the launcher from the token page.
 * Payouts: anyone can press "Pay out" on the token page; pump.fun pays each recipient its share.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { all, one, run, now } from './db.mjs';
import * as sol from './sol.mjs';
import { ApiError } from './errors.mjs';
import * as split from '../lib/split.js';
import * as fs from '../lib/feeshare.mjs';
import { TOKEN_PROGRAM, WSOL, ata, ataIdempotentIx, bondingCurveAddress, creatorVaultAddress, poolAddress, decodePool, tokenAccountAmount } from '../lib/pump.mjs';

const msgHash = (tx) => createHash('sha256').update(tx.message.serialize()).digest('hex');

/* ───────────── charities: Donate.gg's directory, by id only ───────────── */

let charities = null, byId = null;
function loadCharities() {
  if (charities) return;
  charities = JSON.parse(readFileSync(new URL('../lib/charities.json', import.meta.url), 'utf8'))
    .map((c) => ({ id: c.c, name: String(c.n).replace(/\s*--+\s*/g, ', ').replace(/\s*[\u2013\u2014]\s*/g, ', '), slug: c.s, place: c.p, key: `${c.n} ${c.s}`.toLowerCase() }));
  byId = new Map(charities.map((c) => [c.id, c]));
}
const charityView = (c) => ({ id: c.id, name: c.name, place: c.place, url: c.slug ? `https://donate.gg/${c.slug}` : '' });
export function charityById(id) { loadCharities(); const c = byId.get(String(id ?? '').toLowerCase()); return c ? charityView(c) : null; }
/** Up to 8 charities whose name contains every word of `q`; names that start with it first. */
export function searchCharities(q) {
  loadCharities();
  const words = String(q ?? '').toLowerCase().replace(/[^a-z0-9 &'.-]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const first = words.join(' ');
  return charities.filter((c) => words.every((w) => c.key.includes(w)))
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(first)) - Number(a.name.toLowerCase().startsWith(first)) || a.name.length - b.name.length)
    .slice(0, 8).map(charityView);
}

/* ───────────── GitHub: a login is resolved to its permanent numeric id ───────────── */

const gh = new Map();
/** { id, login, name, avatar } or null (no such account). Cached 10 minutes; GITHUB_TOKEN (no scopes) raises GitHub's limit. */
export async function githubUser(login) {
  const l = String(login ?? '').trim().replace(/^@/, '').replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '').replace(/[/?#].*$/, '');
  if (!split.GITHUB_LOGIN.test(l) || l.includes('--')) throw new ApiError(`Not a GitHub username: ${l.slice(0, 40) || '(empty)'}`);
  const k = l.toLowerCase(), hit = gh.get(k);
  if (hit && hit.until > now()) return hit.user;
  if (gh.size > 2000) gh.clear();
  const token = process.env.GITHUB_TOKEN || '';
  let r;
  try {
    r = await fetch(`https://api.github.com/users/${encodeURIComponent(l)}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'edgenet', ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(8000) });
  } catch { throw new ApiError('GitHub could not be reached just now. Try again in a moment.', 503); }
  if (r.status === 404) { gh.set(k, { user: null, until: now() + 600_000 }); return null; }
  if (!r.ok) throw new ApiError(`GitHub could not look up ${l} just now (${r.status}). Try again in a moment.`, 503);
  const u = await r.json().catch(() => null);
  const user = Number.isSafeInteger(u?.id) && u.id > 0 && typeof u.login === 'string'
    ? { id: String(u.id), login: u.login, name: String(u.name || u.login).slice(0, 60), avatar: /^https:\/\/avatars\.githubusercontent\.com\//.test(u.avatar_url ?? '') ? u.avatar_url : '' } : null;
  gh.set(k, { user, until: now() + 600_000 });
  return user;
}

/* ───────────── a launch's recipients ───────────── */

/**
 * The form's recipients ([{ kind, id, bps }], a GitHub `id` being the username) checked and resolved, before anything is
 * pinned or built: [{ kind, id, bps, label, login? }]. `pair`: 'sol' or the pair token's mint.
 */
export async function resolveRecipients(raw, { pair }) {
  if (!Array.isArray(raw)) throw new ApiError('Add at least one recipient to the split.');
  if (raw.length > split.MAX_RECIPIENTS) throw new ApiError(`A split has at most ${split.MAX_RECIPIENTS} recipients.`);
  const out = [];
  for (const r of raw) {
    const kind = String(r?.kind ?? ''), bps = Number(r?.bps), id = String(r?.id ?? '').trim();
    if (!split.KINDS.includes(kind)) throw new ApiError('A recipient is a wallet, a GitHub account or a charity.');
    if (kind !== 'wallet' && pair !== 'sol') throw new ApiError('GitHub accounts and charities can share the fee of SOL-paired tokens. Pair with SOL, or split between wallets.');
    if (kind === 'wallet') {
      if (!sol.isAddress(id)) throw new ApiError(`Not a Solana address: ${id.slice(0, 48) || '(empty)'}`);
      out.push({ kind, id, bps, label: id });
    } else if (kind === 'github') {
      const u = await githubUser(id);
      if (!u) throw new ApiError(`There is no GitHub account called ${id.slice(0, 40)}.`);
      out.push({ kind, id: u.id, bps, label: `@${u.login}`, login: u.login });
    } else {
      const c = charityById(id);
      if (!c) throw new ApiError('Pick each charity from the list.');
      out.push({ kind, id: c.id, bps, label: c.name });
    }
  }
  // the rest (shares, duplicates, count) is the same check the browser makes: lib/split.js. A placeholder mint here: the
  // charity addresses depend on the token's address, which is picked after this.
  try { split.shareholders('11111111111111111111111111111111', out, { pair }); } catch (e) { throw new ApiError(e.message); }
  return out;
}

/** With the token's address known: each recipient's on-chain address. */
export function withAddresses(mint, recipients, pair) {
  let holders;
  try { holders = split.shareholders(mint, recipients, { pair }); } catch (e) { throw new ApiError(e.message); }
  return recipients.map((r, i) => ({ ...r, address: holders[i].address }));
}
export const holdersOf = (recipients) => recipients.map((r) => ({ address: r.address, bps: r.bps }));
export const recipientsOf = (row) => (row?.split_json ? JSON.parse(row.split_json) : null);
const quoteOf = async (row) => {
  if (!row.pair_mint) return null;
  const info = await sol.conn.getAccountInfo(new PublicKey(row.pair_mint), 'confirmed');
  return { mint: row.pair_mint, tokenProgram: (info?.owner ?? TOKEN_PROGRAM).toBase58() };
};

/* ───────────── the lock ───────────── */

/** The lock's instructions: (sharing switched on,) the curve swept, charity accounts opened, the pair account, update_fee_shares. */
export async function lockIxs({ mint, launcher, recipients, quote, configExists = true }) {
  const conn = sol.conn, l = new PublicKey(launcher), ixs = [];
  if (!configExists) ixs.push(await fs.createSharingConfigIx(conn, { mint, creator: l }));
  // fees already on the curve (the dev buy, trades before a late lock) are swept first, or pump.fun refuses the lock (6095)
  ixs.push(...(await fs.sweepCurveIxs(conn, { payer: l, mint, quote })));
  for (const r of recipients.filter((x) => x.kind === 'charity')) ixs.push(await fs.openCharityIx(conn, { creator: l, mint, charityId: r.id }));
  if (quote) ixs.push(ataIdempotentIx(l, l, new PublicKey(quote.mint), new PublicKey(quote.tokenProgram)));
  ixs.push(await fs.lockIx(conn, { mint, creator: l, holders: holdersOf(recipients), quote }));
  return ixs;
}

/** Reads the chain and records what it shows: locked as promised, locked otherwise (never expected), or not yet. */
export async function settle(row) {
  const recipients = recipientsOf(row);
  if (!recipients) return null;
  const cfg = await fs.readSharingConfig(sol.conn, row.mint);
  if (cfg?.locked) {
    const okay = fs.sameShareholders(cfg, holdersOf(recipients));
    run('UPDATE launches SET split_status = ?, split_error = ?, lock_tx = NULL, updated_at = ? WHERE mint = ?', okay ? 'locked' : 'failed', okay ? null : 'locked with other recipients', now(), row.mint);
    if (!okay) console.error(`[split] ${row.mint} is locked with other recipients than the launch asked for`);
    return okay ? 'locked' : 'failed';
  }
  return cfg ? 'pending' : 'noconfig';
}

/** Sends the launch's kept lock transaction (after the launch landed), once per call. */
export async function sendLock(row) {
  if (!row.lock_tx) return settle(row);
  const tx = sol.parseTx(row.lock_tx, 'The split');
  try {
    const sig = await sol.sendSigned(tx, 'The split', { skipPreflight: false });
    run('UPDATE launches SET lock_sig = ?, updated_at = ? WHERE mint = ?', sig, now(), row.mint);
  } catch (e) {
    const state = await settle(row);
    if (state === 'locked' || state === 'failed') return state;
    // expired or refused, and the chain shows no lock: the launcher signs it again from the token page
    if (e.stage === 'expired' || e.stage === 'refused' || e.stage === 'failed' || /blockhash/i.test(e.message)) {
      run("UPDATE launches SET split_status = 'unlocked', split_error = ?, lock_tx = NULL, updated_at = ? WHERE mint = ?", e.message.slice(0, 200), now(), row.mint);
      console.error(`[split] ${row.mint} lock not sent: ${e.message.slice(0, 160)}`);
      return 'unlocked';
    }
    return 'pending';
  }
  return settle(one('SELECT * FROM launches WHERE mint = ?', row.mint));
}

/** Called after a split launch goes live, and from reconcile for any lock still pending. */
export async function afterLive(row) {
  const r = one('SELECT * FROM launches WHERE mint = ?', row.mint);
  if (!r?.split_json || ['locked', 'failed', 'unlocked'].includes(r.split_status)) return r?.split_status ?? null;
  if (r.split_status === 'prepared') run("UPDATE launches SET split_status = 'pending' WHERE mint = ? AND split_status = 'prepared'", r.mint);
  for (let i = 0; i < 4; i++) {
    const s = await sendLock(one('SELECT * FROM launches WHERE mint = ?', r.mint));
    if (s !== 'pending') return s;
    await sol.sleep(1500);
  }
  return 'pending';
}

export async function reconcile() {
  for (const r of all("SELECT * FROM launches WHERE status = 'live' AND split_status IN ('prepared', 'pending') AND updated_at < ?", now() - 20_000)) {
    try {
      const s = await settle(r);
      if (s === 'pending' || s === 'noconfig') {
        if (r.lock_tx) await sendLock(r);
        else if (s === 'noconfig' || now() - r.updated_at > 5 * 60_000) run("UPDATE launches SET split_status = 'unlocked', updated_at = ? WHERE mint = ? AND split_status IN ('prepared', 'pending')", now(), r.mint);
      }
    } catch (e) { console.error('[split]', r.mint, e.message); }
  }
}

/* ───────────── locking again (the launcher, from the token page) ───────────── */

const relocks = new Map(); // message hash → { mint, wallet, at }
export async function prepareRelock({ mint, wallet }) {
  const row = one("SELECT * FROM launches WHERE mint = ? AND status = 'live'", String(mint || ''));
  if (!row?.split_json) throw new ApiError('This token has no split.', 404);
  if (row.launcher !== wallet) throw new ApiError('Only the wallet that launched this token can lock its split.', 403);
  const state = await settle(row);
  if (state === 'locked') throw new ApiError('The split is already locked.', 409);
  if (state === 'failed') throw new ApiError('This token was locked with other recipients and cannot be changed.', 409);
  const recipients = recipientsOf(row), quote = await quoteOf(row);
  const built = await sol.v0(new PublicKey(wallet), [...sol.budget(250_000 + 40_000 * recipients.length), ...(await lockIxs({ mint: row.mint, launcher: wallet, recipients, quote, configExists: state !== 'noconfig' }))]);
  const sim = await sol.conn.simulateTransaction(built.tx, { sigVerify: false, replaceRecentBlockhash: true });
  if (sim.value.err) {
    console.error(`[split] relock simulation failed for ${row.mint}: ${JSON.stringify(sim.value.err)} ${(sim.value.logs || []).slice(-3).join(' | ').slice(0, 300)}`);
    throw new ApiError(`The lock would be refused on chain (${JSON.stringify(sim.value.err).slice(0, 120)}). Nothing was sent.`, 400);
  }
  for (const [h, p] of relocks) if (now() - p.at > 180_000) relocks.delete(h);
  relocks.set(msgHash(built.tx), { mint: row.mint, wallet, at: now() });
  return { transaction: sol.b64(built.tx), recipients: recipients.map(({ kind, id, bps }) => ({ kind, id, bps })), pair: row.pair_mint || 'sol', createsConfig: state === 'noconfig' };
}
export async function submitRelock({ mint, wallet, transaction }) {
  const tx = sol.parseTx(transaction, 'The split');
  const p = relocks.get(msgHash(tx));
  if (!p || p.mint !== mint || p.wallet !== wallet) throw new ApiError('Not a lock prepared here, or it expired. Press lock again.', 400);
  relocks.delete(msgHash(tx));
  const sig = await sol.sendSigned(tx, 'The split');
  run("UPDATE launches SET split_status = 'pending', lock_sig = ?, split_error = NULL, updated_at = ? WHERE mint = ?", sig, now(), mint);
  for (let i = 0; i < 5; i++) { const s = await settle(one('SELECT * FROM launches WHERE mint = ?', mint)); if (s === 'locked' || s === 'failed') return { sig, status: s }; await sol.sleep(1200); }
  return { sig, status: 'pending' };
}

/* ───────────── payouts: anyone can pay a split token's recipients ───────────── */

const curveFeeWaiting = (d) => (d && d.length >= 133 ? d.readBigUInt64LE(125) : 0n);
const poolFeeWaiting = (d) => (d && d.length >= 287 ? d.readBigUInt64LE(279) : 0n);
let rent0 = null;
const amountOf = (info) => (info && info.data.length >= 72 ? tokenAccountAmount(info.data) : 0n);

/** What waits for a locked split token's recipients, everywhere pump.fun keeps it. */
export async function readPayout(row) {
  const recipients = recipientsOf(row), quote = await quoteOf(row);
  const m = new PublicKey(row.mint), cfg = fs.sharingConfigAddress(m), vault = creatorVaultAddress(cfg), auth = fs.ammCreatorVaultAuthority(cfg);
  const Q = quote ? new PublicKey(quote.mint) : WSOL, prog = quote ? new PublicKey(quote.tokenProgram) : TOKEN_PROGRAM, pool = poolAddress(m, 0, Q);
  const gh = recipients.filter((r) => r.kind === 'github');
  const keys = [quote ? ata(vault, Q, prog) : vault, ata(auth, Q, prog), bondingCurveAddress(m), pool, ...gh.map((r) => new PublicKey(r.address))];
  const infos = await sol.conn.getMultipleAccountsInfo(keys, 'confirmed');
  rent0 ??= BigInt(await sol.conn.getMinimumBalanceForRentExemption(0));
  const vaultNow = quote ? amountOf(infos[0]) : (infos[0] ? BigInt(infos[0].lamports) - rent0 : 0n);
  const graduated = Boolean(infos[3] && infos[3].data.length >= 200);
  const state = {
    quote, vault: vaultNow > 0n ? vaultNow : 0n, ammVault: amountOf(infos[1]), curveFee: curveFeeWaiting(infos[2]?.data),
    poolFee: graduated ? poolFeeWaiting(infos[3].data) : 0n, pool: pool.toBase58(), poolQuote: graduated ? decodePool(infos[3].data).pool_quote_token_account.toBase58() : null,
    holders: holdersOf(recipients),
    // a GitHub fee account is open once the fee program owns it (before that, a payout still lands there as plain SOL)
    recipients: recipients.map((r) => (r.kind === 'github' ? { ...r, opened: infos[4 + gh.indexOf(r)]?.owner.toBase58() === split.PFEE } : r)),
  };
  state.waiting = state.vault + state.ammVault + state.curveFee + state.poolFee;
  return state;
}

// below this (0.0001 SOL; 0.1 of a 6-decimal pair token) a payout is mostly rounding dust and costs more than it pays
const PAYOUT_MIN = 100_000n;
const payouts = new Map();
export async function preparePayout({ mint, wallet }) {
  if (!sol.isAddress(wallet)) throw new ApiError('Connect a wallet to pay out.', 401);
  const row = one("SELECT * FROM launches WHERE mint = ? AND status = 'live'", String(mint || ''));
  if (!row?.split_json) throw new ApiError('This token has no split.', 404);
  if ((await settle(row)) !== 'locked') throw new ApiError('The split is not locked yet, so there is nothing to pay out.', 409);
  const state = await readPayout(row);
  if (state.waiting < PAYOUT_MIN) throw new ApiError('Nothing is waiting to be paid out yet.', 409);
  const ixs = await fs.payoutIxs(sol.conn, { payer: new PublicKey(wallet), mint: row.mint, state });
  const built = await sol.v0(new PublicKey(wallet), [...sol.budget(300_000 + 60_000 * state.holders.length), ...ixs]);
  const sim = await sol.conn.simulateTransaction(built.tx, { sigVerify: false, replaceRecentBlockhash: true });
  if (sim.value.err) {
    const why = JSON.stringify(sim.value.err), logs = (sim.value.logs || []).join(' ');
    console.error(`[split] payout simulation failed for ${row.mint}: ${why} ${(sim.value.logs || []).slice(-3).join(' | ').slice(0, 300)}`);
    throw new ApiError(/insufficient lamports|InsufficientFunds/i.test(why + logs) ? 'Your wallet needs a little SOL to pay the transaction fee.'
      : /minimum|Minimum|too small|TooSmall/i.test(logs) ? 'Too little has built up to pay out yet. Try again later.' : `This payout would be refused on chain (${why.slice(0, 120)}). Nothing was sent.`, 400);
  }
  for (const [h, p] of payouts) if (now() - p.at > 180_000) payouts.delete(h);
  payouts.set(msgHash(built.tx), { mint: row.mint, wallet, at: now() });
  return { transaction: sol.b64(built.tx), waiting: String(state.waiting) };
}
export async function submitPayout({ mint, wallet, transaction }) {
  const tx = sol.parseTx(transaction, 'The payout');
  const p = payouts.get(msgHash(tx));
  if (!p || p.mint !== mint || p.wallet !== wallet) throw new ApiError('Not a payout prepared here, or it expired. Press pay out again.', 400);
  payouts.delete(msgHash(tx));
  const sig = await sol.sendSigned(tx, 'The payout');
  console.log(`[split] ${mint} paid out by ${wallet}: ${sig}`);
  return { sig, url: `${sol.EXPLORER}/tx/${sig}` };
}

/** The split as the token page shows it. */
export async function view(row) {
  const recipients = recipientsOf(row);
  if (!recipients) return null;
  let waiting = null, decimals = row.pair_mint ? null : 9;
  // not final yet: what the chain says now (one account read)
  if (!['locked', 'failed'].includes(row.split_status)) {
    const s = await settle(row).catch(() => null);
    if (s === 'locked' || s === 'failed') row = one('SELECT * FROM launches WHERE mint = ?', row.mint);
  }
  if (row.split_status === 'locked') {
    try {
      const s = await readPayout(row);
      waiting = String(s.waiting);
      if (row.pair_mint) { const info = await sol.conn.getAccountInfo(new PublicKey(row.pair_mint), 'confirmed'); decimals = info ? info.data[44] : 6; }
    } catch { waiting = null; }
  }
  return {
    status: row.split_status, config: fs.sharingConfigAddress(row.mint).toBase58(), waiting, payable: waiting != null && BigInt(waiting) >= PAYOUT_MIN, decimals, symbol: row.pair_mint ? row.pair_symbol || 'pair' : 'SOL',
    recipients: recipients.map((r) => ({ kind: r.kind, label: r.label, bps: r.bps, address: r.address,
      url: r.kind === 'wallet' ? `https://solscan.io/account/${r.address}` : r.kind === 'github' ? `https://github.com/${encodeURIComponent(r.login || '')}` : charityById(r.id)?.url || '' })),
  };
}
