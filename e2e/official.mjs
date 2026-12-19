// The launch gate: closed for everyone but OFFICIAL_WALLET until that wallet's first pump.fun create lands, then open.
// Two runs on a LOCAL validator (pump.fun cloned): A) the official wallet launches straight on pump.fun (the watcher lists
// it from the chain), B) it launches through this site. Run e2e/validator.sh first. Paints on the real Edgenet.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import sharp from 'sharp';
import { createV2Ix, bondingCurveAddress, holderRewardsAddress, decodeBondingCurve } from '../lib/pump.mjs';
import { PublicKey } from '@solana/web3.js';
const curveOf = async (m) => decodeBondingCurve((await conn.getAccountInfo(bondingCurveAddress(new PublicKey(m)), 'confirmed')).data);

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCAL = process.env.LOCAL_RPC || 'http://127.0.0.1:8941';
const conn = new Connection(LOCAL, 'confirmed');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ✓ ${m}`); } else { fail++; console.log(`  ✗ ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const png = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#000"/><rect x="60" y="60" width="136" height="136" fill="#9945ff"/></svg>')).png().toBuffer();
const imageData = `data:image/png;base64,${png.toString('base64')}`;
// metadata host for the direct pump.fun launch
const meta = http.createServer((req, res) => {
  if (req.url === '/logo.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); return; }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ name: 'Edgenet', symbol: 'EDGE', description: 'official', image: 'http://127.0.0.1:5629/logo.png' }));
}).listen(5629);

const children = [];
process.on('exit', () => children.forEach((c) => c.kill())); // a crashed run never leaves a server holding the port
async function server(port, officialWallet, keys = 1, pollMs = '1500') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edgenet-official-'));
  const inbox = path.join(tmp, 'vanity');
  fs.mkdirSync(inbox);
  for (const f of fs.readdirSync(path.join(ROOT, 'keys/e2e')).filter((x) => x.endsWith('edge.json')).slice(0, keys)) fs.renameSync(path.join(ROOT, 'keys/e2e', f), path.join(inbox, f));
  const p = spawn(process.execPath, ['api/server.mjs'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), SOLANA_RPC: LOCAL, DB_PATH: path.join(tmp, 'db.db'), PIN_STUB: '1', OFFICIAL_WALLET: officialWallet, OFFICIAL_POLL_MS: pollMs, PAINT_INTERVAL_MS: '1500', PRIORITY_MICROLAMPORTS: '1000', LAUNCH_OPEN: '', VANITY_DIR: inbox, VANITY_GRIND: '0' },
  });
  children.push(p);
  let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {} await sleep(250); }
  const api = async (q, body) => { const r = await fetch(base + q, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  return { api, stop: () => p.kill(), log: () => log };
}
const funded = async () => { const k = Keypair.generate(); await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 3 * LAMPORTS_PER_SOL), 'confirmed'); return k; };
const waitFor = async (fn, ms = 60_000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(1000); } return null; };

