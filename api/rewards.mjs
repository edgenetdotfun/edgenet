/**
 * CREATOR REWARDS CLAIM: a launcher who picked "Deployer" rewards claims the creator fees of
 * their tokens here, from the wallet menu, instead of on pump.fun.
 *
 * The wallet itself signs and pays: the server only builds the transaction, binds it by message hash, and relays the
 * signed copy (it never holds a key and never relays a transaction it did not build). Per currency:
 *   SOL     sweep what pump.fun keeps on each curve / PumpSwap pool, move
 *           PumpSwap's creator vault into pump.fun's, collect_creator_fee → the wallet, as SOL.
 *   token Q (tokens paired with $EDGE, USDC or any other token: their fees accrue IN Q) sweep in Q, collect_coin_creator_fee
 *           (PumpSwap), collect_creator_fee_v2 (curve) → the wallet's own Q account.
 * pump.fun's creator vault is per WALLET, not per token: a claim also collects fees of the wallet's other pump.fun
 *    tokens in that currency. Said in the menu.
 */
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { all } from './db.mjs';
import * as sol from './sol.mjs';
import { ApiError } from './errors.mjs';
import {
  PUMP_AMM, TOKEN_PROGRAM, TOKEN_2022, WSOL, ata, programs, globalAddress, bondingCurveAddress, creatorVaultAddress, poolAddress,
  decodePool, tokenAccountAmount, ataIdempotentIx,
} from '../lib/pump.mjs';

const AMM_GLOBAL_CONFIG = new PublicKey('ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw');
const ammAuth = (creator) => PublicKey.findProgramAddressSync([Buffer.from('creator_vault'), creator.toBuffer()], PUMP_AMM)[0];
const curveFeeWaiting = (d) => (d && d.length >= 133 ? d.readBigUInt64LE(125) : 0n);
const poolFeeWaiting = (d) => (d && d.length >= 287 ? d.readBigUInt64LE(279) : 0n);
const amountOf = (info) => (info && info.data.length >= 72 ? tokenAccountAmount(info.data) : 0n);
const MAX_SWEEPS = 4; // per transaction: more tokens are swept by the next claim
const msgHash = (tx) => createHash('sha256').update(tx.message.serialize()).digest('hex');
let rent0 = null;
const vaultRent = async () => (rent0 ??= BigInt(await sol.conn.getMinimumBalanceForRentExemption(0)));

/** The wallet's deployer-rewards tokens launched here (a split token's fee belongs to its recipients: not claimable here). */
function coinsOf(wallet) {
  return all(`SELECT mint, symbol, name, image, pair_mint, pair_symbol FROM launches
    WHERE launcher = ? AND status = 'live' AND holder_rewards = 0 AND split_json IS NULL ORDER BY live_at DESC`, wallet);
}

