/**
 * pump.fun's own fee sharing (the pump_fees program) for CREATOR FEE SPLITS: the instructions a split launch, its lock and
 * its payouts need. Addresses come from lib/split.js, which the browser uses too.
 *
 *   create_fee_sharing_config   switches sharing on for a token still on its curve. The token's creator signs and pays the
 *                               rent. From then on the curve's creator is the sharing config, and the config names the
 *                               creator alone, unlocked.
 *   create_donation_fee_pda     opens a charity's account for this token. Only the creator can, and only BEFORE the lock.
 *   update_fee_shares(_v2)      sets the recipients. pump.fun allows this ONCE: the config's admin is revoked and nobody,
 *                               Edgenet included, can change them again. Whatever the creator vault holds at that moment
 *                               is paid to the old shareholder (the creator). _v2 for a token paired with another token.
 *   distribute_creator_fees     pays the config's creator vault out to the recipients in their shares. Anyone may call it.
 *   crank_donation_fee_pda      forwards a charity account's balance to Donate.gg's relay. Anyone may call it.
 *   create_social_fee_pda       opens a GitHub account's fee account, so its owner can claim on pump.fun. Anyone may.
 * Proven for Edgenet's own transactions on a local mainnet clone by e2e/split.mjs.
 */
import anchor from '@coral-xyz/anchor';
import { Keypair, PublicKey } from '@solana/web3.js';
import { PFEE, PUMP_AMM, TOKEN_PROGRAM, WSOL, feesIdl, ata, ataIdempotentIx, bondingCurveAddress, creatorVaultAddress, poolAddress, programs, globalAddress } from './pump.mjs';
import * as split from './split.js';

const fees = new WeakMap();
function feesProgram(conn) {
  let p = fees.get(conn);
  if (!p) { p = new anchor.Program(feesIdl, new anchor.AnchorProvider(conn, { publicKey: Keypair.generate().publicKey }, {})); fees.set(conn, p); }
  return p;
}
const pk = (k) => new PublicKey(k);
const writable = (k) => ({ pubkey: pk(k), isSigner: false, isWritable: true });
export const sharingConfigAddress = (mint) => pk(split.sharingConfigAddress(pk(mint).toBase58()));
/** PumpSwap's per-creator vault authority (the coin's creator, here the sharing config). */
export const ammCreatorVaultAuthority = (creator) => PublicKey.findProgramAddressSync([Buffer.from('creator_vault'), pk(creator).toBuffer()], PUMP_AMM)[0];
const charityKey = (id) => new PublicKey(split.charityKey(id));
const AMM_GLOBAL_CONFIG = pk('ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw');
export const DONATION_RELAY = pk('RLAYHr9TRFcKB2ubYQhspcnXiaGpaVzNQvHytt47RZu');
const relayPda = (seeds) => PublicKey.findProgramAddressSync(seeds, DONATION_RELAY)[0];

export function createSharingConfigIx(conn, { mint, creator }) {
  mint = pk(mint);
  return feesProgram(conn).methods.createFeeSharingConfig()
    .accountsPartial({ payer: pk(creator), mint, sharingConfig: sharingConfigAddress(mint), bondingCurve: bondingCurveAddress(mint), pool: null, pumpAmmProgram: null, pumpAmmEventAuthority: null })
    .instruction();
}

/** `holders` = [{ address, bps }]; `quote` = null (SOL) or { mint, tokenProgram } of the pair token. */
export function lockIx(conn, { mint, creator, holders, quote = null }) {
  mint = pk(mint); creator = pk(creator);
  const cfg = sharingConfigAddress(mint), vault = creatorVaultAddress(cfg), amm = ammCreatorVaultAuthority(cfg);
  const list = holders.map((h) => ({ address: pk(h.address), shareBps: h.bps }));
  const m = feesProgram(conn).methods;
  if (!quote) {
    return m.updateFeeShares(list)
      .accountsPartial({ authority: creator, mint, sharingConfig: cfg, pumpCreatorVault: vault, coinCreatorVaultAuthority: amm, coinCreatorVaultAta: ata(amm, WSOL, TOKEN_PROGRAM) })
      .remainingAccounts([writable(creator)])
      .instruction();
  }
  const Q = pk(quote.mint), prog = pk(quote.tokenProgram);
  // the old shareholder (the creator) is named twice: its wallet and its own account for the pair token
  return m.updateFeeSharesV2(list)
    .accountsPartial({ authority: creator, mint, sharingConfig: cfg, pumpCreatorVault: vault, pumpCreatorVaultAta: ata(vault, Q, prog), quoteMint: Q, tokenProgram: prog, coinCreatorVaultAuthority: amm, coinCreatorVaultAta: ata(amm, Q, prog) })
    .remainingAccounts([writable(creator), writable(ata(creator, Q, prog))])
    .instruction();
}

