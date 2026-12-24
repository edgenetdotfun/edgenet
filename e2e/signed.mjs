// SIGNED LAUNCHES (post-quantum deployer record), end to end on the REAL Edgenet: throwaway painter, scratch database,
// two wallets linking ONE Quantum ID key through the real ID flow, each signing its own launch. Run: node e2e/signed.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgenet-signed-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.PAINTER_SEED_FILE = path.join(dir, 'painter.seed');
const g = await (await fetch('https://edgenet.solana.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }) })).json();
process.env.EDGE_GENESIS = g.result;

const { run, now } = await import('../api/db.mjs');
const archive = await import('../api/archive.mjs');
const { painter, ensureFunds } = await import('../api/painter.mjs');
const social = await import('../api/social.mjs');
const coins = await import('../api/coins.mjs');
const edge = await import('../lib/edge.js');
const { ed25519 } = await import('@noble/curves/ed25519.js');
const bs58 = (await import('bs58')).default;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ✓ ${m}`); } else { fail++; console.log(`  ✗ ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wallet = () => { const sk = ed25519.utils.randomSecretKey(); return { sk, pk: bs58.encode(ed25519.getPublicKey(sk)) }; };
const refuses = async (fn) => { try { await fn(); return false; } catch { return true; } };

await archive.check();
ok(archive.online(), 'Edgenet up');
await ensureFunds(painter());
const key = edge.signerFromSeed(edge.newSeed());
const [W1, W2, X] = [wallet(), wallet(), wallet()];

/** prepare → sign with the key → submit → wait until it settled (what the browser does) */
async function act(body) {
  const p = await social.prepare({ ...body, address: key.addressB58 });
  const r = await social.submit({ id: p.id, signature: Buffer.from(edge.typedSig(new Uint8Array(Buffer.from(p.message, 'base64')), key)).toString('base64') });
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    const t = await edge.rpc('getTransaction', [r.tx, { commitment: 'confirmed', maxSupportedTransactionVersion: 2, encoding: 'base64' }]);
    if (t) { run("UPDATE pq_posts SET status = 'done', slot = ?, done_at = ? WHERE id = ?", t.slot, now(), p.id); if (body.kind === 'id') run('INSERT INTO pq_ids (wallet, address, post_id, linked_at) VALUES (?, ?, ?, ?) ON CONFLICT(wallet) DO UPDATE SET address = excluded.address, post_id = excluded.post_id', body.wallet, key.addressB58, p.id, now()); return { ...p, tx: r.tx, raw: t }; }
  }
  throw new Error('not landed');
}
async function link(w) {
  const issued = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const sig = ed25519.sign(new TextEncoder().encode(social.idStatement(w.pk, key.addressB58, issued)), w.sk);
  return act({ kind: 'id', wallet: w.pk, issued, walletSig: bs58.encode(sig) });
}
const token = (w, sym) => {
  const mint = bs58.encode(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
  run(`INSERT INTO launches (mint, launcher, name, symbol, metadata_uri, status, sig, created_at, live_at, updated_at) VALUES (?, ?, ?, ?, 'none', 'live', ?, ?, ?, ?)`,
    mint, w.pk, `${sym} Token`, sym, `launchsig${sym}`, now(), now(), now());
  return mint;
};

console.log('1. wallet 1 links the key and signs its launch');
await link(W1);
const m1 = token(W1, 'ONE');
ok(await refuses(() => social.prepare({ kind: 'pqlaunch', wallet: X.pk, address: key.addressB58, mint: m1 })), 'a wallet that did not launch it is refused');
const s1 = await act({ kind: 'pqlaunch', wallet: W1.pk, mint: m1 });
ok(s1.memo === `EDGENET SIGNED LAUNCH v1\ntoken: $ONE ${m1}\ndeployer: ${W1.pk}\nedgenet key: ${key.addressB58}\nlaunch tx: launchsigONE`, 'memo names token, deployer, key and launch tx');
const v1 = edge.inspectV2(Uint8Array.from(Buffer.from(s1.raw.transaction[0], 'base64')));
ok(v1.ok && v1.sigs[1].signer === key.addressB58, 'landed on Edgenet, signed by the deployer\'s ML-DSA-44 key');
ok(await refuses(() => social.prepare({ kind: 'pqlaunch', wallet: W1.pk, address: key.addressB58, mint: m1 })), 'a second signature of the same launch is refused');
ok((await coins.get(m1)).pqSigned === key.addressB58, 'token view carries the signing key');

console.log('2. the same key linked to wallet 2, which signs its own launch');
const m2 = token(W2, 'TWO');
ok(await refuses(() => social.prepare({ kind: 'pqlaunch', wallet: W2.pk, address: key.addressB58, mint: m2 })), 'refused before wallet 2 linked the key');
await link(W2);
await act({ kind: 'pqlaunch', wallet: W2.pk, mint: m2 });
const d = social.deployer(key.addressB58);
ok(d.launches.length === 2 && d.wallets.length === 2, 'deployer record: 2 launches from 2 wallets');
const o = social.deployerOf(m1);
ok(o.signed.address === key.addressB58 && o.launches === 2 && o.wallets === 2, 'token 1 shows the key\'s whole record');
ok(!(await coins.get(token(X, 'THREE'))).pqSigned, 'an unsigned token shows no badge');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