/** Everything waiting for `wallet`, grouped by the currency it is paid in. */
export async function state(wallet) {
  if (!sol.isAddress(wallet)) throw new ApiError('Connect a wallet');
  const w = new PublicKey(wallet), coins = coinsOf(wallet);
  if (!coins.length) return { wallet, tokens: 0, groups: [] };
  const groups = new Map();
  for (const c of coins) {
    const key = c.pair_mint || 'sol';
    if (!groups.has(key)) groups.set(key, { key, symbol: c.pair_mint ? c.pair_symbol || c.pair_mint.slice(0, 4) : 'SOL', coins: [] });
    groups.get(key).coins.push(c);
  }
  const qMints = [...groups.keys()].filter((k) => k !== 'sol');
  const mintInfos = qMints.length ? await sol.conn.getMultipleAccountsInfo(qMints.map((k) => new PublicKey(k)), 'confirmed') : [];
  qMints.forEach((k, i) => {
    const g = groups.get(k), info = mintInfos[i];
    g.quote = new PublicKey(k);
    g.program = info?.owner ?? TOKEN_PROGRAM;
    g.decimals = info ? info.data[44] : 6;
  });
  const sg = groups.get('sol');
  if (sg) Object.assign(sg, { quote: WSOL, program: TOKEN_PROGRAM, decimals: 9 });

  // one batched read: per group its two vaults, per token its curve and canonical PumpSwap pool
  const vault = creatorVaultAddress(w), auth = ammAuth(w);
  const keys = [];
  for (const g of groups.values()) {
    g.at = keys.length;
    keys.push(g.key === 'sol' ? vault : ata(vault, g.quote, g.program), ata(auth, g.quote, g.program));
    for (const c of g.coins) { const m = new PublicKey(c.mint); c.at = keys.length; keys.push(bondingCurveAddress(m), poolAddress(m, 0, g.quote)); }
  }
  const infos = [];
  for (let i = 0; i < keys.length; i += 100) infos.push(...(await sol.conn.getMultipleAccountsInfo(keys.slice(i, i + 100), 'confirmed')));
  const rent = await vaultRent();
  for (const g of groups.values()) {
    const v = infos[g.at];
    g.vault = g.key === 'sol' ? (v ? BigInt(v.lamports) - rent : 0n) : amountOf(v);
    if (g.vault < 0n) g.vault = 0n;
    g.ammVault = amountOf(infos[g.at + 1]);
    g.waiting = g.vault + g.ammVault;
    for (const c of g.coins) {
      const curve = infos[c.at], pool = infos[c.at + 1];
      c.curveFee = curveFeeWaiting(curve?.data);
      c.graduated = Boolean(pool && pool.data.length >= 200);
      c.poolFee = c.graduated ? poolFeeWaiting(pool.data) : 0n;
      c.poolQuote = c.graduated ? decodePool(pool.data).pool_quote_token_account : null;
      c.pool = poolAddress(new PublicKey(c.mint), 0, g.quote);
      g.waiting += c.curveFee + c.poolFee;
    }
  }
  return {
    wallet,
    tokens: coins.length,
    groups: [...groups.values()].map((g) => ({
      key: g.key, symbol: g.symbol, decimals: g.decimals, waiting: String(g.waiting),
      tokens: g.coins.map((c) => ({ mint: c.mint, symbol: c.symbol, image: c.image })),
      _g: g,
    })),
  };
}
export const view = (s) => ({ ...s, groups: s.groups.map(({ _g, ...rest }) => rest) });

const prepared = new Map(); // message hash → { wallet, key, at }
const PREPARED_MS = 180_000;

