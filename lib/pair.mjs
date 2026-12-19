/**
 * Tokens paired with $EDGE. Proven on mainnet clones on both sides of a pair's graduation.
 *
 * pump.fun lets a new coin trade against a pump coin Q (CREATE_WITH_PUMP_COIN_QUOTE): Q may still be on its curve, or on
 * its PumpSwap pool. The ONE refused window is a Q whose curve completed and whose pool does not exist yet (6107).
 * The launcher's dev buy is pump.fun's own multi_hop_swap, SOL → Q → coin, in the SAME transaction as the create:
 * nothing lands between the creation and that buy, and the launcher never needs to hold Q.
 */
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import BN from 'bn.js';
import {
  PUMP, PUMP_AMM, PFEE, TOKEN_PROGRAM, TOKEN_2022, WSOL, USDC, pda, ata, ataIdempotentIx, bondingCurveAddress, poolAddress,
  decodeBondingCurve, decodePool, tokenAccountAmount, poolVirtualQuote, programs, globalAddress, pumpCoder,
} from './pump.mjs';

const isSolOrUsdc = (k) => !k || k.equals(PublicKey.default) || k.equals(WSOL) || k.equals(USDC);
const big = (x) => BigInt(x.toString());

/** pump.fun's quote-control list (its own custom pairs), base58 mints. */
export async function readQuoteControl(connection) {
  const info = await connection.getAccountInfo(pda([Buffer.from('quote-control')]));
  if (!info) return [];
  return pumpCoder.accounts.decode('QuoteControl', info.data).mints.map((x) => x.mint.toBase58());
}

/**
 * Whether token Q can be a coin's pair right now, and every account a launch against it needs. Never throws for a bad Q:
 * { ok: false, code, reason }. code 'pair-wait' = try again in a few minutes (Q between its curve and its pool).
 * Kinds: 'listed' (pump.fun's list), 'curve' (a pump coin on its curve), 'pool' (a pump coin on PumpSwap).
 */
export async function resolveQuote(connection, q) {
  let mint;
  try { mint = q instanceof PublicKey ? q : new PublicKey(String(q).trim()); } catch { return { ok: false, code: 'bad-pair', reason: 'That pair is not a token address.' }; }
  const curveAddr = bondingCurveAddress(mint);
  const [mintInfo, curveInfo] = await connection.getMultipleAccountsInfo([mint, curveAddr]);
  if (!mintInfo || !(mintInfo.owner.equals(TOKEN_PROGRAM) || mintInfo.owner.equals(TOKEN_2022)) || mintInfo.data.length < 82) {
    return { ok: false, code: 'bad-pair', reason: 'That pair is not a token on Solana.' };
  }
  const base = { mint: mint.toBase58(), tokenProgram: mintInfo.owner.toBase58(), decimals: mintInfo.data[44] };
  // USDC is pump.fun's built-in second quote: same remaining accounts as a listed pair
  if (mint.equals(USDC)) return { ok: true, kind: 'listed', ...base, curve: null, pool: null, usdc: true };
  if ((await readQuoteControl(connection)).includes(base.mint)) return { ok: true, kind: 'listed', ...base, curve: null, pool: null };
  if (!curveInfo) return { ok: false, code: 'bad-pair', reason: 'pump.fun cannot pair with that token.', ...base };
  const c = decodeBondingCurve(curveInfo.data);
  if (c.is_mayhem_mode) return { ok: false, code: 'bad-pair', reason: 'pump.fun cannot pair with a mayhem mode token.', ...base };
  if (Number(c.depth ?? 0) > 0 || !isSolOrUsdc(c.quote_mint)) return { ok: false, code: 'bad-pair', reason: 'That token is itself paired with another token.', ...base };
  if (!c.complete) return { ok: true, kind: 'curve', ...base, curve: curveAddr.toBase58(), pool: null, quoteOfQ: (isSolOrUsdc(c.quote_mint) && c.quote_mint && !c.quote_mint.equals(PublicKey.default) ? c.quote_mint : WSOL).toBase58() };
  // Graduated: its PumpSwap pool must exist. A migrated curve reads ALL ZEROES (quote included): try both quotes.
  const candidates = [WSOL, USDC].map((k) => ({ k, addr: poolAddress(mint, 0, k) }));
  const infos = await connection.getMultipleAccountsInfo(candidates.map((x) => x.addr));
  const hit = candidates.findIndex((_, i) => infos[i] && infos[i].data.length >= 200);
  if (hit < 0) {
    // mid-migration: the curve's own token account still holds what migrate moves into the pool
    const held = await connection.getAccountInfo(ata(curveAddr, mint, mintInfo.owner)).catch(() => null);
    const mid = Boolean(held && held.data.length >= 72 && tokenAccountAmount(held.data) > 0n);
    return mid
      ? { ok: false, code: 'pair-wait', reason: 'just finished its curve and is moving to its pool. Pairing with it opens again in a few minutes.', ...base }
      : { ok: false, code: 'bad-pair', reason: 'graduated outside PumpSwap, so pump.fun cannot pair with it.', ...base };
  }
  const pool = decodePool(infos[hit].data);
  return {
    ok: true, kind: 'pool', ...base, curve: curveAddr.toBase58(), quoteOfQ: candidates[hit].k.toBase58(),
    pool: { address: candidates[hit].addr.toBase58(), base: pool.pool_base_token_account.toBase58(), quote: pool.pool_quote_token_account.toBase58() },
  };
}

