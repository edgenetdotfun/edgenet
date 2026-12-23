// Edgenet v2 transactions signed with ML-DSA-44 (SIMD-0759 on top of SIMD-0385 v1).
// Wire format, checked byte for byte against a real Edgenet tx (7733c10f…):
//   0x82 | hdr(3) | configMask u32 LE | blockhash(32) | nIx u8 | nAddr u8 | addrs(32*n)
//   | config values (4 B per set mask bit) | ix headers (prog u8, nAcc u8, nData u16 LE)
//   | ix payloads (acc idx..., data...) | typed signatures
// ML-DSA-44 typed signature = 0x01 | bump | pubkey(1312) | sig(2420), signed over the
// message (everything before the signatures) with ctx = the signer's 32-byte address.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)); // node and browsers alike
import bs58 from 'bs58';

const ENV = globalThis.process?.env || {}; // the browser has no process
export const RPC = ENV.EDGE_RPC || 'https://edgenet.solana.com';
// Memo v1 (Memo1Uhk…): validates UTF-8 without logging, ~13 CU/byte. Memo v2 (MemoSq4g…) logs the memo
// and costs ~18k CU per 4-byte emoji, so a picture blows past 1.4M CU. Measured on Edgenet.
export const MEMO_PROGRAM = ENV.EDGE_MEMO_PROGRAM || 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const MAX_TX_BYTES = Number(ENV.EDGE_MAX_TX || 8192);
const VERSION_V2 = 130;
const SCHEME_MLDSA44 = 1;
const TYPED_SIG_LEN = 1 + 1 + 1312 + 2420; // 3734
export const PK_LEN = 1312;
export const SIG_LEN = 2420;
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

const enc = new TextEncoder();
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

function onCurve(bytes) {
  try { ed25519.Point.fromBytes(bytes); return true; } catch { return false; }
}

// Typed signer address: PDA of the System Program, seeds "typed-signer", scheme, sha256(pk), bump.
export function typedSignerAddress(publicKey, scheme = SCHEME_MLDSA44) {
  const sys = bs58.decode(SYSTEM_PROGRAM);
  const pkHash = sha256(publicKey);
  for (let bump = 255; bump >= 0; bump--) {
    const addr = sha256(cat(enc.encode('typed-signer'), Uint8Array.of(scheme), pkHash,
      Uint8Array.of(bump), sys, enc.encode('ProgramDerivedAddress')));
    if (!onCurve(addr)) return { address: addr, bump };
  }
  throw new Error('no off-curve bump');
}

// SIMD-0759 recommended derivation: xi = sha256("solana-ml-dsa-44-key-derive-v1" || seed).
export function signerFromSeed(seed32) {
  if (seed32.length !== 32) throw new Error('seed must be 32 bytes');
  const xi = sha256(cat(enc.encode('solana-ml-dsa-44-key-derive-v1'), seed32));
  const { publicKey, secretKey } = ml_dsa44.keygen(xi);
  const { address, bump } = typedSignerAddress(publicKey);
  return { publicKey, secretKey, address, bump, addressB58: bs58.encode(address) };
}

export const newSeed = () => new Uint8Array(randomBytes(32));

const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u16 = (n) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b; };

// One fee payer (ML-DSA-44), optional co-signers (read-only signers: a user's own key, while the payer pays), one memo
// instruction with no accounts.
export function buildMemoMessage({ payer, cosigners = [], blockhash, memo, cuLimit = 200_000, dataLimit = 1_048_576 }) {
  const data = typeof memo === 'string' ? enc.encode(memo) : memo;
  if (data.length > 0xffff) throw new Error('memo too long');
  const addrs = [payer, ...cosigners, bs58.decode(MEMO_PROGRAM)];
  const header = Uint8Array.of(1 + cosigners.length, cosigners.length, 1); // signers, ro signed, ro unsigned (memo program)
  const mask = 0b1100; // bit 2 cu limit, bit 3 loaded accounts data size
  return cat(Uint8Array.of(VERSION_V2), header, u32(mask), bs58.decode(blockhash),
    Uint8Array.of(1, addrs.length), ...addrs, u32(cuLimit), u32(dataLimit),
    Uint8Array.of(addrs.length - 1, 0), u16(data.length), data); // ix: program index, 0 accounts
}

