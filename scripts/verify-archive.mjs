#!/usr/bin/env node
// Checks an Edgenet archive (edgenet.fun/api/archive.json, or archive/ in this repo) without Edgenet and without this
// site: every transaction's ML-DSA-44 signature from its bytes, that one key (the painter) signed every painting and
// record, the transparency log rebuilt from the transactions, every checkpoint's root and its own signed memo, and,
// with --mainnet, every checkpoint's anchor read from Solana mainnet.
// With --anchor <signature>, also that the file is byte for byte the one anchored on Solana mainnet by that transaction.
//   node scripts/verify-archive.mjs edgenet-archive.json [--mainnet [RPC]] [--anchor <signature>]
import fs from 'node:fs';
import crypto from 'node:crypto';
import { inspectV2 } from '../lib/edge.js';
import { leafHash, mth, toHex, parseAnchor, parseArchiveAnchor } from '../lib/log.js';

const argv = process.argv.slice(2), file = argv[0];
const at = argv.indexOf('--mainnet'), flag = at > 0 ? '--mainnet' : null, rpcArg = at > 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : null;
const anchorSig = argv.includes('--anchor') ? argv[argv.indexOf('--anchor') + 1] : null;
if (!file) { console.error('usage: node scripts/verify-archive.mjs <archive.json> [--mainnet [RPC]]'); process.exit(2); }
const fileBytes = fs.readFileSync(file), a = JSON.parse(fileBytes.toString('utf8'));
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
// one mainnet read, through the RPCs given (publicnode keeps about two days of history, api.mainnet-beta all of it)
const RPCS = rpcArg ? [rpcArg] : ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
async function mainnetTx(sig) {
  for (const url of RPCS) {
    for (let k = 0; k < 4; k++) {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }] }) }).then((x) => x.json()).catch(() => null);
      if (r?.result) return r.result;
      if (r && !r.error) break;
      await new Promise((res) => setTimeout(res, 2000 * (k + 1)));
    }
  }
  return null;
}

if (anchorSig) {
  const t = await mainnetTx(anchorSig);
  const ix = t?.transaction.message.instructions.find((i) => i.program === 'spl-memo');
  const an = ix && parseArchiveAnchor(typeof ix.parsed === 'string' ? ix.parsed : '');
  const sha = crypto.createHash('sha256').update(fileBytes).digest('hex');
  if (t && !t.meta?.err && an && an.sha256 === sha && an.bytes === fileBytes.length && an.transactions === a.transactions.length && an.checkpoints === a.checkpoints.length) console.log(`✓ this file (sha256 ${sha.slice(0, 16)}…) is the one anchored on Solana mainnet in slot ${t.slot}${t.blockTime ? `, ${new Date(t.blockTime * 1000).toISOString()}` : ''}`);
  else fail(t ? `mainnet transaction ${anchorSig} does not anchor this file (sha256 ${sha})` : `mainnet transaction ${anchorSig} not found`);
}

if (flag === '--mainnet') {
  const rpc = RPCS.join(', ');
  let ok = 0;
  for (const c of a.checkpoints.filter((x) => x.mainnetAnchor)) {
    const t = await mainnetTx(c.mainnetAnchor.sig);
    const ix = t?.transaction.message.instructions.find((i) => i.program === 'spl-memo');
    const an = ix && parseAnchor(typeof ix.parsed === 'string' ? ix.parsed : '');
    if (t && !t.meta?.err && an && an.size === c.size && an.root === c.root && an.tx === c.checkpoint) ok++;
    else fail(`checkpoint ${c.checkpoint}: mainnet anchor ${c.mainnetAnchor.sig} does not name it`);
    await new Promise((res) => setTimeout(res, 250));
  }
  console.log(`✓ ${ok} of ${a.checkpoints.filter((x) => x.mainnetAnchor).length} mainnet anchors name their checkpoint (read from ${rpc})`);
}
console.log(bad ? `\n${bad} problem(s)` : '\nThe archive checks out.');
process.exit(bad ? 1 : 0);