export function openCharityIx(conn, { creator, mint, charityId }) {
  mint = pk(mint);
  return feesProgram(conn).methods.createDonationFeePda()
    .accountsPartial({ payer: pk(creator), donationFeePda: pk(split.donationFeeAddress(mint.toBase58(), charityId)), configId: charityKey(charityId), baseMint: mint, bondingCurve: bondingCurveAddress(mint), pool: poolAddress(mint), sharingConfig: sharingConfigAddress(mint) })
    .instruction();
}

export function openGithubIx(conn, { payer, githubId }) {
  return feesProgram(conn).methods.createSocialFeePda(String(githubId), split.PLATFORM_GITHUB)
    .accountsPartial({ payer: pk(payer), socialFeePda: pk(split.socialFeeAddress(githubId)) })
    .instruction();
}

export function crankCharityIx(conn, { payer, mint, charityId }) {
  const cfg = charityKey(charityId), donation = pk(split.donationFeeAddress(pk(mint).toBase58(), charityId));
  const debouncer = relayPda([Buffer.from('debouncer_v1'), cfg.toBuffer(), WSOL.toBuffer()]);
  return feesProgram(conn).methods.crankDonationFeePda().accountsPartial({
    payer: pk(payer), donationFeePda: donation, quoteMint: WSOL, donationFeePdaAta: ata(donation, WSOL, TOKEN_PROGRAM), donationRelayProgram: DONATION_RELAY,
    donationRelayEventAuthority: relayPda([Buffer.from('__event_authority')]), mintWhitelist: relayPda([Buffer.from('mint_whitelist_v1')]),
    epochTracker: relayPda([Buffer.from('epoch_tracker_v1'), cfg.toBuffer(), WSOL.toBuffer()]), debouncer, debouncerAta: ata(debouncer, WSOL, TOKEN_PROGRAM),
  }).instruction();
}

/**
 * Everything waiting for a split token's recipients, moved into the config's creator vault and paid out, in one
 * instruction list for `payer` (anyone: it pays only the fee and any account it opens). `state` from readPayout.
 */
/**
 * Moves the creator fee the curve holds into the creator vault (pump.fun keeps new trades' creator fees on the curve and
 * refuses to change the creator, or pay the vault out, until they are swept: 6095). Paired: the vault's account for the
 * pair token is opened first. Harmless with nothing to sweep.
 */
export async function sweepCurveIxs(conn, { payer, mint, quote = null }) {
  payer = pk(payer); mint = pk(mint);
  const cfg = sharingConfigAddress(mint), vault = creatorVaultAddress(cfg), curve = bondingCurveAddress(mint);
  const Q = quote ? pk(quote.mint) : WSOL, prog = quote ? pk(quote.tokenProgram) : TOKEN_PROGRAM;
  return [...(quote ? [ataIdempotentIx(payer, vault, Q, prog)] : []),
    await programs(conn).pump.methods.sweepCreatorFee().accountsPartial({ payer, global: globalAddress(), baseMint: mint, quoteMint: Q, quoteTokenProgram: prog, bondingCurve: curve,
      associatedQuoteBondingCurve: ata(curve, Q, prog), recipient: vault, associatedQuoteRecipient: ata(vault, Q, prog) }).instruction()];
}

