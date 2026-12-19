// End to end: a launch on a LOCAL validator with pump.fun cloned (no real money) → live → painted on the REAL Edgenet
// (free test SOL). Run: e2e/validator.sh in one shell, then `node e2e/run.mjs`.
// Starts its own server on :5619 with a throwaway database, LAUNCH_OPEN=1, PIN_STUB=1.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Connection, Keypair, LAMPORTS_PER_SOL, VersionedTransaction } from '@solana/web3.js';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCAL = process.env.LOCAL_RPC || 'http://127.0.0.1:8941';
const PORT = 5619, BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edgepaint-e2e-'));
// ONE `edge` key from the local pool (moved, so it is never shipped to the server): the second launch must find the pool empty
const inbox = path.join(tmp, 'vanity');
fs.mkdirSync(inbox);
const spare = fs.readdirSync(path.join(ROOT, 'keys/e2e')).filter((f) => f.endsWith('edge.json'));
if (!spare.length) throw new Error('no edge key in keys/e2e: tools/grind/target/release/edgepad-grind edge 4 6 keys/e2e');
fs.renameSync(path.join(ROOT, 'keys/e2e', spare[0]), path.join(inbox, spare[0]));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ✓ ${m}`); } else { fail++; console.log(`  ✗ ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (p, body) => {
  const r = await fetch(BASE + p, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

const server = spawn(process.execPath, ['api/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), SOLANA_RPC: LOCAL, DB_PATH: path.join(tmp, 'e2e.db'), LAUNCH_OPEN: '1', PIN_STUB: '1', PAINT_INTERVAL_MS: '1500', PRIORITY_MICROLAMPORTS: '1000', VANITY_DIR: inbox, VANITY_GRIND: '0', OFFICIAL_WATCH: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });
const done = (code) => { server.kill(); console.log(`\n${pass} passed, ${fail} failed`); if (fail) console.log(log.slice(-3000)); process.exit(code); };

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await sleep(250); }
  const conn = new Connection(LOCAL, 'confirmed');
  const user = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(user.publicKey, 5 * LAMPORTS_PER_SOL), 'confirmed');

  // a logo: blue disc on purple with a white bar
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#7a2cff"/><circle cx="128" cy="128" r="90" fill="#1060ff"/><rect x="70" y="118" width="116" height="20" fill="#fff"/></svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  const imageData = `data:image/png;base64,${png.toString('base64')}`;

  console.log('preview');
  const pv = await api('/api/paint/preview', { imageData });
  ok(pv.status === 200 && pv.body.rows?.length === 25, `preview is 25 rows (${pv.body.rows?.length})`);
  ok([...pv.body.rows[12]].filter((c) => c === '🟦').length > 5, 'preview row 12 has blue squares');

  console.log('refusals');
  const bad = await api('/api/launch/prepare', { wallet: user.publicKey.toBase58(), name: 'X', symbol: 'bad ticker', imageData });
  ok(bad.status === 400, `a bad ticker is refused (${bad.body.error})`);
  const noImg = await api('/api/launch/prepare', { wallet: user.publicKey.toBase58(), name: 'X', symbol: 'NOIMG' });
  ok(noImg.status === 400, 'no logo is refused');

  console.log('launch');
  const prep = await api('/api/launch/prepare', { wallet: user.publicKey.toBase58(), name: 'Edge Test', symbol: 'EDGT', description: 'e2e', imageData });
  ok(prep.status === 200 && prep.body.transaction, `prepare (${prep.body.error || prep.body.mint})`);
  ok(prep.body.mint?.endsWith('edge'), `CA ends in edge (${prep.body.mint})`);
  const again1 = await api('/api/launch/prepare', { wallet: user.publicKey.toBase58(), name: 'Edge Test', symbol: 'EDGT', description: 'e2e', imageData });
  ok(again1.body.mint === prep.body.mint, 'the same wallet preparing again gets its own key back');
  const tx = VersionedTransaction.deserialize(Buffer.from(prep.body.transaction, 'base64'));
  // a tampered tx (different message) is refused
  const other = VersionedTransaction.deserialize(Buffer.from(prep.body.transaction, 'base64'));
  other.message.recentBlockhash = Keypair.generate().publicKey.toBase58();
  other.sign([user]);
  const tam = await api('/api/launch/submit', { mint: prep.body.mint, transaction: Buffer.from(other.serialize()).toString('base64') });
  ok(tam.status === 400, `a different transaction is refused (${tam.body.error})`);
  tx.sign([user]);
  const sub = await api('/api/launch/submit', { mint: prep.body.mint, transaction: Buffer.from(tx.serialize()).toString('base64') });
  ok(sub.status === 200 && sub.body.status === 'live', `submit → live (${sub.body.status || sub.body.error})`);
  // holder rewards are on, read back from pump.fun's own account: the curve's creator is the holder-rewards PDA
  const { bondingCurveAddress, holderRewardsAddress, decodeBondingCurve } = await import('../lib/pump.mjs');
  const { PublicKey } = await import('@solana/web3.js');
  const mintPk = new PublicKey(prep.body.mint);
  const curve = decodeBondingCurve((await conn.getAccountInfo(bondingCurveAddress(mintPk))).data);
  ok(curve.is_holder_reward === true, `curve.is_holder_reward = ${curve.is_holder_reward}`);
  ok(curve.creator.equals(holderRewardsAddress(mintPk)), `creator = holder-rewards PDA (${curve.creator.toBase58().slice(0, 8)}…), not the launcher`);

  const other2 = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(other2.publicKey, LAMPORTS_PER_SOL), 'confirmed');
  const empty = await api('/api/launch/prepare', { wallet: other2.publicKey.toBase58(), name: 'Second', symbol: 'SECND', imageData });
  ok(empty.status === 503 && /edge address/.test(empty.body.error), `pool empty → refused before pinning (${empty.body.error})`);
  const again = await api('/api/launch/prepare', { wallet: Keypair.generate().publicKey.toBase58(), name: 'Dup', symbol: 'EDGT', imageData });
  ok(again.status === 409 || again.status === 400, `the same ticker is locked (${again.body.error})`);

  console.log('painting on Edgenet');
  let coin;
  for (let i = 0; i < 60; i++) {
    coin = (await api(`/api/coins/${prep.body.mint}`)).body;
    if (coin.paint?.status === 'painted' || coin.paint?.status === 'failed') break;
    await sleep(1500);
  }
  ok(coin.paint?.status === 'painted', `painted (${coin.paint?.status}${coin.paint?.status === 'failed' ? '' : ''})`);
  ok(coin.paint?.seq === 1, 'first in line: #1');
  ok(coin.paint?.grid?.length === 25, 'coin page carries the grid');
  if (coin.paint?.tx) {
    const r = await fetch('https://edgenet.solana.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [coin.paint.tx, { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'confirmed' }] }) }).then((x) => x.json());
    const raw = Buffer.from(r.result.transaction[0], 'base64');
    ok(raw[0] === 130, 'Edgenet tx is version 2');
    ok(raw[raw.length - 3734] === 1, 'signed with ML-DSA-44');
    const memo = raw.toString('utf8');
    ok(memo.includes(`$EDGT ${prep.body.mint}`) && memo.includes(coin.paint.grid[12]), 'memo carries the header and the grid');
    ok(coin.paint.bytes === raw.length, `size recorded (${raw.length} B)`);
    console.log(`  explorer: ${coin.paint.txUrl}  block ${coin.paint.slot} alone=${coin.paint.alone}`);
  }
  const list = (await api('/api/coins?sort=painted')).body;
  ok(list.length === 1 && list[0].grid?.length === 25, 'board lists the painted coin');
  done(fail ? 1 : 0);
} catch (e) {
  console.error(e);
  fail++;
  done(1);
}