/** Q's live reserves for pricing: { base (Q units), quote (lamports) }. Curve: virtual; pool: balances + PumpSwap's virtual quote. */
export async function quoteReserves(connection, q) {
  if (q.kind === 'curve') {
    const info = await connection.getAccountInfo(new PublicKey(q.curve));
    if (!info) return null;
    const c = decodeBondingCurve(info.data);
    return { base: big(c.virtual_token_reserves), quote: big(c.virtual_quote_reserves) };
  }
  if (q.kind === 'pool') {
    const [poolInfo, b, qq] = await connection.getMultipleAccountsInfo([q.pool.address, q.pool.base, q.pool.quote].map((k) => new PublicKey(k)));
    if (!poolInfo || !b || !qq) return null;
    return { base: tokenAccountAmount(b.data), quote: tokenAccountAmount(qq.data) + poolVirtualQuote(poolInfo.data) };
  }
  return null;
}

/**
 * The new coin's opening virtual quote reserves, as pump.fun computes them at create_v2 (pump-sdk pumpQuoteReserves):
 * a pump coin Q gets "what the normal opening SOL reserve buys of Q on Q's own curve or pool, without fees".
 */
export function initialQuoteReserves(global, reserves) {
  if (!reserves || reserves.quote <= 0n) throw new Error('the pair has no readable reserves');
  const target = big(global.initial_virtual_sol_reserves ?? global.initial_virtual_quote_reserves);
  const vt0 = big(global.initial_virtual_token_reserves), rt0 = big(global.initial_real_token_reserves), tradable = vt0 - rt0;
  const input = (target * rt0) / tradable;
  const raise = (input * reserves.base) / (reserves.quote + input);
  const derived = (raise * tradable) / rt0;
  if (derived < 1n) throw new Error('the pair is priced too high to pair with (pump.fun 6104)');
  return derived;
}

/** Coin units a first buy of `lamports` SOL gets (SOL → Q → coin) at the opening price, before slippage. Errs low (feeBps a ceiling). */
export function quoteFirstBuy({ global, reserves, lamports, feeBps = 600n }) {
  let qIn = (BigInt(lamports) * reserves.base) / (reserves.quote + BigInt(lamports));
  qIn = (qIn * (10_000n - feeBps)) / 10_000n;
  const vq0 = initialQuoteReserves(global, reserves), vt0 = big(global.initial_virtual_token_reserves);
  const out = (qIn * vt0) / (vq0 + qIn);
  const cap = big(global.initial_real_token_reserves);
  return out > cap ? cap : out;
}

/* ───────────── the first buy: PumpSwap multi_hop_swap, SOL → Q → coin ───────────── */

export const AMM_GLOBAL_CONFIG = pda([Buffer.from('global_config')], PUMP_AMM);
export const AMM_FEE_CONFIG = pda([Buffer.from('fee_config'), PUMP_AMM.toBuffer()], PFEE);
export const PUMP_FEE_CONFIG = pda([Buffer.from('fee_config'), PUMP.toBuffer()], PFEE);
export const AMM_EVENT_AUTHORITY = pda([Buffer.from('__event_authority')], PUMP_AMM);
export const PUMP_EVENT_AUTHORITY = pda([Buffer.from('__event_authority')]);
export const userVolumeAccumulatorAmm = (user) => pda([Buffer.from('user_volume_accumulator'), user.toBuffer()], PUMP_AMM);
/** One of pump.fun's buyback wallets (any is accepted). */
export const buybackWallet = (global) => global.buyback_fee_recipients.find((k) => !k.equals(PublicKey.default));
// SPL token instructions, written out (no @solana/spl-token here): SyncNative = 17, CloseAccount = 9.
const syncNativeIx = (account) => new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [{ pubkey: account, isSigner: false, isWritable: true }], data: Buffer.from([17]) });
const closeAccountIx = (account, dest, owner) => new TransactionInstruction({
  programId: TOKEN_PROGRAM,
  keys: [{ pubkey: account, isSigner: false, isWritable: true }, { pubkey: dest, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false }],
  data: Buffer.from([9]),
});

