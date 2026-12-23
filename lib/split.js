// CREATOR FEE SPLITS: who a token's creator fee is shared with, as pump.fun's own fee sharing records it.
// Runs in the browser and on the server, with no Solana library: the page works out every recipient's address itself, so
// it can check the split inside the transaction it is asked to sign against what the launcher typed.
//
// A recipient is { kind, id, bps }:
//   wallet   id = a Solana address; paid as is
//   github   id = GitHub's NUMERIC user id (a login can be renamed); paid to ["social-fee-pda", id, [2]] under pump_fees,
//            claimed by that GitHub user on pump.fun
//   charity  id = a Donate.gg charity id (0x + 64 hex); paid to ["donation-fee-pda", mint, id] under pump_fees, forwarded to
//            the charity through pump.fun's donation relay. Ids come from the Donate.gg directory only: the relay does not
//            check them, so a made-up id would lose the money.
// pump.fun allows up to 10 shareholders, in basis points that add up to 10,000, set once and locked for ever.
import bs58 from 'bs58';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';

export const PFEE = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
export const MAX_RECIPIENTS = 10;
export const PLATFORM_GITHUB = 2;
export const KINDS = ['wallet', 'github', 'charity'];
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
export const CHARITY_ID = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const enc = (s) => new TextEncoder().encode(s);

function onCurve(bytes) { try { ed25519.Point.fromBytes(bytes); return true; } catch { return false; } }
/** Solana's find_program_address: the first bump from 255 down whose hash is off the ed25519 curve. */
export function findPda(seeds, programId) {
  const program = bs58.decode(programId), tail = enc('ProgramDerivedAddress');
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, Uint8Array.of(bump), program, tail];
    const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { buf.set(p, o); o += p.length; }
    const h = sha256(buf);
    if (!onCurve(h)) return bs58.encode(h);
  }
  throw new Error('no program address');
}
export const isAddress = (s) => { if (!ADDRESS.test(String(s ?? ''))) return false; try { return bs58.decode(s).length === 32; } catch { return false; } };
export const sharingConfigAddress = (mint) => findPda([enc('sharing-config'), bs58.decode(mint)], PFEE);
export function socialFeeAddress(githubId) {
  const id = String(githubId);
  if (!/^[0-9]{1,20}$/.test(id)) throw new Error('A GitHub recipient needs its numeric user id.');
  return findPda([enc('social-fee-pda'), enc(id), Uint8Array.of(PLATFORM_GITHUB)], PFEE);
}
export function charityKey(configId) {
  const hex = String(configId).toLowerCase();
  if (!CHARITY_ID.test(hex)) throw new Error('A charity id is 0x and 64 hex digits.');
  return Uint8Array.from(hex.slice(2).match(/../g), (b) => parseInt(b, 16));
}
export const donationFeeAddress = (mint, configId) => findPda([enc('donation-fee-pda'), bs58.decode(mint), charityKey(configId)], PFEE);

/** Where one recipient's share is paid. */
export function recipientAddress(mint, r) {
  if (r.kind === 'wallet') { if (!isAddress(r.id)) throw new Error(`Not a Solana address: ${String(r.id).slice(0, 48)}`); return r.id; }
  if (r.kind === 'github') return socialFeeAddress(r.id);
  if (r.kind === 'charity') return donationFeeAddress(mint, r.id);
  throw new Error('A recipient is a wallet, a GitHub account or a charity.');
}

/**
 * The recipients as they must appear on chain: [{ address, bps }], in the order given. Throws, saying why, when the list
 * cannot be a pump.fun split: 1 to 10 recipients, whole basis points from 1 each, 10,000 together, no address twice.
 * `pair` is 'sol' or the pair token: GitHub accounts and charities are offered on SOL-paired tokens only (pump.fun's
 * GitHub claim and the donation relay are proven for SOL).
 */
export function shareholders(mint, recipients, { pair = 'sol' } = {}) {
  if (!Array.isArray(recipients) || recipients.length < 1) throw new Error('Add at least one recipient to the split.');
  if (recipients.length > MAX_RECIPIENTS) throw new Error(`A split has at most ${MAX_RECIPIENTS} recipients.`);
  let total = 0;
  const seen = new Set();
  const out = recipients.map((r) => {
    if (!KINDS.includes(r?.kind)) throw new Error('A recipient is a wallet, a GitHub account or a charity.');
    if (r.kind !== 'wallet' && pair !== 'sol') throw new Error('GitHub accounts and charities can share the fee of SOL-paired tokens. Pair with SOL, or split between wallets.');
    const bps = Number(r.bps);
    if (!Number.isInteger(bps) || bps < 1 || bps > 10_000) throw new Error('Every share is between 0.01% and 100%.');
    total += bps;
    const address = recipientAddress(mint, r);
    if (seen.has(address)) throw new Error('The same recipient is in the split twice.');
    seen.add(address);
    return { address, bps };
  });
  if (total !== 10_000) throw new Error(`The shares add up to ${total / 100}%, not 100%.`);
  return out;
}

/**
 * pump.fun's sharing config account (pump_fees SharingConfig): discriminator, bump, version, status, mint, admin,
 * admin_revoked, then the shareholders (address, share_bps u16). Read in the browser straight from Solana.
 */
const SHARING_CONFIG_DISC = [216, 74, 9, 0, 56, 140, 93, 75];
export function decodeSharingConfig(data) {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (d.length < 80 || SHARING_CONFIG_DISC.some((b, i) => d[i] !== b)) return null;
  const n = d[76] | (d[77] << 8) | (d[78] << 16) | (d[79] << 24);
  if (n > 32 || d.length < 80 + 34 * n) return null;
  return {
    mint: bs58.encode(d.subarray(11, 43)), locked: d[75] === 1,
    shareholders: Array.from({ length: n }, (_, k) => ({ address: bs58.encode(d.subarray(80 + 34 * k, 112 + 34 * k)), bps: d[112 + 34 * k] | (d[113 + 34 * k] << 8) })),
  };
}

/** A recorded split checked on its own: each address derives from what it names, and the shares add up to 100%. */
export function splitRecordChecks(mint, recipients) {
  let derive = recipients.length > 0;
  for (const r of recipients) { try { if (recipientAddress(mint, r) !== r.address) derive = false; } catch { derive = false; } }
  return { derive, total: recipients.reduce((a, r) => a + r.bps, 0) === 10_000 };
}
