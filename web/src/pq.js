// "Verify it yourself": the visitor's browser fetches an Edgenet transaction straight from Edgenet's own RPC (not from
// this site), checks its ML-DSA-44 signature, that the signer's address derives from the key that signed, and reads the
// memo it carries. The parser and checks are lib/edge.js, shared with the server.
import { inspectV2 } from '../../lib/edge.js';

export let EDGE_RPC = 'https://edgenet.solana.com';
/** The Edgenet RPC the site's config names (the same cluster the server writes to). */
export const setEdgeRpc = (url) => { if (/^https?:\/\//.test(url || '')) EDGE_RPC = url; };
/** Parse + verify one v2 transaction (lib/edge.js). Returns every step so the page can show them. */
export const verifyTxBytes = inspectV2;

export async function rpc(method, params) {
  const r = await fetch(EDGE_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/**
 * Fetch a transaction from Edgenet itself and verify it. Edgenet is a test cluster: when it does not answer (or no longer
 * has the transaction), this site's archived copy of the signed bytes is checked instead, exactly the same way
 * (`source: 'archive'`). A copy cannot be made up: its ML-DSA-44 signature, its content and its place in the
 * transparency log (anchored on Solana mainnet) are all checked in the browser.
 */
export async function verifyTx(id) {
  let t = null, why = null;
  try { t = await rpc('getTransaction', [id, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]); } catch (e) { why = e; }
  if (t) {
    const raw = Uint8Array.from(atob(Array.isArray(t.transaction) ? t.transaction[0] : t.transaction), (c) => c.charCodeAt(0));
    return { ...verifyTxBytes(raw), slot: t.slot, landedOk: !t.meta?.err, blockTime: t.blockTime, source: 'edgenet' };
  }
  const a = await fetch(`/api/archive/tx/${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!a?.raw) throw new Error(why ? `Edgenet did not answer (${why.message}), and this site has no copy of it` : 'Edgenet does not have this transaction');
  const raw = Uint8Array.from(atob(a.raw), (c) => c.charCodeAt(0));
  return { ...verifyTxBytes(raw), slot: a.slot, landedOk: true, blockTime: null, source: 'archive', edgenetDown: Boolean(why) };
}
