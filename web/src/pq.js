// "Verify it yourself": the visitor's browser fetches an Edgenet transaction straight from Edgenet's own RPC (not from
// this site), checks its ML-DSA-44 signature, that the signer's address derives from the key that signed, and reads the
// memo it carries. Same wire format as lib/edge.js (checked against real Edgenet txs).
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';

export const EDGE_RPC = 'https://edgenet.solana.com';
const VERSION_V2 = 130, SCHEME_MLDSA44 = 1, PK = 1312, SIG = 2420;
const enc = new TextEncoder();
const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const popcount = (n) => { let c = 0; while (n) { c += n & 1; n >>>= 1; } return c; };
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function typedSignerAddress(publicKey) {
  const sys = bs58.decode('11111111111111111111111111111111');
  const h = sha256(publicKey);
  for (let bump = 255; bump >= 0; bump--) {
    const a = sha256(cat(enc.encode('typed-signer'), Uint8Array.of(SCHEME_MLDSA44), h, Uint8Array.of(bump), sys, enc.encode('ProgramDerivedAddress')));
    try { ed25519.Point.fromBytes(a); } catch { return { address: a, bump }; }
  }
  throw new Error('no off-curve bump');
}

/** Parse + verify one v2 transaction. Returns every step so the page can show them. */
export function verifyTxBytes(tx) {
  if (tx[0] !== VERSION_V2) throw new Error('Not an Edgenet v2 transaction');
  const nSig = tx[1], mask = new DataView(tx.buffer, tx.byteOffset + 4, 4).getUint32(0, true);
  const nIx = tx[40], nAddr = tx[41];
  let i = 42; const addrs = [];
  for (let k = 0; k < nAddr; k++, i += 32) addrs.push(tx.slice(i, i + 32));
  i += 4 * popcount(mask);
  const hdrs = [];
  for (let k = 0; k < nIx; k++, i += 4) hdrs.push({ prog: tx[i], nAcc: tx[i + 1], nData: tx[i + 2] | (tx[i + 3] << 8) });
  const memos = [];
  for (const h of hdrs) { i += h.nAcc; const data = tx.slice(i, i + h.nData); i += h.nData; memos.push({ program: bs58.encode(addrs[h.prog]), data }); }
  const message = tx.slice(0, i);
  const sigs = [];
  for (let s = 0; s < nSig; s++) {
    if (tx[i] !== SCHEME_MLDSA44) throw new Error('Unknown signature scheme');
    const bump = tx[i + 1], pk = tx.slice(i + 2, i + 2 + PK), sig = tx.slice(i + 2 + PK, i + 2 + PK + SIG);
    i += 2 + PK + SIG;
    const derived = typedSignerAddress(pk);
    sigs.push({
      signer: bs58.encode(addrs[s]), publicKeyBytes: pk.length, signatureBytes: sig.length, publicKeySha256: hex(sha256(pk)),
      addressMatches: derived.bump === bump && eq(derived.address, addrs[s]),
      valid: ml_dsa44.verify(sig, message, pk, { context: addrs[s] }),
    });
  }
  const text = memos.map((m) => new TextDecoder().decode(m.data)).join('\n');
  return { bytes: tx.length, messageBytes: message.length, message, sigs, complete: i === tx.length, text, ok: i === tx.length && sigs.length > 0 && sigs.every((x) => x.valid && x.addressMatches) };
}

async function rpc(method, params) {
  const r = await fetch(EDGE_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** Fetch a transaction from Edgenet itself and verify it. */
export async function verifyTx(id) {
  const t = await rpc('getTransaction', [id, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
  if (!t) throw new Error('Edgenet does not have this transaction');
  const raw = Uint8Array.from(atob(Array.isArray(t.transaction) ? t.transaction[0] : t.transaction), (c) => c.charCodeAt(0));
  return { ...verifyTxBytes(raw), slot: t.slot, landedOk: !t.meta?.err, blockTime: t.blockTime };
}
