// QUANTUM TWINS: every token launched here gets a twin on Edgenet, a Token-2022 mint whose only authority is the
// painter's ML-DSA-44 key. The twin mirrors the token's latest holder backup: each holder who linked a Quantum ID holds,
// at their post-quantum address, exactly what their Solana wallet held at that backup's slot.
//   - The twin's address derives from the painter's address and the token's mint (System createAccountWithSeed), and
//     each holder's twin account from the twin and the holder's Edgenet address: anyone can recompute every address.
//   - NonTransferable: a twin is a mirror, not a second token to trade. PermanentDelegate = the painter, so a balance
//     that fell on Solana falls on Edgenet too (burned), and MetadataPointer + TokenMetadata name it on the explorer.
// Pure builders, shared by the server and the browser.
import bs58 from 'bs58';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';

export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const DECIMALS = 6;
const VERSION_V2 = 130;
const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const key = (k) => (typeof k === 'string' ? bs58.decode(k) : k);
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const u8 = (n) => Uint8Array.of(n);
const u16 = (n) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b; };
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const str32 = (s) => { const b = enc.encode(s); return cat(u32(b.length), b); }; // borsh string
const str64 = (s) => { const b = enc.encode(s); return cat(u64(b.length), b); }; // bincode string (System Program)

/** sha256(base ‖ seed ‖ owner), as System createAccountWithSeed derives it. */
export function addressWithSeed(base, seed, owner) {
  if (enc.encode(seed).length > 32) throw new Error('seed over 32 bytes');
  return sha256(cat(key(base), enc.encode(seed), key(owner)));
}
/** The twin of `mint`: seed = the mint's first 32 characters. */
export const twinSeed = (mint) => String(mint).slice(0, 32);
export const twinAddress = (painter, mint) => bs58.encode(addressWithSeed(painter, twinSeed(mint), TOKEN_2022));
/** A holder's twin account: seed = first 32 hex characters of sha256(twin ‖ holder's Edgenet address). */
export const holderSeed = (twin, owner) => hex(sha256(cat(key(twin), key(owner)))).slice(0, 32);
export const holderAccount = (painter, twin, owner) => bs58.encode(addressWithSeed(painter, holderSeed(twin, owner), TOKEN_2022));

/* ── Token-2022 sizes: base 165 + account type 1, then TLV entries (type u16, length u16, value) ── */
export const MINT_SPACE = 166 + 4 /* NonTransferable */ + 36 /* PermanentDelegate */ + 68 /* MetadataPointer */;
export const ACCOUNT_SPACE = 166 + 4 /* ImmutableOwner */ + 4 /* NonTransferableAccount */;
export const metadataSpace = (name, symbol, uri) => 4 + 32 + 32 + 4 + enc.encode(name).length + 4 + enc.encode(symbol).length + 4 + enc.encode(uri).length + 4;

/* ── instructions: { program, keys: [[address, signer, writable]], data } ── */
export const ix = {
  createWithSeed: (payer, created, seed, lamports, space, owner) => ({
    program: SYSTEM_PROGRAM, keys: [[payer, 1, 1], [created, 0, 1], [payer, 1, 0]],
    data: cat(u32(3), key(payer), str64(seed), u64(lamports), u64(space), key(owner)),
  }),
  nonTransferable: (mint) => ({ program: TOKEN_2022, keys: [[mint, 0, 1]], data: u8(32) }),
  permanentDelegate: (mint, delegate) => ({ program: TOKEN_2022, keys: [[mint, 0, 1]], data: cat(u8(35), key(delegate)) }),
  metadataPointer: (mint, authority) => ({ program: TOKEN_2022, keys: [[mint, 0, 1]], data: cat(u8(39), u8(0), key(authority), key(mint)) }),
  initMint2: (mint, authority, decimals = DECIMALS) => ({ program: TOKEN_2022, keys: [[mint, 0, 1]], data: cat(u8(20), u8(decimals), key(authority), u8(0)) }),
  initMetadata: (mint, authority, name, symbol, uri) => ({
    program: TOKEN_2022, keys: [[mint, 0, 1], [authority, 0, 0], [mint, 0, 0], [authority, 1, 0]],
    data: cat(sha256(enc.encode('spl_token_metadata_interface:initialize_account')).slice(0, 8), str32(name), str32(symbol), str32(uri)),
  }),
  immutableOwner: (account) => ({ program: TOKEN_2022, keys: [[account, 0, 1]], data: u8(22) }),
  initAccount3: (account, mint, owner) => ({ program: TOKEN_2022, keys: [[account, 0, 1], [mint, 0, 0]], data: cat(u8(18), key(owner)) }),
  mintTo: (mint, account, authority, amount) => ({ program: TOKEN_2022, keys: [[mint, 0, 1], [account, 0, 1], [authority, 1, 0]], data: cat(u8(7), u64(amount)) }),
  burn: (account, mint, authority, amount) => ({ program: TOKEN_2022, keys: [[account, 0, 1], [mint, 0, 1], [authority, 1, 0]], data: cat(u8(8), u64(amount)) }),
};