/** The unsigned claim transaction for one currency of `wallet`. */
export async function prepare(wallet, key) {
  const s = await state(wallet);
  const G = s.groups.find((x) => x.key === String(key || 'sol'));
  if (!G) throw new ApiError('Nothing to claim in that currency.', 404);
  const g = G._g;
  if (g.waiting <= 0n) throw new ApiError('Nothing is waiting to be claimed yet.', 409);
  const w = new PublicKey(wallet), vault = creatorVaultAddress(w), auth = ammAuth(w), { pump, amm } = programs(sol.conn);
  const Q = g.quote, prog = g.program, isSol = g.key === 'sol';
  const ixs = [...sol.budget(isSol ? 250_000 : 350_000)];
  let sweeps = 0, ammMoved = g.ammVault > 0n, curveMoved = g.vault > 0n, amount = g.vault + g.ammVault; // what this tx moves
  if (!isSol) ixs.push(ataIdempotentIx(w, w, Q, prog)); // the wallet's own account for Q
  for (const c of g.coins) {
    if (sweeps >= MAX_SWEEPS) break;
    const m = new PublicKey(c.mint), curve = bondingCurveAddress(m);
    if (c.curveFee > 0n) {
      if (!isSol) ixs.push(ataIdempotentIx(w, vault, Q, prog));
      ixs.push(await pump.methods.sweepCreatorFee().accountsPartial({ payer: w, global: globalAddress(), baseMint: m, quoteMint: Q, quoteTokenProgram: prog, bondingCurve: curve,
        associatedQuoteBondingCurve: ata(curve, Q, prog), recipient: vault, associatedQuoteRecipient: ata(vault, Q, prog) }).instruction());
      sweeps++; curveMoved = true; amount += c.curveFee;
    }
    if (c.poolFee > 0n && sweeps < MAX_SWEEPS) {
      ixs.push(ataIdempotentIx(w, auth, Q, prog), await amm.methods.sweepCreatorFee().accountsPartial({ payer: w, globalConfig: AMM_GLOBAL_CONFIG, pool: c.pool, quoteMint: Q, quoteTokenProgram: prog,
        poolQuoteTokenAccount: c.poolQuote, recipient: auth, recipientTokenAccount: ata(auth, Q, prog) }).instruction());
      sweeps++; ammMoved = true; amount += c.poolFee;
    }
  }
  if (isSol) {
    // PumpSwap's WSOL vault → pump.fun's creator vault, then everything out as SOL
    if (ammMoved) {
      ixs.push(ataIdempotentIx(w, auth, WSOL, TOKEN_PROGRAM), await amm.methods.transferCreatorFeesToPump().accountsPartial({ wsolMint: WSOL, tokenProgram: TOKEN_PROGRAM, coinCreator: w, pumpCreatorVault: vault }).instruction());
    }
    ixs.push(await pump.methods.collectCreatorFee().accountsPartial({ creator: w, creatorVault: vault }).instruction());
  } else {
    if (ammMoved) ixs.push(await amm.methods.collectCoinCreatorFee().accountsPartial({ quoteMint: Q, quoteTokenProgram: prog, coinCreator: w, coinCreatorVaultAuthority: auth, coinCreatorVaultAta: ata(auth, Q, prog), coinCreatorTokenAccount: ata(w, Q, prog) }).instruction());
    if (curveMoved) ixs.push(await pump.methods.collectCreatorFeeV2().accountsPartial({ creator: w, creatorTokenAccount: ata(w, Q, prog), creatorVault: vault, creatorVaultTokenAccount: ata(vault, Q, prog), quoteMint: Q, quoteTokenProgram: prog }).instruction());
  }
  const built = await sol.v0(w, ixs);
  const sim = await sol.conn.simulateTransaction(built.tx, { sigVerify: false, replaceRecentBlockhash: true });
  if (sim.value.err) {
    const why = JSON.stringify(sim.value.err), logs = (sim.value.logs || []).join(' ');
    console.error(`[rewards] claim simulation failed for ${wallet} ${g.key}: ${why} ${(sim.value.logs || []).slice(-3).join(' | ').slice(0, 300)}`);
    throw new ApiError(/insufficient lamports|InsufficientFunds/i.test(why + logs) ? 'Your wallet needs a little SOL to pay the transaction fee.' : `This claim would be refused on chain (${why.slice(0, 120)}). Nothing was sent.`, 400);
  }
  const t = Date.now();
  for (const [h, p] of prepared) if (t - p.at > PREPARED_MS) prepared.delete(h);
  prepared.set(msgHash(built.tx), { wallet, key: g.key, at: t });
  const more = g.coins.filter((c) => c.curveFee > 0n || c.poolFee > 0n).length > MAX_SWEEPS;
  return { transaction: sol.b64(built.tx), key: g.key, symbol: g.symbol, decimals: g.decimals, waiting: String(g.waiting), amount: String(amount), more };
}

/** Relays the wallet's signed claim: only a transaction this server prepared for that wallet, once. */
export async function submit({ wallet, transaction }) {
  const tx = sol.parseTx(transaction, 'The claim');
  const p = prepared.get(msgHash(tx));
  if (!p || p.wallet !== wallet || Date.now() - p.at > PREPARED_MS) throw new ApiError('Not a claim prepared here, or it expired. Claim again.', 400);
  if (tx.message.staticAccountKeys[0].toBase58() !== wallet || !tx.signatures[0] || tx.signatures[0].every((b) => b === 0)) throw new ApiError('Not signed by the wallet', 400);
  prepared.delete(msgHash(tx));
  const sig = await sol.sendSigned(tx, 'The claim');
  console.log(`[rewards] ${wallet} claimed ${p.key}: ${sig}`);
  return { sig, url: `${sol.EXPLORER}/tx/${sig}` };
}