/**
 * The launcher's dev buy of `mint` (a coin paired with q, created in the same transaction): SOL → Q → coin. Wraps exactly
 * `lamports` when Q trades on its pool (a SOL curve hop takes native SOL, but the wrapped SOL account must still exist),
 * and closes the wrapped SOL account after, returning anything left.
 */
export async function firstBuyIxs(connection, global, { mint, user, q, lamports, minOut }) {
  if (q.kind === 'listed') throw new Error('a dev buy in SOL needs a pump coin pair');
  const Q = new PublicKey(q.mint), qProg = new PublicKey(q.tokenProgram), buyback = buybackWallet(global);
  const curve = bondingCurveAddress(mint);
  const acc = (k, w = false) => ({ pubkey: k, isSigner: false, isWritable: w });
  const coinHop = [acc(mint), acc(Q), acc(curve, true), acc(ata(curve, mint, TOKEN_2022), true), acc(ata(curve, Q, qProg), true)];
  const userOut = ata(user, mint, TOKEN_2022), userIn = ata(user, WSOL, TOKEN_PROGRAM), buybackAta = ata(buyback, WSOL, TOKEN_PROGRAM);
  const pre = [ataIdempotentIx(user, user, mint, TOKEN_2022), ataIdempotentIx(user, user, WSOL, TOKEN_PROGRAM), ataIdempotentIx(user, buyback, WSOL, TOKEN_PROGRAM)];
  let qHop;
  if (q.kind === 'pool') {
    pre.push(SystemProgram.transfer({ fromPubkey: user, toPubkey: userIn, lamports: BigInt(lamports) }), syncNativeIx(userIn));
    qHop = [acc(Q), acc(WSOL), acc(new PublicKey(q.pool.address), true), acc(new PublicKey(q.pool.base), true), acc(new PublicKey(q.pool.quote), true)];
  } else {
    const qc = new PublicKey(q.curve);
    qHop = [acc(Q), acc(WSOL), acc(qc, true), acc(ata(qc, Q, qProg), true), acc(ata(qc, WSOL, TOKEN_PROGRAM), true)];
  }
  const swap = await programs(connection).amm.methods.multiHopSwap(new BN(String(lamports)), new BN(String(minOut > 0n ? minOut : 1n)))
    .accountsPartial({
      user, userInTokenAccount: userIn, userOutTokenAccount: userOut, globalConfig: AMM_GLOBAL_CONFIG, feeConfig: AMM_FEE_CONFIG,
      userVolumeAccumulator: userVolumeAccumulatorAmm(user), buybackFeeRecipient: buybackAta, tokenProgram: TOKEN_PROGRAM,
      token2022Program: TOKEN_2022, systemProgram: SystemProgram.programId, eventAuthority: AMM_EVENT_AUTHORITY, program: PUMP_AMM,
      pumpProgram: PUMP, pumpGlobal: globalAddress(), pumpFeeConfig: PUMP_FEE_CONFIG, pumpEventAuthority: PUMP_EVENT_AUTHORITY,
    })
    .remainingAccounts([...qHop, ...coinHop])
    .instruction();
  return [...pre, swap, closeAccountIx(userIn, user, user)];
}

/**
 * Every account a pair launch against Q repeats, whatever the mint and launcher: what the pair lookup table holds. Both of
 * Q's phases are covered: its curve, and (computed ahead, pool vaults are the pool's own token accounts) its PumpSwap pool.
 */
export async function pairStaticAccounts(connection, global, q, buildIxs) {
  const { Keypair } = await import('@solana/web3.js');
  const curveQ = { ...q, kind: 'curve', curve: bondingCurveAddress(new PublicKey(q.mint)).toBase58(), pool: null };
  const poolAddr = poolAddress(new PublicKey(q.mint), 0, WSOL);
  const poolQ = { ...q, kind: 'pool', curve: curveQ.curve, pool: { address: poolAddr.toBase58(), base: ata(poolAddr, new PublicKey(q.mint), new PublicKey(q.tokenProgram)).toBase58(), quote: ata(poolAddr, WSOL, TOKEN_PROGRAM).toBase58() } };
  const keysOf = (ixs) => new Set(ixs.flatMap((ix) => [ix.programId.toBase58(), ...ix.keys.map((k) => k.pubkey.toBase58())]));
  const out = new Set();
  for (const variant of [curveQ, poolQ]) {
    const a = keysOf(await buildIxs({ mint: Keypair.generate().publicKey, user: Keypair.generate().publicKey, q: variant }));
    const b = keysOf(await buildIxs({ mint: Keypair.generate().publicKey, user: Keypair.generate().publicKey, q: variant }));
    for (const k of a) if (b.has(k)) out.add(k);
  }
  return [...out].map((k) => new PublicKey(k));
}