export async function payoutIxs(conn, { payer, mint, state }) {
  payer = pk(payer); mint = pk(mint);
  const { pump, amm } = programs(conn);
  const cfg = sharingConfigAddress(mint), vault = creatorVaultAddress(cfg), auth = ammCreatorVaultAuthority(cfg), curve = bondingCurveAddress(mint);
  const Q = state.quote ? pk(state.quote.mint) : WSOL, prog = state.quote ? pk(state.quote.tokenProgram) : TOKEN_PROGRAM;
  const ixs = [];
  const ataIx = (owner) => ataIdempotentIx(payer, pk(owner), Q, prog);
  if (state.curveFee > 0n) {
    if (state.quote) ixs.push(ataIx(vault));
    ixs.push(await pump.methods.sweepCreatorFee().accountsPartial({ payer, global: globalAddress(), baseMint: mint, quoteMint: Q, quoteTokenProgram: prog, bondingCurve: curve,
      associatedQuoteBondingCurve: ata(curve, Q, prog), recipient: vault, associatedQuoteRecipient: ata(vault, Q, prog) }).instruction());
  }
  if (state.poolFee > 0n || state.ammVault > 0n) {
    if (state.poolFee > 0n) {
      ixs.push(ataIx(auth), await amm.methods.sweepCreatorFee().accountsPartial({ payer, globalConfig: AMM_GLOBAL_CONFIG, pool: pk(state.pool), quoteMint: Q, quoteTokenProgram: prog,
        poolQuoteTokenAccount: pk(state.poolQuote), recipient: auth, recipientTokenAccount: ata(auth, Q, prog) }).instruction());
    }
    if (!state.quote) ixs.push(await amm.methods.transferCreatorFeesToPump().accountsPartial({ wsolMint: WSOL, tokenProgram: TOKEN_PROGRAM, coinCreator: cfg, pumpCreatorVault: vault }).instruction());
    else {
      ixs.push(ataIx(vault));
      ixs.push(await amm.methods.transferCreatorFeesToPumpV2().accountsPartial({ payer, quoteMint: Q, tokenProgram: prog, coinCreator: cfg, coinCreatorVaultAuthority: auth,
        coinCreatorVaultAta: ata(auth, Q, prog), pumpCreatorVault: vault, pumpCreatorVaultAta: ata(vault, Q, prog) }).instruction());
    }
  }
  const holders = state.holders.map((h) => pk(h.address));
  if (!state.quote) {
    ixs.push(await pump.methods.distributeCreatorFees().accountsPartial({ mint, bondingCurve: curve, sharingConfig: cfg, creatorVault: vault }).remainingAccounts(holders.map(writable)).instruction());
  } else {
    ixs.push(await pump.methods.distributeCreatorFeesV2(true).accountsPartial({ payer, mint, bondingCurve: curve, sharingConfig: cfg, creatorVault: vault, creatorVaultQuoteTokenAccount: ata(vault, Q, prog), quoteMint: Q, quoteTokenProgram: prog })
      .remainingAccounts([...holders, ...holders.map((h) => ata(h, Q, prog))].map(writable)).instruction());
  }
  for (const r of state.recipients) {
    if (r.kind === 'charity') ixs.push(await crankCharityIx(conn, { payer, mint, charityId: r.id }));
    if (r.kind === 'github' && !r.opened) ixs.push(await openGithubIx(conn, { payer, githubId: r.id }));
  }
  return ixs;
}

/** The token's sharing config as it is on chain, or null: { address, locked, shareholders: [{ address, bps }] }. */
export async function readSharingConfig(conn, mint) {
  const address = sharingConfigAddress(mint);
  const info = await conn.getAccountInfo(address, 'confirmed');
  if (!info) return null;
  const c = feesProgram(conn).coder.accounts.decode('sharingConfig', info.data);
  return { address: address.toBase58(), locked: Boolean(c.adminRevoked), shareholders: c.shareholders.map((s) => ({ address: s.address.toBase58(), bps: s.shareBps })) };
}

/** True when the chain holds exactly these shareholders, in this order, locked. */
export const sameShareholders = (config, want) => Boolean(config) && config.locked && config.shareholders.length === want.length
  && config.shareholders.every((s, i) => s.address === want[i].address && s.bps === want[i].bps);
