// $EDGE pairs on a LOCAL validator (pump.fun + PumpSwap cloned; run e2e/clone-list.mjs once, then e2e/validator.sh).
// Before $EDGE: no pair option. $EDGE launches (SOL, official wallet) → the option appears, the server makes the pair lookup
// table by itself → tokens launch paired with $EDGE, with and without a dev buy (SOL → $EDGE → token in the create
// transaction), priced through $EDGE. Then $EDGE "graduated": the official token is pointed at a cloned mainnet coin on its
// PumpSwap pool, and a paired dev-buy launch goes through the pool.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCAL = 'http://127.0.0.1:8941';
const POOL_STANDIN = '2iZtaWJara4LjEXzd739G5DhW293tH2mdcokqXwTpump';
const conn = new Connection(LOCAL, 'confirmed');
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edgepad-pairs-'));
const DB = path.join(tmp, 'db.db'), inbox = path.join(tmp, 'vanity');
fs.mkdirSync(inbox);
console.log('grinding 8 edge keys…');
execFileSync(path.join(ROOT, 'tools/grind/target/release/edgepad-grind'), ['edge', '8', '6', inbox], { stdio: 'ignore' });

process.env.SOLANA_RPC = LOCAL; process.env.DB_PATH = DB; process.env.LUT_KEY_FILE = path.join(tmp, 'lut.json');
const { authorityKey, ensureLaunchLut } = await import('../scripts/make-lut.mjs');
const auth = authorityKey();
await conn.confirmTransaction(await conn.requestAirdrop(auth.publicKey, 2 * LAMPORTS_PER_SOL), 'confirmed');
ok(Boolean(await ensureLaunchLut({ log: () => {} })), 'launch lookup table made');
await sleep(1500);

