/**
 * Read-only check of "launch paired with any token": the picker list, address lookups, and mainnet
 * SIMULATIONS of launches against USDC, tokens on pump.fun's own pair list and pump.fun tokens (curve and pool).
 * Throwaway mint keypairs, the official wallet as the simulated payer only: nothing is stored as a launch, nothing is sent.
 *   node scripts/check-pairs.mjs [extra pair mint …]
 */
if (!process.env.DB_PATH) throw new Error('Set DB_PATH to the server database.');
const { Keypair } = await import('@solana/web3.js');
const sol = await import('../api/sol.mjs');
const pairs = await import('../api/pairs.mjs');
const launch = await import('../api/launch.mjs');

const list = await pairs.list();
await new Promise((r) => setTimeout(r, 100));
console.log(`picker list: ${list.length} pairs (USDC + pump.fun's list); top: ${list.slice(0, 8).map((p) => `$${p.symbol}`).join(' ')}`);
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', PUMP = 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn';
const { one } = await import('../api/db.mjs');
const own = one("SELECT mint, symbol FROM launches WHERE status = 'live' AND pair_mint IS NULL AND symbol <> 'EDGE' ORDER BY live_at DESC LIMIT 1");
const extra = process.argv.slice(2);
if (own) extra.push(own.mint);
extra.push('9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump'); // migrated to Raydium long ago: must be refused
const cases = [['USDC', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'], ['BONK', BONK], ['PUMP', PUMP], ...list.filter((p) => p.kind === 'listed').slice(-2).map((p) => [`${p.symbol} (thin end of the list)`, p.mint]), ...extra.map((m) => [m.slice(0, 6), m])];
for (const bad of ['So11111111111111111111111111111111111111112', '11111111111111111111111111111111']) {
  const r = await pairs.lookup(bad);
  console.log(`lookup ${bad.slice(0, 6)}…: ${r.ok ? 'ACCEPTED (unexpected)' : `refused: ${r.why}`}`);
}
const launcher = 'EDGEjnfBGbSKXZmZ2En2xzw7SgvpdKAL98WASC1JTdDi';
const uri = 'https://gateway.pinata.cloud/ipfs/bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const form = { name: 'Pair Check With A Long Name Here', symbol: 'PAIRCHECK', devBuyLamports: 0n };
for (const [label, mint] of cases) {
  try {
    const l = await pairs.lookup(mint);
    const quote = await pairs.quoteOf(mint);
    const { tx } = await launch.buildLaunchTx({ mint: Keypair.generate(), launcher, form, uri, holderRewards: process.env.REWARDS !== 'deployer', quote });
    const s = await sol.conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
    console.log(`${s.value.err ? 'FAIL' : 'OK  '} ${label}: lookup ${l.ok ? `$${l.pair.symbol} ${l.pair.kind}` : l.why}, kind ${quote.kind}, ${tx.serialize().length} B, ${s.value.unitsConsumed} CU${s.value.err ? ` ${JSON.stringify(s.value.err)} ${(s.value.logs || []).slice(-4).join(' | ')}` : ''}`);
  } catch (e) { console.log(`FAIL ${label}: ${e.message}`); }
}
process.exit(0);
