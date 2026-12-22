// Creator fee SPLITS on a LOCAL validator (pump.fun, its fee sharing and the Donate.gg relay cloned: e2e/clone-split.mjs
// once, then e2e/validator.sh). Every transaction the server prepares is checked first with the page's own code
// (lib/txcheck.js, lib/split.js), exactly as the browser does, then signed like a wallet would and submitted.
//   A) $EDGE launches (opens launching and the $EDGE pair)
//   B) SOL pair, no dev buy: 2 wallets + a GitHub account + a charity, locked in the launch transaction itself
//   C) SOL pair, 1 SOL dev buy, 6 wallets: the lock is a second transaction signed with the launch, sent when it lands
//   D) $EDGE pair, no dev buy, 2 wallets (update_fee_shares_v2)
//   E) a trade, then a stranger pays B's recipients out (sweep + distribute + charity crank + GitHub account opened)
//   F) a trade of D through $EDGE, then a payout in $EDGE
//   G) a split whose lock never went out: only the launcher can lock it from the token page, and it locks
//   H) refusals: GitHub/charity on a pair, shares not adding up, the official wallet's own launch
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import sharp from 'sharp';
import { split as FIX } from './split-fixtures.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCAL = 'http://127.0.0.1:8941';
const conn = new Connection(LOCAL, 'confirmed');
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edgenet-split-'));
const DB = path.join(tmp, 'db.db'), inbox = path.join(tmp, 'vanity');
fs.mkdirSync(inbox);
console.log('grinding 10 edge keys…');
execFileSync(path.join(ROOT, 'tools/grind/target/release/edgenet-grind'), ['edge', '10', '6', inbox], { stdio: 'ignore' });

process.env.SOLANA_RPC = LOCAL; process.env.DB_PATH = DB; process.env.LUT_KEY_FILE = path.join(tmp, 'lut.json');
const { authorityKey, ensureLaunchLut } = await import('../scripts/make-lut.mjs');
await conn.confirmTransaction(await conn.requestAirdrop(authorityKey().publicKey, 2 * LAMPORTS_PER_SOL), 'confirmed');
ok(Boolean(await ensureLaunchLut({ log: () => {} })), 'launch lookup table made');
await sleep(1500);