const owner = Keypair.generate(), stranger = Keypair.generate();
for (const k of [owner, stranger]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 20 * LAMPORTS_PER_SOL), 'confirmed');
const p = spawn(process.execPath, ['api/server.mjs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: '5634', SOLANA_RPC: LOCAL, DB_PATH: DB, PIN_STUB: '1', OFFICIAL_WALLET: owner.publicKey.toBase58(), OFFICIAL_POLL_MS: '600000', PAINTER: '0', VANITY_DIR: inbox, VANITY_GRIND: '0', PRIORITY_MICROLAMPORTS: '1000', LAUNCH_OPEN: '', PAIR_LUT_POLL_MS: '1500' } });
let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
const base = 'http://127.0.0.1:5634';
for (let i = 0; i < 40; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {} await sleep(250); }
const api = async (q, body) => { const r = await fetch(base + q, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#9945ff' } }).png().toBuffer();
const imageData = `data:image/png;base64,${png.toString('base64')}`;
const { holderRewardsAddress, bondingCurveAddress, decodeBondingCurve, ata, TOKEN_2022 } = await import('../lib/pump.mjs');
const { ataIdempotentIx } = await import('../lib/pump.mjs');
const { setKv } = await import('../api/db.mjs');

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
const waitFor = async (fn, ms) => { for (let t = 0; t < ms; t += 500) { if (await fn()) return true; await sleep(500); } return false; };
try {
  console.log('before $EDGE');
  ok((await api('/api/config')).body.pairs?.edge === null, 'config: no pair option');
  const early = await api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'Early', symbol: 'EARLY', imageData, pair: 'edge' });
  ok([409, 503].includes(early.status), `pairing before $EDGE refused (${early.body.error})`);
  const self = await api('/api/launch/prepare', { wallet: owner.publicKey.toBase58(), name: 'Edgenet', symbol: 'EDGE', imageData, pair: 'edge' });
  ok(self.status === 409, `$EDGE paired with $EDGE refused (${self.body.error})`);

  console.log('A) $EDGE launches (SOL, 1 SOL dev buy)');
  const a = await launch(owner, { name: 'Edgenet', symbol: 'EDGE', devBuySol: 1 });
  ok(a.sub?.body.status === 'live', `live (${a.prep.body.error || a.sub?.body.error || a.prep.body.mint})`);
  const EDGE = a.prep.body.mint;
  const cfg = (await api('/api/config')).body.pairs?.edge;
  ok(cfg?.mint === EDGE && cfg.symbol === 'EDGE' && cfg.ready, 'config: the $EDGE option appears');
  ok(await waitFor(async () => (await api('/api/config')).body.pairs?.edge?.devBuy === true, 60_000), 'the server made the pair lookup table by itself');
  console.log(log.split('\n').filter((l) => l.includes('[pairs]')).map((l) => `    ${l}`).join('\n'));

  console.log('B) paired with $EDGE, no dev buy');
  const b = await launch(stranger, { name: 'Paired', symbol: 'PAIR', pair: 'edge' });
  ok(b.sub?.body.status === 'live', `live (${b.prep.body.error || b.sub?.body.error || b.prep.body.mint})`);
  ok(b.curve?.quote_mint.toBase58() === EDGE, 'its curve trades against $EDGE');
  ok(b.curve?.is_holder_reward && b.curve.creator.equals(holderRewardsAddress(new PublicKey(b.prep.body.mint))), 'holder rewards on (paid in $EDGE)');
  ok(b.prep.body.pair === EDGE, 'prepare names the pair');

  console.log('C) paired with $EDGE, 0.5 SOL dev buy, longest name and ticker');
  const q = (await api('/api/launch/devbuy?sol=0.5&pair=edge')).body;
  const qSol = (await api('/api/launch/devbuy?sol=0.5')).body;
  // pump.fun opens a $EDGE pair at what ~85 SOL buys of $EDGE, price impact included: on a young $EDGE the same SOL buys MORE
  ok(q.pct > 0 && Number(q.tokens) > 0, `quote through $EDGE: ${q.pct}% (a SOL pair: ${qSol.pct}%)`);
  const solBefore = await conn.getBalance(stranger.publicKey);
  const c = await launch(stranger, { name: 'Q'.repeat(32), symbol: 'ABCDEFGHIJ', devBuySol: 0.5, pair: 'edge', website: 'https://example.com/a-fairly-long-website-path' });
  ok(c.sub?.body.status === 'live', `live (${c.prep.body.error || c.sub?.body.error || c.prep.body.mint})`);
  ok(c.tx?.message.addressTableLookups.length === 2, `through both lookup tables (${c.tx?.serialize().length} B)`);
  ok(c.curve?.quote_mint.toBase58() === EDGE, 'its curve trades against $EDGE');
  ok(c.bal >= (BigInt(q.tokens) * 97n) / 100n && c.bal <= (BigInt(q.tokens) * 110n) / 100n, `the launcher holds the dev buy: ${(Number(c.bal) / 1e12).toFixed(2)}M tokens (quoted ${(Number(q.tokens) / 1e12).toFixed(2)}M)`);
  const wsol = await conn.getAccountInfo(ata(stranger.publicKey, new PublicKey('So11111111111111111111111111111111111111112'), new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')));
  ok(!wsol, 'the wrapped-SOL account is closed again');
  const spent = (solBefore - (await conn.getBalance(stranger.publicKey))) / 1e9;
  ok(spent > 0.5 && spent < 0.5 + 0.03, `the wallet spent ${spent.toFixed(4)} SOL (0.5 + the launch)`);
  const coin = (await api(`/api/coins/${c.prep.body.mint}`)).body;
  ok(coin.pair?.mint === EDGE && coin.pair.symbol === 'EDGE', 'the token page names its pair');

  console.log('pricing');
  const caps = await waitFor(async () => {
    const x = (await api('/api/explore?board=curve&sort=new')).body.coins || [];
    const pc = x.find((t) => t.mint === c.prep.body.mint), ec = x.find((t) => t.mint === EDGE);
    return pc?.cap?.capSol > 0 && ec?.cap?.capSol > 0 && (console.log(`    $EDGE ${ec.cap.capSol.toFixed(2)} SOL, paired token ${pc.cap.capSol.toFixed(2)} SOL (${pc.cap.capPair?.toFixed(0)} $EDGE)`), true);
  }, 35_000);
  ok(caps, 'a paired token has a market cap in SOL, through $EDGE');

  console.log('D) a griefed mint is skipped');
  const d1 = await api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'Grief', symbol: 'GRIEF', imageData, pair: 'edge' });
  const m1 = new PublicKey(d1.body.mint);
  // someone makes the new curve's $EDGE account before the launch lands
  const grief = ataIdempotentIx(owner.publicKey, bondingCurveAddress(m1), new PublicKey(EDGE), TOKEN_2022);
  const { blockhash } = await conn.getLatestBlockhash();
  const gtx = new VersionedTransaction(new TransactionMessage({ payerKey: owner.publicKey, recentBlockhash: blockhash, instructions: [grief] }).compileToV0Message());
  gtx.sign([owner]);
  await conn.confirmTransaction(await conn.sendTransaction(gtx), 'confirmed');
  const d2 = await api('/api/launch/prepare', { wallet: stranger.publicKey.toBase58(), name: 'Grief', symbol: 'GRIEF', imageData, pair: 'edge' });
  ok(d2.status === 200 && d2.body.mint !== d1.body.mint, `prepared again on a fresh mint (${d2.body.error || d2.body.mint})`);

  console.log('E) $EDGE graduated: the pair trades on its PumpSwap pool (cloned mainnet stand-in)');
  setKv('official', { mint: POOL_STANDIN, symbol: 'EDGE' });
  ok(await waitFor(async () => { const e = (await api('/api/config')).body.pairs?.edge; return e?.mint === POOL_STANDIN && e.devBuy; }, 60_000), 'the pool phase gets its own pair lookup table');
  const qp = (await api('/api/launch/devbuy?sol=0.3&pair=edge')).body;
  const e = await launch(owner, { name: 'Pooled', symbol: 'POOL', devBuySol: 0.3, pair: 'edge' });
  ok(e.sub?.body.status === 'live', `live (${e.prep.body.error || e.sub?.body.error || e.prep.body.mint})`);
  ok(e.curve?.quote_mint.toBase58() === POOL_STANDIN, 'its curve trades against the pool-phase pair');
  ok(e.bal >= (BigInt(qp.tokens) * 97n) / 100n, `the launcher holds the dev buy: ${(Number(e.bal) / 1e12).toFixed(2)}M (quoted ${(Number(qp.tokens) / 1e12).toFixed(2)}M)`);
} catch (err) { console.error(err); fail++; }
if (fail) console.log(log.slice(-3000));
p.kill();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
