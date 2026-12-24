// QUANTUM ID in the browser: the member's own ML-DSA-44 key, made here and kept in this browser (localStorage, per wallet).
// The site never sees the key: it builds a message, this file checks it says what the member asked for, signs it, and
// sends back only the signature. Losing the key only means linking a new one (the old records stay on Edgenet).
import * as edge from '../../lib/edge.js';
import bs58 from 'bs58';

const KEY = (w) => `edgenetId:${w}`;
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));
const b64 = (b) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const cache = new Map();

export function local(wallet) {
  if (!wallet) return null;
  const seed = localStorage.getItem(KEY(wallet));
  if (!seed || !/^[0-9a-f]{64}$/.test(seed)) return null;
  if (!cache.has(seed)) cache.set(seed, edge.signerFromSeed(unhex(seed)));
  return cache.get(seed);
}
export function create(wallet) {
  localStorage.setItem(KEY(wallet), hex(edge.newSeed()));
  return local(wallet);
}
export function backup(wallet) {
  const seed = localStorage.getItem(KEY(wallet));
  return seed ? JSON.stringify({ edgenetQuantumId: 1, wallet, address: local(wallet).addressB58, seed }, null, 2) : null;
}
/** Loads a key backup for this wallet. anyWallet: a backup made for another wallet is accepted too (one key, several
 *  wallets: each still links it with its own signature). */
export function restore(wallet, text, { anyWallet = false } = {}) {
  let j; try { j = JSON.parse(text); } catch { throw new Error('That is not an Edgenet Quantum ID backup file.'); }
  if (!/^[0-9a-f]{64}$/.test(j?.seed || '')) throw new Error('That is not an Edgenet Quantum ID backup file.');
  if (j.wallet && j.wallet !== wallet && !anyWallet) throw new Error(`This backup belongs to wallet ${j.wallet.slice(0, 4)}…${j.wallet.slice(-4)}. Connect that wallet first.`);
  localStorage.setItem(KEY(wallet), j.seed);
  return local(wallet);
}

export const statement = (wallet, address, issued) => `EDGENET ID v1\nwallet: ${wallet}\nedgenet key: ${address}\nissued: ${issued}`;

/** The message must be exactly: payer, then OUR key as the only co-signer, one memo, and the memo the site showed. */
function checkMessage(msg, memo, me, payer) {
  const nSig = msg[1], nAddr = msg[41];
  const addr = (i) => bs58.encode(msg.slice(42 + 32 * i, 74 + 32 * i));
  const memoBytes = new TextEncoder().encode(memo);
  const tail = msg.slice(msg.length - memoBytes.length);
  if (msg[0] !== 130 || nSig !== 2 || msg[2] !== 1 || nAddr !== 3 || msg[40] !== 1) throw new Error('Unexpected message from the server: not signed.');
  if (addr(0) !== payer || addr(1) !== me || addr(2) !== edge.MEMO_PROGRAM) throw new Error('Unexpected message from the server: not signed.');
  if (tail.length !== memoBytes.length || !tail.every((x, i) => x === memoBytes[i])) throw new Error('Unexpected message from the server: not signed.');
}

/** prepare → check → sign with the member's key → submit. `expect(memo)` lets the caller check the content too. */
export async function act(api, wallet, painter, body, expect = () => true) {
  const s = local(wallet);
  if (!s) throw new Error('This browser has no Quantum ID key yet.');
  const p = await api('/api/pq/prepare', { ...body, wallet, address: s.addressB58 });
  if (p.payer !== painter) throw new Error('Unexpected fee payer: not signed.');
  if (!expect(p.memo)) throw new Error('The record is not what you wrote: not signed.');
  const msg = unb64(p.message);
  checkMessage(msg, p.memo, s.addressB58, painter);
  return api('/api/pq/submit', { id: p.id, signature: b64(edge.typedSig(msg, s)) });
}