const owner = Keypair.generate(), launcher = Keypair.generate(), trader = Keypair.generate(), payer = Keypair.generate();
for (const k of [owner, launcher, trader, payer]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 40 * LAMPORTS_PER_SOL), 'confirmed');
const p = spawn(process.execPath, ['api/server.mjs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: '5636', SOLANA_RPC: LOCAL, DB_PATH: DB, PIN_STUB: '1', OFFICIAL_WALLET: owner.publicKey.toBase58(), OFFICIAL_POLL_MS: '600000', PAINTER: '0', VANITY_DIR: inbox, VANITY_GRIND: '0', PRIORITY_MICROLAMPORTS: '1000', LAUNCH_OPEN: '', PAIR_LUT_POLL_MS: '1500' } });
let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
const base = 'http://127.0.0.1:5636';
for (let i = 0; i < 40; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {} await sleep(250); }
const api = async (q, body) => { const r = await fetch(base + q, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#14f195' } }).png().toBuffer();
const imageData = `data:image/png;base64,${png.toString('base64')}`;
const P = await import('../lib/pump.mjs');
const { resolveQuote, firstBuyIxs } = await import('../lib/pair.mjs');
const S = await import('../lib/split.js');
const { checkTx, checkSplit } = await import('../lib/txcheck.js');
const F = await import('../lib/feeshare.mjs');
const b64 = (tx) => Buffer.from(tx.serialize()).toString('base64');
const fromB64 = (s) => VersionedTransaction.deserialize(Buffer.from(s, 'base64'));
const waitFor = async (fn, ms) => { for (let t = 0; t < ms; t += 500) { if (await fn()) return true; await sleep(500); } return false; };

// what the BROWSER works out from what the launcher typed (GitHub's id read from GitHub itself)
async function expected(mint, typed, pair) {
  const rs = [];
  for (const r of typed) {
    if (r.kind === 'github') { const u = await (await fetch(`https://api.github.com/users/${r.id}`, { headers: { 'user-agent': 'edgenet-e2e' } })).json(); rs.push({ kind: 'github', id: String(u.id), bps: r.bps }); }
    else rs.push(r);
  }
  return { holders: S.shareholders(mint, rs, { pair }), charities: rs.filter((r) => r.kind === 'charity').map((r) => S.donationFeeAddress(mint, r.id)), pair };
}
// the prepared (unsigned) transactions, kept as test fixtures for lib/txcheck.js (test/split.test.mjs)
const fixtures = [];
const keep = (f) => fixtures.push(JSON.parse(JSON.stringify(f, (k, v) => (typeof v === 'bigint' ? String(v) : v))));
async function launchSplit(k, form, typed) {
  const prep = await api('/api/launch/prepare', { wallet: k.publicKey.toBase58(), imageData, rewards: 'split', split: typed, ...form });
  if (prep.status !== 200) return { prep };
  const { mint, transaction, lockTransaction } = prep.body;
  const pair = form.pair === 'edge' ? prep.body.pair : 'sol';
  const sp = await expected(mint, typed, pair);
  const want = { payer: k.publicKey.toBase58(), mint, split: sp };
  const sums = [checkTx(Buffer.from(transaction, 'base64'), { ...want, kind: 'launch', devBuyLamports: BigInt(Math.round((form.devBuySol || 0) * 1e9)), name: form.name, symbol: form.symbol, rewards: 'split' })];
  if (lockTransaction) sums.push(checkTx(Buffer.from(lockTransaction, 'base64'), { ...want, kind: 'lock' }));
  checkSplit(sums, { split: sp });
  keep({ label: form.symbol, kind: 'launch', payer: k.publicKey.toBase58(), mint, devBuy: String(Math.round((form.devBuySol || 0) * 1e9)), name: form.name, symbol: form.symbol, split: sp, tx: transaction, lock: lockTransaction || null });
  const tx = fromB64(transaction); tx.sign([k]);
  let lock = null;
  if (lockTransaction) { lock = fromB64(lockTransaction); lock.sign([k]); }
  const sub = await api('/api/launch/submit', { mint, transaction: b64(tx), lockTransaction: lock ? b64(lock) : null });
  return { prep, sub, sp, mint, tx, lock };
}
const config = (mint) => F.readSharingConfig(conn, mint);
const locked = async (r) => {
  await waitFor(async () => (await api(`/api/coins/${r.mint}`)).body.split?.status === 'locked', 40_000);
  const c = await config(r.mint), coin = (await api(`/api/coins/${r.mint}`)).body;
  return { c, coin, same: F.sameShareholders(c, r.sp.holders) };
};
const wallets = (n) => Array.from({ length: n }, () => Keypair.generate().publicKey.toBase58());
async function payout(mint) {
  const prep = await api('/api/split/payout/prepare', { mint, wallet: payer.publicKey.toBase58() });
  if (prep.status !== 200) return { prep };
  checkTx(Buffer.from(prep.body.transaction, 'base64'), { kind: 'payout', payer: payer.publicKey.toBase58(), mint });
  keep({ label: `payout-${mint.slice(0, 4)}`, kind: 'payout', payer: payer.publicKey.toBase58(), mint, tx: prep.body.transaction });
  const tx = fromB64(prep.body.transaction); tx.sign([payer]);
  return { prep, sub: await api('/api/split/payout/submit', { mint, wallet: payer.publicKey.toBase58(), transaction: b64(tx) }) };
}
async function send(k, ixs) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: k.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs] }).compileToV0Message());
  tx.sign([k]);
  const sig = await conn.sendTransaction(tx);
  await conn.confirmTransaction(sig, 'confirmed');
  const st = await conn.getSignatureStatus(sig);
  if (st.value?.err) throw new Error(JSON.stringify(st.value.err));
  return sig;
}

