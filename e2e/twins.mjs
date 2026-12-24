// QUANTUM TWINS + QUANTUM CLAIM, end to end on the REAL Edgenet with a throwaway painter key and a scratch database
// (mainnet is only read). Run: node e2e/twins.mjs   (needs nothing else; EDGE_GENESIS = the running cluster)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgenet-twins-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.PAINTER_SEED_FILE = path.join(dir, 'painter.seed');
process.env.SOLANA_RPC ||= 'https://api.mainnet-beta.solana.com';
const g = await (await fetch('https://edgenet.solana.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }) })).json();
process.env.EDGE_GENESIS = g.result;

const { run, one, now } = await import('../api/db.mjs');
const archive = await import('../api/archive.mjs');
const { painter, ensureFunds } = await import('../api/painter.mjs');
const twins = await import('../api/twins.mjs');
const social = await import('../api/social.mjs');
const edge = await import('../lib/edge.js');
const T = await import('../lib/twin.js');
const { claimStatement, holdersRoot, parseRecord } = await import('../lib/records.js');
const { ed25519 } = await import('@noble/curves/ed25519.js');
const bs58 = (await import('bs58')).default;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ✓ ${m}`); } else { fail++; console.log(`  ✗ ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wallet = () => { const sk = ed25519.utils.randomSecretKey(); return { sk, pk: bs58.encode(ed25519.getPublicKey(sk)) }; };
const pqKey = () => edge.signerFromSeed(edge.newSeed());

await archive.check();
ok(archive.online(), `Edgenet up on genesis ${g.result.slice(0, 8)}…`);
const P = painter();
await ensureFunds(P);
console.log(`painter ${P.addressB58}, db ${process.env.DB_PATH}`);

// a painted token and four holders: A and B have a Quantum ID, C does not, D links one later
const mint = bs58.encode(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
run(`INSERT INTO launches (mint, launcher, name, symbol, metadata_uri, status, created_at, live_at, updated_at, paint_seq, paint_status, paint_grid, paint_tx, paint_slot)
  VALUES (?, ?, 'Twin Test', 'TWIN', 'none', 'live', ?, ?, ?, 1, 'painted', '⬛', 'x', 1)`, mint, wallet().pk, now(), now(), now());
const [A, B, C, D] = [wallet(), wallet(), wallet(), wallet()];
const [kA, kB, kD] = [pqKey(), pqKey(), pqKey()];
const link = (w, k) => run('INSERT INTO pq_ids (wallet, address, post_id, linked_at) VALUES (?, ?, 0, ?) ON CONFLICT(wallet) DO UPDATE SET address = excluded.address', w.pk, k.addressB58, now());
link(A, kA); link(B, kB);
const backup = (list) => Number(run("INSERT INTO edge_records (mint, kind, memo, data, status, tx, slot, created_at, done_at) VALUES (?, 'holders', ?, ?, 'done', ?, 1, ?, ?)",
  mint, `EDGENET HOLDERS v1\nroot: ${holdersRoot(list)}`, JSON.stringify(list), `backup${Math.random()}`, now(), now()).lastInsertRowid);

async function drain(label) {
  // the planner runs each minute in the server: here, again whenever the queue is empty, until it plans nothing
  twins._plan();
  for (let i = 0; i < 120; i++) {
    const r = await twins.tick(P, ensureFunds);
    if (r === 'idle') {
      twins._plan();
      if (!one("SELECT 1 x FROM twin_txs WHERE status IN ('queued', 'sent')")) return;
      continue;
    }
    if (r === 'wait' || r === 'sent') await sleep(1500);
  }
  throw new Error(`${label}: did not settle`);
}
const twin = T.twinAddress(P.addressB58, mint);
async function onChain(k) {
  const a = await edge.rpc('getAccountInfo', [T.holderAccount(P.addressB58, twin, k.addressB58), { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  return a.value?.data?.parsed?.info?.tokenAmount?.amount ?? null;
}

console.log('1. twin created, first sync');
backup([[A.pk, '5000000000'], [C.pk, '3000000000'], [B.pk, '1000000']]);
await drain('first');
const m = await edge.rpc('getAccountInfo', [twin, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
const info = m.value?.data?.parsed?.info;
ok(info?.mintAuthority === P.addressB58, 'twin mint exists, authority = painter');
ok((info?.extensions || []).some((e) => e.extension === 'tokenMetadata' && e.state.symbol === 'qTWIN'), 'twin metadata symbol qTWIN');
ok(await onChain(kA) === '5000000000', 'A holds 5,000 twin');
ok(await onChain(kB) === '1000000', 'B holds 1 twin');
ok(info?.supply === '5001000000', 'supply = what Quantum ID holders hold (C unclaimed)');
let v = twins.forToken(mint, P.addressB58);
ok(v.claimedCount === 2 && v.backup.synced && v.backup.holders === 3, 'token view: 2 of 3 claimed, synced');
ok(twins.forWallet(C.pk, P.addressB58).twins[0]?.state === 'unclaimed', 'C sees an unclaimed twin');

console.log('2. balances move: A sells part, B sells all, C stays, D buys and links');
backup([[C.pk, '3000000000'], [A.pk, '2000000000'], [D.pk, '700000']]);
link(D, kD);
await drain('second');
ok(await onChain(kA) === '2000000000', 'A burned down to 2,000');
ok(await onChain(kB) === '0', 'B burned to 0');
ok(await onChain(kD) === '700000', 'D minted 0.7');
v = twins.forToken(mint, P.addressB58);
ok(v.claimedCount === 2 && v.claimedAmount === '2000700000', 'token view: A + D');

console.log('3. a resent sync never mints twice');
const last = one("SELECT * FROM twin_txs WHERE kind = 'twin-sync' AND status = 'done' ORDER BY id DESC LIMIT 1");
run("UPDATE twin_txs SET status = 'queued', tx = NULL, last_valid = NULL WHERE id = ?", last.id);
await drain('resend');
ok(await onChain(kD) === '700000' && await onChain(kA) === '2000000000', 'balances unchanged after a replay');
ok(one('SELECT error FROM twin_txs WHERE id = ?', last.id).error === 'already on Edgenet', 'replay sent nothing');

console.log('4. quantum claim (server path: snapshot, wallet signature, ML-DSA co-signed on Edgenet)');
const exposure = await import('../api/exposure.mjs');
const snap = await exposure.snapshot(A.pk);
const issued = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const stmt = claimStatement({ wallet: A.pk, address: kA.addressB58, issued, slot: snap.slot, tokens: snap.tokens, lamports: snap.lamports, root: snap.root, listUrl: snap.listUrl });
const sig = bs58.encode(ed25519.sign(new TextEncoder().encode(stmt), A.sk));
let refused = false;
try { await social.prepare({ kind: 'claim', wallet: A.pk, address: kA.addressB58, snapshot: snap.id, issued, walletSig: bs58.encode(ed25519.sign(new TextEncoder().encode(`${stmt}x`), A.sk)) }); } catch { refused = true; }
ok(refused, 'a wallet signature over another statement is refused');
const p = await social.prepare({ kind: 'claim', wallet: A.pk, address: kA.addressB58, snapshot: snap.id, issued, walletSig: sig });
ok(p.memo === `${stmt}\nwallet signature: ${sig}`, 'memo = statement + wallet signature');
ok(Buffer.byteLength(p.memo) <= edge.MAX_COSIGNED_MEMO_BYTES, `memo ${Buffer.byteLength(p.memo)} B fits a co-signed tx`);
const s = await social.submit({ id: p.id, signature: Buffer.from(edge.typedSig(new Uint8Array(Buffer.from(p.message, 'base64')), kA)).toString('base64') });
let landed = null;
for (let i = 0; i < 30 && !landed; i++) { await sleep(1500); landed = await edge.rpc('getTransaction', [s.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]); }
const raw = Uint8Array.from(Buffer.from(landed.transaction[0], 'base64'));
const r = edge.inspectV2(raw);
ok(r.ok && r.sigs.length === 2 && r.sigs[1].signer === kA.addressB58, 'claim landed on Edgenet: painter + Quantum ID key, both ML-DSA-44 valid');
ok(parseRecord(r.text)['holdings root'] === snap.root, 'claim names the snapshot root');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
