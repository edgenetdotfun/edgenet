/**
 * Creates the launch lookup table ONCE: the authority key (lut-authority.json next to the database, made here if missing) pays about
 * 0.003 SOL of rent, the table is filled with every launch-independent account, FROZEN (authority removed, so it can
 * never be closed or changed under a running site), and recorded in the database (kv launchLut).
 * Idempotent: with a complete table recorded it only prints it. `node scripts/make-lut.mjs`
 */
import '../api/env.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { AddressLookupTableProgram, Keypair, PublicKey } from '@solana/web3.js';
import * as sol from '../api/sol.mjs';
import { getKv, setKv, DB_PATH } from '../api/db.mjs';
import { launchStaticAccounts, loadLookupTable } from '../lib/pump.mjs';

export function authorityKey() {
  const file = process.env.LUT_KEY_FILE || path.join(path.dirname(DB_PATH), 'lut-authority.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

/**
 * A FROZEN table holding `wanted`, recorded in kv `kvKey`: kept when the recorded one is complete, else made (create +
 * fill in batches + freeze). Returns its address, or null when the authority is unfunded (after saying what to fund).
 */
async function ensureTable({ kvKey, label, wanted, authority, log }) {
  const existing = getKv(kvKey, null);
  if (existing) {
    const t = await loadLookupTable(sol.conn, existing).catch(() => null);
    const have = new Set((t?.state.addresses || []).map((k) => k.toBase58()));
    if (t && wanted.every((k) => have.has(k.toBase58()))) { log(`${label} ${existing}: ${have.size} accounts, complete${t.state.authority ? '' : ', frozen'}`); return existing; }
    log(`recorded ${label} ${existing} is missing accounts or gone; making a new one`);
  }
  // rent read at run time (it can change), plus fees for 2..4 transactions
  const need = (await sol.conn.getMinimumBalanceForRentExemption(56 + 32 * wanted.length)) + 200_000;
  const balance = await sol.conn.getBalance(authority.publicKey);
  log(`authority ${authority.publicKey.toBase58()} holds ${(balance / 1e9).toFixed(4)} SOL; the ${label} needs about ${(need / 1e9).toFixed(4)} SOL`);
  if (balance < need) { log(`fund it first:\n\n  ${authority.publicKey.toBase58()}\n`); return null; }
  // getSlot('finalized') flakes on Helius ('not a recent slot'). The NEWEST SlotHashes entry flakes too: preflight can run
  //  on a bank behind the one that was read (seen on mainnet). An entry ~10 back (each 40 B: u64 slot + hash) is in every bank.
  const sh = await sol.conn.getAccountInfo(new PublicKey('SysvarS1otHashes111111111111111111111111111'), 'confirmed');
  const n = Number(sh.data.readBigUInt64LE(0));
  const slot = Number(sh.data.readBigUInt64LE(8 + 40 * Math.min(10, n - 1)));
  const [createIx, address] = AddressLookupTableProgram.createLookupTable({ authority: authority.publicKey, payer: authority.publicKey, recentSlot: slot });
  const extend = (addresses) => AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: authority.publicKey, payer: authority.publicKey, addresses });
  // sol.send hands the tx to the RPC once: mainnet has dropped it. sendSigned rebroadcasts until it confirms
  //  and asks the chain before calling anything expired. 20 addresses per transaction keeps each well under 1,232 B.
  const batches = [];
  for (let i = 0; i < wanted.length; i += 20) batches.push(wanted.slice(i, i + 20));
  let b = await sol.v0(authority.publicKey, [...sol.budget(80_000), createIx, extend(batches[0])], [authority]);
  let sig = await sol.sendSigned(b.tx, `${label} create`);
  log(`created ${address.toBase58()} with ${batches[0].length} accounts (${sig})`);
  for (const batch of batches.slice(1)) {
    b = await sol.v0(authority.publicKey, [...sol.budget(40_000), extend(batch)], [authority]);
    sig = await sol.sendSigned(b.tx, `${label} extend`);
    log(`added ${batch.length} accounts (${sig})`);
  }
  // A table is usable from the slot after the one it was extended in; freezing it in the same slot is refused.
  const started = await sol.conn.getSlot();
  while ((await sol.conn.getSlot()) <= started + 1) await sol.sleep(400);
  b = await sol.v0(authority.publicKey, [...sol.budget(20_000), AddressLookupTableProgram.freezeLookupTable({ lookupTable: address, authority: authority.publicKey })], [authority]);
  sig = await sol.sendSigned(b.tx, `${label} freeze`).catch((e) => { log(`freeze ${e.message}: the table works but stays mutable; rerun later`); return null; });
  if (sig) log(`frozen (${sig})`);
  setKv(kvKey, address.toBase58());
  log(`recorded kv ${kvKey} = ${address.toBase58()}`);
  return address.toBase58();
}

/** The launch table: every launch-independent account of a SOL launch with a dev buy. */
export async function ensureLaunchLut({ authority = authorityKey(), log = console.log } = {}) {
  return ensureTable({ kvKey: 'launchLut', label: 'launch lookup table', wanted: await launchStaticAccounts(sol.conn), authority, log });
}

/**
 * The pair table for pair token `pairMint` (e.g. $EDGE): every account a launch against it with a dev buy repeats (the
 * multi-hop route, the pair's curve AND its future PumpSwap pool), minus what the launch table holds. Kv `pairLut:<mint>`.
 */
export async function ensurePairLut(pairMint, { authority = authorityKey(), log = console.log } = {}) {
  const { resolveQuote, firstBuyIxs, pairStaticAccounts } = await import('../lib/pair.mjs');
  const { createV2Ix, loadGlobal } = await import('../lib/pump.mjs');
  const q = await resolveQuote(sol.conn, pairMint);
  if (!q.ok) { log(`pair ${pairMint}: ${q.reason}`); return null; }
  const global = await loadGlobal(sol.conn);
  const build = async ({ mint, user, q: qq }) => [
    await createV2Ix(sol.conn, { mint, user, name: 'x', symbol: 'X', uri: 'https://x', creator: user, holderRewards: true, quote: qq }),
    ...(await firstBuyIxs(sol.conn, global, { mint, user, q: qq, lamports: 1n, minOut: 1n })),
  ];
  const main = getKv('launchLut', null);
  const inMain = new Set(main ? ((await loadLookupTable(sol.conn, main).catch(() => null))?.state.addresses || []).map((k) => k.toBase58()) : []);
  const wanted = (await pairStaticAccounts(sol.conn, global, q, build)).filter((k) => !inMain.has(k.toBase58()));
  return ensureTable({ kvKey: `pairLut:${q.mint}`, label: 'pair lookup table', wanted, authority, log });
}

// `node scripts/make-lut.mjs` = the launch table; `node scripts/make-lut.mjs pair <MINT>` = the pair table for MINT
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const a = process.argv[2] === 'pair' ? await ensurePairLut(process.argv[3]) : await ensureLaunchLut();
  process.exit(a ? 0 : 2);
}