try {
  console.log('A) official wallet launches straight on pump.fun');
  {
    const owner = await funded(), stranger = await funded();
    const s = await server(5627, owner.publicKey.toBase58());
    let cfg = (await s.api('/api/config')).body;
    ok(cfg.launchOpen === false, 'launching closed at start');
    ok((await s.api(`/api/config?wallet=${owner.publicKey.toBase58()}`)).body.launchOpen === true, 'open for the official wallet only');
    const st = await s.api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'Early', symbol: 'EARLY', imageData });
    ok(st.status === 503, `a stranger is refused while closed (${st.body.error})`);
    // a transaction that merely MENTIONS the wallet (a transfer to it) must not open anything
    const { SystemProgram } = await import('@solana/web3.js');
    const bh = (await conn.getLatestBlockhash()).blockhash;
    const t = new VersionedTransaction(new TransactionMessage({ payerKey: stranger.publicKey, recentBlockhash: bh, instructions: [SystemProgram.transfer({ fromPubkey: stranger.publicKey, toPubkey: owner.publicKey, lamports: 1000 })] }).compileToV0Message());
    t.sign([stranger]); await conn.confirmTransaction(await conn.sendTransaction(t), 'confirmed');
    await sleep(4000);
    ok((await s.api('/api/config')).body.launchOpen === false, 'a transfer to the wallet does not open launching');
    // a create of ANOTHER coin by the official wallet (a test) must not open anything
    const other = Keypair.generate();
    const oix = await createV2Ix(conn, { mint: other.publicKey, user: owner.publicKey, name: 'Test', symbol: 'TEST', uri: 'http://127.0.0.1:5629/meta.json', creator: owner.publicKey, holderRewards: true });
    const otx = new VersionedTransaction(new TransactionMessage({ payerKey: owner.publicKey, recentBlockhash: (await conn.getLatestBlockhash()).blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), oix] }).compileToV0Message());
    otx.sign([owner, other]); await conn.confirmTransaction(await conn.sendTransaction(otx), 'confirmed');
    await sleep(5000);
    cfg = (await s.api('/api/config')).body;
    ok(cfg.launchOpen === false && !cfg.official, 'another coin of the official wallet ($TEST) does not open launching');
    // the real create, signed by the official wallet, outside this site
    const mint = Keypair.generate();
    const ix = await createV2Ix(conn, { mint: mint.publicKey, user: owner.publicKey, name: 'Edgenet', symbol: 'EDGE', uri: 'http://127.0.0.1:5629/meta.json', creator: owner.publicKey, holderRewards: true });
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: owner.publicKey, recentBlockhash: (await conn.getLatestBlockhash()).blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ix] }).compileToV0Message());
    tx.sign([owner, mint]); await conn.confirmTransaction(await conn.sendTransaction(tx), 'confirmed');
    cfg = await waitFor(async () => { const c = (await s.api('/api/config')).body; return c.launchOpen ? c : null; }, 30_000);
    ok(cfg?.launchOpen === true, 'launching OPEN after the official create');
    ok(cfg?.official?.mint === mint.publicKey.toBase58(), 'official = that coin');
    const coin = await waitFor(async () => { const c = (await s.api(`/api/coins/${mint.publicKey.toBase58()}`)).body; return c.paint?.status === 'painted' ? c : null; }, 90_000);
    ok(coin?.paint?.seq === 1, `official coin painted first (#${coin?.paint?.seq}, block ${coin?.paint?.slot})`);
    ok(coin?.holderRewards === true, 'holder rewards read from its create');
    const after = await s.api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'After', symbol: 'AFTER', imageData });
    ok(after.status === 200, `a stranger can launch now (${after.body.error || 'prepared'})`);
    if (fail) console.log(s.log().slice(-3000));
    s.stop();
  }
  console.log('B) official wallet launches through the site');
  {
    const owner = await funded(), stranger = await funded();
    // the poll is set to 10 minutes: only the site's own go-live hook can open launching within this test
    const s = await server(5628, owner.publicKey.toBase58(), 2, '600000');
    ok((await s.api(`/api/config?wallet=${owner.publicKey.toBase58()}`)).body.holderRewards === false, 'the first coin is offered WITHOUT holder rewards');
    ok((await s.api(`/api/config?wallet=${stranger.publicKey.toBase58()}`)).body.holderRewards === true, 'anyone else: holder rewards');
    const wrong = await s.api('/api/launch/prepare', { wallet: owner.publicKey.toBase58(), name: 'Test', symbol: 'TEST', imageData });
    ok(wrong.status === 409, `the official wallet may launch only $EDGE first (${wrong.body.error})`);
    const prep = await s.api('/api/launch/prepare', { wallet: owner.publicKey.toBase58(), name: 'Edgenet', symbol: 'EDGE', imageData });
    ok(prep.status === 200, `the official wallet may launch while closed (${prep.body.error || 'prepared'})`);
    ok(prep.body.mint?.endsWith('edge'), `official CA ends in edge (${prep.body.mint})`);
    const tx = VersionedTransaction.deserialize(Buffer.from(prep.body.transaction, 'base64'));
    tx.sign([owner]);
    const sub = await s.api('/api/launch/submit', { mint: prep.body.mint, transaction: Buffer.from(tx.serialize()).toString('base64') });
    ok(sub.body.status === 'live', 'live');
    const cfg = await waitFor(async () => { const c = (await s.api('/api/config')).body; return c.launchOpen ? c : null; }, 30_000);
    ok(cfg?.official?.mint === prep.body.mint, 'official + open after a site launch, without waiting for the poll');
    const c1 = await curveOf(prep.body.mint);
    ok(c1.is_holder_reward === false && c1.creator.equals(owner.publicKey), `first coin on chain: creator = the official wallet (${c1.creator.toBase58().slice(0, 8)}…), no holder rewards`);
    const coin = (await s.api(`/api/coins/${prep.body.mint}`)).body;
    ok(coin.official && coin.holderRewards === false && coin.proof?.rewardsAccount === owner.publicKey.toBase58() && coin.proof?.launchTxUrl, 'coin page: first coin, creator rewards to the launcher, launch tx linked');
    // after: every coin, the official wallet's too, pays holders
    ok((await s.api(`/api/config?wallet=${owner.publicKey.toBase58()}`)).body.holderRewards === true, 'after go-live the official wallet gets holder rewards too');
    const p2 = await s.api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'Second', symbol: 'SECOND', imageData });
    ok(p2.status === 200 && p2.body.holderRewards === true, `a stranger launches with holder rewards (${p2.body.error || p2.body.mint})`);
    const t2 = VersionedTransaction.deserialize(Buffer.from(p2.body.transaction, 'base64')); t2.sign([stranger]);
    const s2 = await s.api('/api/launch/submit', { mint: p2.body.mint, transaction: Buffer.from(t2.serialize()).toString('base64') });
    const c2 = s2.body.status === 'live' ? await curveOf(p2.body.mint) : null;
    ok(c2?.is_holder_reward === true && c2.creator.equals(holderRewardsAddress(new PublicKey(p2.body.mint))), 'second coin on chain: holder rewards, creator = holder-rewards PDA');
    const coin2 = (await s.api(`/api/coins/${p2.body.mint}`)).body;
    ok(!coin2.official && coin2.holderRewards && coin2.proof?.rewardsAccount === holderRewardsAddress(new PublicKey(p2.body.mint)).toBase58(), 'coin page: holder rewards account linked');
    if (fail) console.log(s.log().slice(-3000));
    s.stop();
  }
} catch (e) { console.error(e); fail++; }
meta.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
