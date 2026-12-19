// Dev buys on a LOCAL validator (pump.fun cloned; run e2e/validator.sh first). The launcher's first buy rides in the create
// transaction through Edgenet's own lookup table (made here, like scripts/make-lut.mjs does on mainnet).
// A) the first coin (official wallet, creator rewards to it) with a dev buy  B) a holder-rewards coin with a dev buy,
// longest name and ticker (the transaction only fits through the table).
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, VersionedTransaction } from '@solana/web3.js';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCAL = 'http://127.0.0.1:8941';
const conn = new Connection(LOCAL, 'confirmed');
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edgepad-devbuy-'));
const DB = path.join(tmp, 'db.db'), inbox = path.join(tmp, 'vanity');
fs.mkdirSync(inbox);
console.log('grinding 2 edge keys…');
execFileSync(path.join(ROOT, 'tools/grind/target/release/edgepad-grind'), ['edge', '2', '6', inbox], { stdio: 'ignore' });

// the lookup table, made the way scripts/make-lut.mjs makes it on mainnet
process.env.SOLANA_RPC = LOCAL; process.env.DB_PATH = DB; process.env.LUT_KEY_FILE = path.join(tmp, 'lut.json');
const { authorityKey, ensureLaunchLut } = await import('../scripts/make-lut.mjs');
const auth = authorityKey();
await conn.confirmTransaction(await conn.requestAirdrop(auth.publicKey, LAMPORTS_PER_SOL), 'confirmed');
const lut = await ensureLaunchLut({ log: () => {} });
ok(Boolean(lut), `lookup table made and frozen (${lut})`);
await sleep(1500);

const owner = Keypair.generate(), stranger = Keypair.generate();
for (const k of [owner, stranger]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 5 * LAMPORTS_PER_SOL), 'confirmed');
const p = spawn(process.execPath, ['api/server.mjs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: '5633', SOLANA_RPC: LOCAL, DB_PATH: DB, PIN_STUB: '1', OFFICIAL_WALLET: owner.publicKey.toBase58(), OFFICIAL_POLL_MS: '600000', PAINTER: '0', VANITY_DIR: inbox, VANITY_GRIND: '0', PRIORITY_MICROLAMPORTS: '1000', LAUNCH_OPEN: '' } });
let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
const base = 'http://127.0.0.1:5633';
for (let i = 0; i < 40; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {} await sleep(250); }
const api = async (q, body) => { const r = await fetch(base + q, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#9945ff' } }).png().toBuffer();
const imageData = `data:image/png;base64,${png.toString('base64')}`;
const { holderRewardsAddress, bondingCurveAddress, decodeBondingCurve, ata } = await import('../lib/pump.mjs');

async function launch(k, form) {
  const prep = await api('/api/launch/prepare', { wallet: k.publicKey.toBase58(), imageData, ...form });
  if (prep.status !== 200) return { prep };
  const tx = VersionedTransaction.deserialize(Buffer.from(prep.body.transaction, 'base64'));
  tx.sign([k]);
  const sub = await api('/api/launch/submit', { mint: prep.body.mint, transaction: Buffer.from(tx.serialize()).toString('base64') });
  const bal = await conn.getTokenAccountBalance(ata(k.publicKey, new PublicKey(prep.body.mint))).then((r) => BigInt(r.value.amount)).catch(() => 0n);
  const curve = decodeBondingCurve((await conn.getAccountInfo(bondingCurveAddress(new PublicKey(prep.body.mint)), 'confirmed')).data);
  return { prep, sub, tx, bal, curve };
}
try {
  ok((await api('/api/config')).body.devBuy?.ready === true, 'config: dev buys ready');
  const q = (await api('/api/launch/devbuy?sol=1')).body;
  ok(q.pct > 1 && q.pct < 10, `quote: 1 SOL ≈ ${q.pct}% of the supply`);
  console.log('A) first coin with a 1 SOL dev buy');
  const a = await launch(owner, { name: 'Edgenet', symbol: 'EDGE', devBuySol: 1 });
  ok(a.sub?.body.status === 'live', `live (${a.prep.body.error || a.sub?.body.error || a.prep.body.mint})`);
  ok(a.curve && !a.curve.is_holder_reward && a.curve.creator.equals(owner.publicKey), 'creator rewards to the official wallet');
  const want = BigInt(q.tokens);
  ok(a.bal >= (want * 97n) / 100n, `the launcher holds the dev buy: ${(Number(a.bal) / 1e12).toFixed(2)}M tokens`);
  console.log('B) holder-rewards coin, longest name and ticker, 2.5 SOL dev buy');
  const b = await launch(stranger, { name: 'Q'.repeat(32), symbol: 'ABCDEFGHIJ', devBuySol: 2.5, website: 'https://example.com/a-fairly-long-website-path' });
  ok(b.sub?.body.status === 'live', `live (${b.prep.body.error || b.sub?.body.error || b.prep.body.mint})`);
  ok(b.tx?.message.addressTableLookups.length === 1, `the transaction goes through the lookup table (${b.tx?.serialize().length} B)`);
  ok(b.curve?.is_holder_reward && b.curve.creator.equals(holderRewardsAddress(new PublicKey(b.prep.body.mint))), 'holder rewards kept');
  ok(b.bal > 0n, `the launcher holds the dev buy: ${(Number(b.bal) / 1e12).toFixed(2)}M tokens`);
  const coin = (await api(`/api/coins/${b.prep.body.mint}`)).body;
  ok(coin.devBuySol === 2.5, 'coin page shows the dev buy');
  const big = await api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'Big', symbol: 'BIG', imageData, devBuySol: 51 });
  ok(big.status === 400, `over the cap refused (${big.body.error})`);
  const broke = await api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'Broke', symbol: 'BROKE', imageData, devBuySol: 40 });
  ok(broke.status === 400 && /needs about/.test(broke.body.error), `more than the wallet holds refused (${broke.body.error})`);
} catch (e) { console.error(e); fail++; }
if (fail) console.log(log.slice(-2500));
p.kill();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
