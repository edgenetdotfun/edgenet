/**
 * Read-only check after $EDGE graduated: the pair resolves to its PumpSwap pool, the pair lookup table holds that pool
 * and its vaults, and launches simulate on mainnet (SOL and $EDGE pairs, with and without a dev buy). Uses a throwaway
 * mint keypair: no vanity address is used, nothing is stored, nothing is sent.
 */
if (!process.env.DB_PATH) throw new Error('Set DB_PATH to the server database.');
const { Keypair, PublicKey } = await import('@solana/web3.js');
const sol = await import('../api/sol.mjs');
const pairs = await import('../api/pairs.mjs');
const launch = await import('../api/launch.mjs');
const { getKv } = await import('../api/db.mjs');

const p = await pairs.edgePair({ fresh: true });
const q = p.q;
console.log(`$${p.symbol} pair: kind ${q.kind}${q.code ? `, code ${q.code} (${q.reason})` : ''}`);
const lut = await pairs.pairLut(p.mint);
const inLut = (k) => lut.state.addresses.some((a) => a.equals(new PublicKey(k)));
const want = Object.entries(q).filter(([, v]) => v instanceof PublicKey).map(([k, v]) => [k, v.toBase58()]);
console.log(`pair table ${getKv(`pairLut:${p.mint}`)}: ${lut.state.addresses.length} accounts, frozen ${!lut.state.authority}`);
for (const [k, v] of want) console.log(`  ${inLut(v) ? 'in table ' : 'MISSING  '} ${k} ${v}`);
const r = await pairs.reserves(q);
console.log('reserves', Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : typeof v === 'object' ? '…' : String(v)])));

const launcher = 'EDGEjnfBGbSKXZmZ2En2xzw7SgvpdKAL98WASC1JTdDi'; // a funded wallet, as the simulated payer only
const form = { name: 'Graduation Check', symbol: 'GRADCHK', devBuyLamports: 0n };
const uri = 'https://gateway.pinata.cloud/ipfs/bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
for (const [label, quote, dev] of [['SOL, no dev buy', null, 0n], ['SOL, 0.1 SOL dev buy', null, 100_000_000n], ['$EDGE pair, no dev buy', q, 0n], ['$EDGE pair, 0.1 SOL dev buy', q, 100_000_000n]]) {
  try {
    if (dev) { const dq = await launch.devBuyQuote(dev, quote || undefined); console.log(`  quote for ${label}: ${(Number(dq.tokens) / 1e6).toLocaleString('en-US')} tokens`); }
    const { tx } = await launch.buildLaunchTx({ mint: Keypair.generate(), launcher, form: { ...form, devBuyLamports: dev }, uri, holderRewards: process.env.REWARDS !== 'deployer', quote });
    const s = await sol.conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
    console.log(`${s.value.err ? 'FAIL' : 'OK  '} ${label}: ${tx.serialize().length} B, ${s.value.unitsConsumed} CU${s.value.err ? ` ${JSON.stringify(s.value.err)} ${(s.value.logs || []).slice(-3).join(' | ')}` : ''}`);
  } catch (e) { console.log(`FAIL ${label}: ${e.message}`); }
}
process.exit(0);
