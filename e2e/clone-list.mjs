/**
 * The mainnet accounts the PAIR launch touches beyond the SOL launch (PumpSwap, its configs, pump.fun's quote control, a
 * graduated stand-in pair with its pool), added to e2e/clones.txt. Builds the real instructions with throwaway keys.
 *   SOLANA_RPC=<keyed mainnet> node e2e/clone-list.mjs
 */
import fs from 'node:fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { createV2Ix, loadGlobal } from '../lib/pump.mjs';
import { resolveQuote, firstBuyIxs } from '../lib/pair.mjs';

export const POOL_STANDIN = '2iZtaWJara4LjEXzd739G5DhW293tH2mdcokqXwTpump'; // a graduated pump coin on PumpSwap (SOL pool)
const conn = new Connection(process.env.SOLANA_RPC, 'confirmed');
const global = await loadGlobal(conn);
const q = await resolveQuote(conn, POOL_STANDIN);
if (!q.ok || q.kind !== 'pool') throw new Error(`stand-in is not on its pool: ${q.reason}`);
const mint = Keypair.generate().publicKey, user = Keypair.generate().publicKey;
const ixs = [await createV2Ix(conn, { mint, user, name: 'x', symbol: 'X', uri: 'https://x', creator: user, holderRewards: true, quote: q }),
  ...(await firstBuyIxs(conn, global, { mint, user, q, lamports: 1n, minOut: 1n }))];
const keys = [...new Set(ixs.flatMap((ix) => [ix.programId, ...ix.keys.map((k) => k.pubkey)]).map((k) => k.toBase58()))];
const file = new URL('./clones.txt', import.meta.url);
const have = new Set(fs.readFileSync(file, 'utf8').split(/\s+/).filter((x) => !x.startsWith('--')));
const add = [];
for (let i = 0; i < keys.length; i += 100) {
  const infos = await conn.getMultipleAccountsInfo(keys.slice(i, i + 100).map((k) => new PublicKey(k)));
  infos.forEach((info, j) => {
    const k = keys[i + j];
    if (!info || have.has(k) || ['11111111111111111111111111111111', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'].includes(k)) return;
    add.push(info.executable ? `--clone-upgradeable-program ${k}` : `--clone ${k}`);
  });
}
fs.appendFileSync(file, add.map((l) => ` ${l}`).join(''));
console.log(`added ${add.length} clones`);