/** A typed ML-DSA-44 signature over `message`: scheme | bump | public key | signature. */
export function typedSig(message, signer) {
  return cat(Uint8Array.of(SCHEME_MLDSA44, signer.bump), signer.publicKey, ml_dsa44.sign(message, signer.secretKey, { context: signer.address }));
}
export function signTx(message, signer, cosigSigs = []) {
  const tx = cat(message, typedSig(message, signer), ...cosigSigs);
  if (tx.length > MAX_TX_BYTES) throw new Error(`tx ${tx.length} B > ${MAX_TX_BYTES}`);
  return tx;
}

// Largest memo that fits one tx with a single ML-DSA-44 signer.
export const MEMO_OVERHEAD = buildMemoMessage({ payer: new Uint8Array(32), blockhash: SYSTEM_PROGRAM, memo: '' }).length + TYPED_SIG_LEN;
export const MAX_MEMO_BYTES = MAX_TX_BYTES - MEMO_OVERHEAD;
export const MAX_COSIGNED_MEMO_BYTES = MAX_MEMO_BYTES - 32 - TYPED_SIG_LEN; // one co-signer: its address + signature

/**
 * Parse an Edgenet v2 transaction and check every ML-DSA-44 signature: each signer's address must derive from the public
 * key that signed, and the signature must verify over the message with that address as context. Returns every step,
 * so a page can show them. Shared by the server and the browser ("Verify it yourself").
 */
export function inspectV2(tx) {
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
    const bump = tx[i + 1], pk = tx.slice(i + 2, i + 2 + PK_LEN), sig = tx.slice(i + 2 + PK_LEN, i + TYPED_SIG_LEN);
    i += TYPED_SIG_LEN;
    const derived = typedSignerAddress(pk);
    sigs.push({
      signer: bs58.encode(addrs[s]), publicKeyBytes: pk.length, signatureBytes: sig.length, publicKeySha256: toHex(sha256(pk)),
      addressMatches: derived.bump === bump && bs58.encode(derived.address) === bs58.encode(addrs[s]),
      valid: ml_dsa44.verify(sig, message, pk, { context: addrs[s] }),
    });
  }
  const text = memos.map((m) => new TextDecoder().decode(m.data)).join('\n');
  const complete = i === tx.length;
  return { bytes: tx.length, messageBytes: message.length, message, sigs, complete, text, ok: complete && sigs.length > 0 && sigs.every((x) => x.valid && x.addressMatches) };
}

/** True when every signature of a v2 tx is valid and the bytes end where the format says. */
export function verifyV2(tx) {
  const r = inspectV2(tx);
  return r.complete && r.sigs.every((x) => x.valid && x.addressMatches);
}
const popcount = (n) => { let c = 0; while (n) { c += n & 1; n >>>= 1; } return c; };

let rpcId = 0;
export async function rpc(method, params = [], { url = RPC, timeoutMs = 20_000 } = {}) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json();
  if (j.error) { const e = new Error(`${method}: ${j.error.message}`); e.rpc = j.error; throw e; }
  return j.result;
}

export async function sendMemo(signer, memo) {
  // Edgenet not answering here means nothing was sent: `unsent` lets a caller keep its try (api/archive.mjs)
  const { value } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]).catch((e) => { if (!e.rpc) e.unsent = true; throw e; });
  const tx = signTx(buildMemoMessage({ payer: signer.address, blockhash: value.blockhash, memo }), signer);
  const id = await rpc('sendTransaction', [Buffer.from(tx).toString('base64'),
    { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }]);
  return { id, bytes: tx.length, lastValidBlockHeight: value.lastValidBlockHeight };
}
