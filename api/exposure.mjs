/**
 * QUANTUM EXPOSURE CHECK + QUANTUM CLAIM.
 * On Solana an address IS its ed25519 public key, so every wallet's key is public: a large enough quantum computer
 * (Shor's algorithm) could derive the private key from the address alone. This reads what a wallet holds (one Solana
 * read, cached) and prices it, so the page can say what is exposed.
 * A CLAIM puts the wallet's answer on record: its holdings at one slot (pq_snapshots, Merkle root lib/records.js) and a
 * statement naming its Quantum ID key, signed by the wallet (ed25519) and by that key (ML-DSA-44) in one Edgenet
 * transaction (api/social.mjs kind 'claim'), then logged and anchored on mainnet like every record.
 */
import { PublicKey } from '@solana/web3.js';
import { env } from './env.mjs';
import { all, one, run, now } from './db.mjs';
import { ApiError } from './errors.mjs';
import * as sol from './sol.mjs';
import { holdersRoot, sortHolders, WSOL } from '../lib/records.js';

const PUBLIC_URL = env('PUBLIC_URL', 'https://edgenet.fun');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const MAX_PRICED = 90; // DexScreener takes 30 tokens a call
const log = (m) => console.log(`[exposure] ${m}`);

/** Every token the wallet holds (balance > 0) and its SOL, at one slot. Shared for two minutes per wallet. */
const holdingsOf = sol.sharedMap(async (wallet) => {
  const owner = new PublicKey(wallet);
  const [lamports, a, b] = await Promise.all([
    sol.conn.getBalanceAndContext(owner, 'confirmed'),
    sol.conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN }, 'confirmed'),
    sol.conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022 }, 'confirmed'),
  ]);
  const byMint = new Map();
  for (const { account } of [...a.value, ...b.value]) {
    const info = account.data?.parsed?.info;
    const amt = info?.tokenAmount;
    if (!amt || amt.amount === '0') continue;
    const cur = byMint.get(info.mint);
    byMint.set(info.mint, { mint: info.mint, raw: (BigInt(cur?.raw ?? 0) + BigInt(amt.amount)).toString(), decimals: amt.decimals });
  }
  return { slot: Math.min(lamports.context.slot, a.context.slot, b.context.slot), lamports: String(lamports.value), tokens: [...byMint.values()] };
}, 120_000, 500);