/** The instructions that create the twin of a token (the painter pays and holds every authority). */
export function createTwinIxs({ painter, mint, name, symbol, uri, mintRent }) {
  const twin = twinAddress(painter, mint);
  return [
    ix.createWithSeed(painter, twin, twinSeed(mint), mintRent, MINT_SPACE, TOKEN_2022),
    ix.nonTransferable(twin), ix.permanentDelegate(twin, painter), ix.metadataPointer(twin, painter),
    ix.initMint2(twin, painter),
    ix.initMetadata(twin, painter, name, symbol, uri),
  ];
}
/** Open a holder's twin account (owner = their Edgenet address). */
export function openAccountIxs({ painter, twin, owner, rent }) {
  const acct = holderAccount(painter, twin, owner);
  return [ix.createWithSeed(painter, acct, holderSeed(twin, owner), rent, ACCOUNT_SPACE, TOKEN_2022), ix.immutableOwner(acct), ix.initAccount3(acct, twin, owner)];
}
/** Twin name and symbol: the token's own, marked. Token metadata caps nothing, the explorer cuts long names. */
export const twinName = (name) => `${String(name).slice(0, 26)} Twin`;
export const twinSymbol = (symbol) => `q${String(symbol).slice(0, 9)}`;

/**
 * A v2 Edgenet message for any instructions, one ML-DSA-44 fee payer. Accounts in the usual order: writable signers
 * (the payer first), read-only signers, writable, read-only; programs are read-only accounts like any other.
 */
export function buildMessage({ payer, blockhash, instructions, cuLimit = 1_400_000, dataLimit = 1_048_576 }) {
  const p = bs58.encode(key(payer));
  const acc = new Map([[p, { s: 1, w: 1 }]]);
  const add = (a, s, w) => { const k = bs58.encode(key(a)); const o = acc.get(k) || { s: 0, w: 0 }; o.s |= s; o.w |= w; acc.set(k, o); };
  for (const i of instructions) { for (const [a, s, w] of i.keys) add(a, s, w); add(i.program, 0, 0); }
  const rank = ([k, o]) => (k === p ? -1 : o.s && o.w ? 0 : o.s ? 1 : o.w ? 2 : 3);
  const list = [...acc].sort((a, b) => rank(a) - rank(b));
  if (list.length > 255) throw new Error('too many accounts');
  const idx = new Map(list.map(([k], i) => [k, i]));
  const nSig = list.filter(([, o]) => o.s).length, roSigned = list.filter(([, o]) => o.s && !o.w).length, roUnsigned = list.filter(([, o]) => !o.s && !o.w).length;
  const hdrs = [], payloads = [];
  for (const i of instructions) {
    const accIdx = i.keys.map(([a]) => idx.get(bs58.encode(key(a))));
    hdrs.push(cat(u8(idx.get(bs58.encode(key(i.program)))), u8(accIdx.length), u16(i.data.length)));
    payloads.push(cat(Uint8Array.from(accIdx), i.data));
  }
  return cat(u8(VERSION_V2), u8(nSig), u8(roSigned), u8(roUnsigned), u32(0b1100), key(blockhash),
    u8(instructions.length), u8(list.length), ...list.map(([k]) => bs58.decode(k)), u32(cuLimit), u32(dataLimit), ...hdrs, ...payloads);
}

/** Token-2022 account → { mint, owner, amount } (base layout). */
export function decodeAccount(data) {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  if (d.length < 72) return null;
  return { mint: bs58.encode(d.slice(0, 32)), owner: bs58.encode(d.slice(32, 64)), amount: new DataView(d.buffer, d.byteOffset + 64, 8).getBigUint64(0, true) };
}
export const isOffCurve = (a) => { try { ed25519.Point.fromBytes(key(a)); return false; } catch { return true; } };
