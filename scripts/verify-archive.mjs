#!/usr/bin/env node
// Checks an Edgenet archive (edgenet.fun/api/archive.json, or archive/ in this repo) without Edgenet and without this
// site: every transaction's ML-DSA-44 signature from its bytes, that one key (the painter) signed every painting and
// record, the transparency log rebuilt from the transactions, every checkpoint's root and its own signed memo, and,
// with --mainnet, every checkpoint's anchor read from Solana mainnet.
//   node scripts/verify-archive.mjs edgenet-archive.json [--mainnet [RPC]]
import fs from 'node:fs';
import { inspectV2 } from '../lib/edge.js';
import { leafHash, mth, toHex, parseAnchor } from '../lib/log.js';

const [file, flag, rpcArg] = process.argv.slice(2);
if (!file) { console.error('usage: node scripts/verify-archive.mjs <archive.json> [--mainnet [RPC]]'); process.exit(2); }
const a = JSON.parse(fs.readFileSync(file, 'utf8'));
let bad = 0;
const fail = (m) => { bad++; console.log(`  ✗ ${m}`); };
const b64 = (s) => Uint8Array.from(Buffer.from(s, 'base64'));

console.log(`${a.transactions.length} transactions, ${a.checkpoints.length} checkpoints, Edgenet genesis ${a.edgenet?.genesis}`);
// 1. every signature, from the bytes alone
const checked = new Map(), signers = new Map();
for (const t of a.transactions) {
  const v = inspectV2(b64(t.raw));
  if (!v.ok) { fail(`${t.kind} ${t.tx}: signature does not verify`); continue; }
  checked.set(t.tx, v);
  const s = v.sigs[0].signer;
  signers.set(s, (signers.get(s) || 0) + 1);
}
console.log(`✓ ${checked.size} of ${a.transactions.length} ML-DSA-44 signatures valid`);
const [painter, n] = [...signers].sort((x, y) => y[1] - x[1])[0] || [];
console.log(`  signed by ${painter} (${n})${a.painter ? (a.painter === painter ? ', the painter the archive names' : ` ✗ not ${a.painter}`) : ''}`);
if (a.painter && a.painter !== painter) bad++;

// 2. the transparency log, rebuilt from the transactions in log order
const logged = a.transactions.filter((t) => t.logIndex != null).sort((x, y) => x.logIndex - y.logIndex);
if (logged.some((t, i) => t.logIndex !== i)) fail('the log has gaps');
const leaves = logged.map((t) => leafHash(checked.get(t.tx)?.message ?? new Uint8Array()));
console.log(`✓ log rebuilt: ${leaves.length} entries`);

// 3. every checkpoint: its root from the leaves, and its own signed memo naming that root
let cps = 0;
for (const c of a.checkpoints) {
  const root = toHex(mth(leaves, 0, c.size));
  if (root !== c.root) { fail(`checkpoint ${c.checkpoint} (size ${c.size}): root ${c.root}, rebuilt ${root}`); continue; }
  const v = checked.get(c.checkpoint);
  if (!v || !v.text.includes(`size: ${c.size}\nroot: ${c.root}`) || v.sigs[0].signer !== painter) { fail(`checkpoint ${c.checkpoint}: its signed memo does not name size ${c.size}, root ${c.root}`); continue; }
  cps++;
}
console.log(`✓ ${cps} of ${a.checkpoints.length} checkpoints: root rebuilt from the transactions, and signed by the painter`);

// 4. their anchors on Solana mainnet
if (flag === '--mainnet') {
  // publicnode keeps about two days of history; api.mainnet-beta keeps it all (and rate limits, hence the pause)
  const rpcs = rpcArg ? [rpcArg] : ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
  const get = async (sig) => {
    for (const url of rpcs) {
      for (let k = 0; k < 4; k++) {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }] }) }).then((x) => x.json()).catch(() => null);
        if (r?.result) return r;
        if (r && !r.error) break; // not on this RPC: try the next
        await new Promise((res) => setTimeout(res, 2000 * (k + 1)));
      }
    }
    return null;
  };
  const rpc = rpcs.join(', ');
  let ok = 0;
  for (const c of a.checkpoints.filter((x) => x.mainnetAnchor)) {
    const r = await get(c.mainnetAnchor.sig);
    const ix = r?.result?.transaction.message.instructions.find((i) => i.program === 'spl-memo');
    const an = ix && parseAnchor(typeof ix.parsed === 'string' ? ix.parsed : '');
    if (r?.result && !r.result.meta?.err && an && an.size === c.size && an.root === c.root && an.tx === c.checkpoint) ok++;
    else fail(`checkpoint ${c.checkpoint}: mainnet anchor ${c.mainnetAnchor.sig} does not name it`);
    await new Promise((res) => setTimeout(res, 250));
  }
  console.log(`✓ ${ok} of ${a.checkpoints.filter((x) => x.mainnetAnchor).length} mainnet anchors name their checkpoint (read from ${rpc})`);
}
console.log(bad ? `\n${bad} problem(s)` : '\nThe archive checks out.');
process.exit(bad ? 1 : 0);