const prices = new Map(); // mint → { at, usd, symbol, name, image }
async function priceAll(mints) {
  const want = mints.filter((m) => !(prices.get(m)?.at > now() - 300_000)).slice(0, MAX_PRICED);
  for (let i = 0; i < want.length; i += 30) {
    const chunk = want.slice(i, i + 30);
    try {
      const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${chunk.join(',')}`, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`dexscreener ${r.status}`);
      const best = new Map();
      for (const p of await r.json()) {
        const m = p.baseToken?.address;
        if (!chunk.includes(m) || !p.priceUsd) continue;
        if ((p.liquidity?.usd ?? 0) >= (best.get(m)?.liquidity?.usd ?? -1)) best.set(m, p);
      }
      for (const m of chunk) {
        const p = best.get(m);
        prices.set(m, { at: now(), usd: p ? Number(p.priceUsd) : null, symbol: p?.baseToken?.symbol ?? null, name: p?.baseToken?.name ?? null, image: p?.info?.imageUrl ?? null });
      }
    } catch (e) { log(e.message); break; }
  }
  if (prices.size > 20_000) prices.clear();
}

/** What a wallet has exposed: SOL and every token, priced where a market exists. */
export async function check(wallet) {
  if (!sol.isKey(wallet)) throw new ApiError('Not a Solana wallet address', 400);
  let h;
  try { h = await holdingsOf(wallet); } catch (e) { log(e.message); throw new ApiError('Solana did not answer, try again in a moment', 502); }
  await priceAll(h.tokens.map((t) => t.mint));
  const here = new Map(all("SELECT mint, symbol, name, image FROM launches WHERE status = 'live'").map((r) => [r.mint, r]));
  const solUsd = await sol.solUsd().catch(() => null);
  const tokens = h.tokens.map((t) => {
    const p = prices.get(t.mint), l = here.get(t.mint);
    const ui = Number(t.raw) / 10 ** t.decimals;
    return { mint: t.mint, raw: t.raw, decimals: t.decimals, amount: ui, symbol: l?.symbol ?? p?.symbol ?? null, name: l?.name ?? p?.name ?? null,
      image: l?.image ?? p?.image ?? null, here: Boolean(l), priceUsd: p?.usd ?? null, valueUsd: p?.usd != null ? ui * p.usd : null };
  }).sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
  const solValue = solUsd ? (Number(h.lamports) / 1e9) * solUsd : null;
  const priced = tokens.filter((t) => t.valueUsd != null);
  return {
    wallet, slot: h.slot, lamports: h.lamports, solUsd, solValueUsd: solValue, tokens, tokenCount: tokens.length,
    pricedCount: priced.length, totalUsd: (solValue ?? 0) + priced.reduce((s, t) => s + t.valueUsd, 0),
    claims: claimsOf(wallet),
  };
}

/** Step 1 of a claim: the holdings at one slot, kept so the claim memo can name their root and list. */
export async function snapshot(wallet) {
  if (!sol.isKey(wallet)) throw new ApiError('Connect a wallet first', 400);
  if (!one('SELECT 1 x FROM pq_ids WHERE wallet = ?', wallet)) throw new ApiError('Create your Quantum ID first', 409);
  let h;
  try { h = await holdingsOf(wallet); } catch (e) { log(e.message); throw new ApiError('Solana did not answer, try again in a moment', 502); }
  // SOL = native lamports plus wrapped SOL, as one entry under the wrapped SOL mint
  const lamports = (BigInt(h.lamports) + BigInt(h.tokens.find((t) => t.mint === WSOL)?.raw ?? 0)).toString();
  const list = sortHolders([[WSOL, lamports], ...h.tokens.filter((t) => t.mint !== WSOL).map((t) => [t.mint, t.raw])].filter(([, a]) => a !== '0'));
  const root = holdersRoot(list);
  const id = Number(run('INSERT INTO pq_snapshots (wallet, slot, lamports, data, root, created_at) VALUES (?, ?, ?, ?, ?, ?)', wallet, h.slot, lamports, JSON.stringify(list), root, now()).lastInsertRowid);
  return { id, slot: h.slot, lamports, tokens: h.tokens.filter((t) => t.mint !== WSOL).length, root, listUrl: listUrl(id) };
}
export const listUrl = (id) => `${PUBLIC_URL}/api/claim/${id}`;
export const snapshotRow = (id) => one('SELECT * FROM pq_snapshots WHERE id = ?', Number(id));

/** A claim's holdings, for anyone to recompute its root, and the Edgenet record that commits to it. */
export function claimView(id) {
  const s = snapshotRow(id);
  if (!s) return null;
  const p = one("SELECT * FROM pq_posts WHERE kind = 'claim' AND status IN ('sent', 'done') AND json_extract(data, '$.snapshot') = ? ORDER BY id DESC LIMIT 1", s.id);
  return { id: s.id, wallet: s.wallet, slot: s.slot, lamports: s.lamports, root: s.root, holdings: JSON.parse(s.data),
    claim: p ? { tx: p.tx, txUrl: p.tx ? `/tx/${p.tx}` : null, slot: p.slot, status: p.status, address: p.address, memo: p.memo, at: p.done_at || p.created_at } : null };
}
export function claimsOf(wallet) {
  return all("SELECT * FROM pq_posts WHERE kind = 'claim' AND wallet = ? AND status IN ('sent', 'done') AND hidden = 0 ORDER BY id DESC LIMIT 10", wallet).map((p) => ({
    id: JSON.parse(p.data || '{}').snapshot, tx: p.tx, txUrl: p.tx ? `/tx/${p.tx}` : null, slot: p.slot, status: p.status, address: p.address, memo: p.memo, at: p.done_at || p.created_at,
  }));
}