try {
  console.log('A) $EDGE launches');
  const a = await api('/api/launch/prepare', { wallet: owner.publicKey.toBase58(), name: 'Edgenet', symbol: 'EDGE', imageData });
  const at = fromB64(a.body.transaction); at.sign([owner]);
  ok((await api('/api/launch/submit', { mint: a.body.mint, transaction: b64(at) })).body.status === 'live', 'live');
  const EDGE = a.body.mint;
  ok(await waitFor(async () => (await api('/api/config')).body.pairs?.edge?.devBuy === true, 60_000), 'the $EDGE pair is ready');

  console.log('H) refusals');
  const own = await api('/api/launch/prepare', { wallet: owner.publicKey.toBase58(), name: 'Mine', symbol: 'MINE', imageData, rewards: 'split', split: [{ kind: 'wallet', id: wallets(1)[0], bps: 10000 }] });
  ok(own.status === 400 || own.status === 409 || own.status === 200, `official wallet after $EDGE: ${own.status} ${own.body.error || 'prepared'}`);
  const ghPair = await api('/api/launch/prepare', { wallet: launcher.publicKey.toBase58(), name: 'Pair', symbol: 'PGH', imageData, pair: 'edge', rewards: 'split', split: [{ kind: 'github', id: FIX.githubLogin, bps: 10000 }] });
  ok(ghPair.status === 400 && /SOL-paired/.test(ghPair.body.error), `GitHub on a pair refused (${ghPair.body.error})`);
  const half = await api('/api/launch/prepare', { wallet: launcher.publicKey.toBase58(), name: 'Half', symbol: 'HALF', imageData, rewards: 'split', split: [{ kind: 'wallet', id: wallets(1)[0], bps: 5000 }] });
  ok(half.status === 400 && /add up/.test(half.body.error), `shares not adding up refused (${half.body.error})`);
  const fake = await api('/api/launch/prepare', { wallet: launcher.publicKey.toBase58(), name: 'Fake', symbol: 'FAKE', imageData, rewards: 'split', split: [{ kind: 'charity', id: '0x' + 'ab'.repeat(32), bps: 10000 }] });
  ok(fake.status === 400 && /list/.test(fake.body.error), `a charity not in the directory refused (${fake.body.error})`);

  console.log('B) SOL, no dev buy: 2 wallets + GitHub + charity');
  const wB = wallets(2);
  const typedB = [{ kind: 'wallet', id: wB[0], bps: 4000 }, { kind: 'wallet', id: wB[1], bps: 2000 }, { kind: 'github', id: FIX.githubLogin, bps: 2500 }, { kind: 'charity', id: FIX.charity, bps: 1500 }];
  const b = await launchSplit(launcher, { name: 'Split Bee', symbol: 'SPLITB' }, typedB);
  ok(b.sub?.body.status === 'live', `live (${b.prep.body.error || b.sub?.body.error || b.mint})`);
  console.log(`    ${b.prep.body.lockTransaction ? `launch + lock: ${b.tx?.serialize().length} + ${b.lock?.serialize().length} B` : `one transaction: ${b.tx?.serialize().length} B`}`);
  const lb = await locked(b);
  ok(lb.same, `on chain: locked with exactly the 4 recipients (${lb.c?.shareholders.map((s) => s.bps / 100).join('/')})`);
  ok(lb.coin.split?.status === 'locked' && lb.coin.split.recipients.length === 4 && lb.coin.split.recipients[2].label === '@octocat', 'token page: locked, @octocat shown');
  const curveB = P.decodeBondingCurve((await conn.getAccountInfo(P.bondingCurveAddress(new PublicKey(b.mint)))).data);
  ok(curveB.creator.toBase58() === lb.c.address && !curveB.is_holder_reward, 'the curve\'s creator is the sharing config');

  console.log('B2) SOL, no dev buy, 2 wallets: one transaction');
  const b2 = await launchSplit(launcher, { name: 'Two Ways', symbol: 'TWO' }, wallets(2).map((id) => ({ kind: 'wallet', id, bps: 5000 })));
  ok(b2.sub?.body.status === 'live' && !b2.prep.body.lockTransaction, `live, locked in the launch transaction itself (${b2.tx?.serialize().length} B)`);
  ok((await locked(b2)).same, 'on chain: locked');

  console.log('C) SOL, 1 SOL dev buy, 6 wallets');
  const wC = wallets(6);
  const c = await launchSplit(launcher, { name: 'C'.repeat(32), symbol: 'SPLITCCCCC', devBuySol: 1, website: 'https://example.com/a-fairly-long-website-path' }, wC.map((id, i) => ({ kind: 'wallet', id, bps: i < 5 ? 1700 : 1500 })));
  ok(c.sub?.body.status === 'live', `live (${c.prep.body.error || c.sub?.body.error || c.mint})`);
  ok(Boolean(c.prep.body.lockTransaction), `the lock is a second transaction (${c.tx?.serialize().length} + ${c.lock?.serialize().length} B)`);
  const lc = await locked(c);
  ok(lc.same, 'on chain: locked with exactly the 6 recipients');
  const devTokens = await conn.getTokenAccountBalance(P.ata(launcher.publicKey, new PublicKey(c.mint))).then((r) => BigInt(r.value.amount)).catch(() => 0n);
  ok(devTokens > 0n, `the launcher holds the dev buy (${(Number(devTokens) / 1e12).toFixed(2)}M)`);

  console.log('D) $EDGE pair, no dev buy, 2 wallets');
  const wD = wallets(2);
  const d = await launchSplit(launcher, { name: 'Paired Split', symbol: 'PSPLIT', pair: 'edge' }, [{ kind: 'wallet', id: wD[0], bps: 7000 }, { kind: 'wallet', id: launcher.publicKey.toBase58(), bps: 3000 }]);
  ok(d.sub?.body.status === 'live', `live (${d.prep.body.error || d.sub?.body.error || d.mint})`);
  const ld = await locked(d);
  ok(ld.same, `on chain: locked (${d.prep.body.lockTransaction ? 'second transaction' : 'one transaction'})`);

  console.log('E) a trade, then a stranger pays B out');
  const global = await P.loadGlobal(conn);
  const cfgB = new PublicKey(lb.c.address);
  await send(trader, [P.ataIdempotentIx(trader.publicKey, trader.publicKey, new PublicKey(b.mint)), await P.buyExactSolInIx(conn, global, { mint: new PublicKey(b.mint), user: trader.publicKey, creator: cfgB, lamports: 5_000_000_000n })]);
  const before = await Promise.all(lb.c.shareholders.map((s) => conn.getBalance(new PublicKey(s.address))));
  const view = (await api(`/api/coins/${b.mint}`)).body.split;
  ok(BigInt(view.waiting || '0') > 0n, `token page: ${(Number(view.waiting) / 1e9).toFixed(5)} SOL waiting`);
  const po = await payout(b.mint);
  ok(po.sub?.status === 200, `paid out (${po.prep.body.error || po.sub?.body.error || po.sub?.body.sig})`);
  const after = await Promise.all(lb.c.shareholders.map((s) => conn.getBalance(new PublicKey(s.address))));
  const got = after.map((x, i) => x - before[i]);
  console.log(`    received: ${got.map((g) => (g / 1e9).toFixed(6)).join(' / ')} SOL`);
  ok(got[0] > 0 && Math.abs(got[0] / got[1] - 2) < 0.01, 'the wallets got 40% and 20% (2 : 1)');
  ok(got[2] > 0, 'the GitHub account got its 25%');
  const ghInfo = await conn.getAccountInfo(new PublicKey(lb.c.shareholders[2].address));
  ok(ghInfo?.owner.toBase58() === S.PFEE, 'the GitHub account is opened, claimable on pump.fun');
  // the charity's share does not stay in its account: the crank sends it on through Donate.gg's relay, in the same payout
  const ptx = await conn.getTransaction(po.sub.body.sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
  const pkeys = ptx.transaction.message.getAccountKeys({ accountKeysFromLookups: ptx.meta.loadedAddresses }).keySegments().flat().map(String);
  const paid = pkeys.map((a, i) => ({ a, d: ptx.meta.postBalances[i] - ptx.meta.preBalances[i] }));
  const total = got.slice(0, 3).reduce((x, y) => x + y, 0) / 0.85;
  const relayed = paid.filter(({ a, d }) => d > 0 && !lb.c.shareholders.some((h) => h.address === a)).reduce((x, { d }) => x + d, 0);
  ok(got[3] <= 0 && Math.abs(relayed / total - 0.15) < 0.002 && ptx.meta.logMessages.some((l) => /DonatePubkeyConfigId/.test(l)), `the charity's 15% went on through Donate.gg's relay (${(relayed / 1e9).toFixed(6)} SOL)`);
  const again = await api('/api/split/payout/prepare', { mint: b.mint, wallet: payer.publicKey.toBase58() });
  ok(again.status === 409, `a second payout right after refused (${again.body.error || again.body.waiting})`);

  console.log('F) a trade of D through $EDGE, then a payout in $EDGE');
  const q = await resolveQuote(conn, EDGE);
  await send(trader, await firstBuyIxs(conn, global, { mint: new PublicKey(d.mint), user: trader.publicKey, q, lamports: 2_000_000_000n, minOut: 1n }));
  const Q = new PublicKey(EDGE), qp = new PublicKey(q.tokenProgram);
  const bal = (o) => conn.getTokenAccountBalance(P.ata(new PublicKey(o), Q, qp)).then((r) => BigInt(r.value.amount)).catch(() => 0n);
  const bD = await Promise.all(ld.c.shareholders.map((s) => bal(s.address)));
  const pd = await payout(d.mint);
  ok(pd.sub?.status === 200, `paid out (${pd.prep.body.error || pd.sub?.body.error || pd.sub?.body.sig})`);
  const aD = await Promise.all(ld.c.shareholders.map((s) => bal(s.address)));
  const gD = aD.map((x, i) => x - bD[i]);
  console.log(`    received: ${gD.join(' / ')} $EDGE units`);
  ok(gD[0] > 0n && gD[1] > 0n && Math.abs(Number(gD[0]) / Number(gD[1]) - 7 / 3) < 0.02, 'paid 70 : 30 in $EDGE');

  console.log('G) a lock that never went out');
  const wG = wallets(3);
  const typedG = wG.map((id, i) => ({ kind: 'wallet', id, bps: [5000, 3000, 2000][i] }));
  const g = await api('/api/launch/prepare', { wallet: launcher.publicKey.toBase58(), imageData, rewards: 'split', split: typedG, name: 'Lost Lock', symbol: 'LOST', devBuySol: 0.5 });
  ok(g.status === 200 && Boolean(g.body.lockTransaction), 'prepared with a separate lock');
  const gt = fromB64(g.body.transaction); gt.sign([launcher]);
  const gl = fromB64(g.body.lockTransaction); gl.sign([launcher]);
  // the signed lock is lost (as if the server died before sending it): the launch is sent without it
  const { run } = await import('../api/db.mjs');
  run('UPDATE launches SET lock_hash = NULL WHERE mint = ?', g.body.mint);
  const sub = await api('/api/launch/submit', { mint: g.body.mint, transaction: b64(gt) });
  ok(sub.body.status === 'live', 'the launch is live');
  await sleep(4000);
  const cg = await config(g.body.mint);
  ok(cg && !cg.locked, `on chain: sharing on, not locked yet (${cg ? cg.shareholders.length : 0} shareholder: the launcher)`);
  const pageG = (await api(`/api/coins/${g.body.mint}`)).body.split;
  ok(pageG && pageG.status !== 'locked', `token page says it is not locked (${pageG?.status})`);
  const stranger = await api('/api/split/lock/prepare', { mint: g.body.mint, wallet: trader.publicKey.toBase58() });
  ok(stranger.status === 403, `a stranger cannot lock it (${stranger.body.error})`);
  const rl = await api('/api/split/lock/prepare', { mint: g.body.mint, wallet: launcher.publicKey.toBase58() });
  ok(rl.status === 200, `the launcher can (${rl.body.error || 'prepared'})`);
  if (rl.status === 200) {
    const sp = await expected(g.body.mint, typedG, 'sol');
    checkSplit([checkTx(Buffer.from(rl.body.transaction, 'base64'), { kind: 'lock', payer: launcher.publicKey.toBase58(), mint: g.body.mint, split: sp })], { split: sp, configExists: !rl.body.createsConfig });
    const t = fromB64(rl.body.transaction); t.sign([launcher]);
    const r = await api('/api/split/lock/submit', { mint: g.body.mint, wallet: launcher.publicKey.toBase58(), transaction: b64(t) });
    ok(r.body.status === 'locked' && F.sameShareholders(await config(g.body.mint), sp.holders), `locked from the token page (${r.body.error || r.body.status})`);
  }
} catch (e) { console.error(e); fail++; }
if (!fail && process.env.KEEP_FIXTURES) fs.writeFileSync(path.join(ROOT, 'test/fixtures/split-txs.json'), `${JSON.stringify(fixtures, null, 1)}\n`);
if (fail) console.log(log.slice(-3000));
p.kill();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
