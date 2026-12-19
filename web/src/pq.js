// "Verify it yourself": the visitor's browser fetches an Edgenet transaction straight from Edgenet's own RPC (not from
// this site), checks its ML-DSA-44 signature, that the signer's address derives from the key that signed, and reads the
// memo it carries. The parser and checks are lib/edge.js, shared with the server.
import { inspectV2 } from '../../lib/edge.js';

export const EDGE_RPC = 'https://edgenet.solana.com';
/** Parse + verify one v2 transaction (lib/edge.js). Returns every step so the page can show them. */
export const verifyTxBytes = inspectV2;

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
