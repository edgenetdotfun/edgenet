/**
 * The mainnet accounts a creator fee SPLIT touches beyond a launch (pump.fun's fee sharing program and its global, the
 * Donate.gg relay and St. Jude's relay accounts, used by e2e/split.mjs), added to e2e/clones.txt.
 *   SOLANA_RPC=<mainnet RPC> node e2e/clone-split.mjs
 */
import fs from 'node:fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import * as F from '../lib/feeshare.mjs';
import { split as _ } from './split-fixtures.mjs';

const conn = new Connection(process.env.SOLANA_RPC, 'confirmed');
const mint = Keypair.generate().publicKey, user = Keypair.generate().publicKey;
const ixs = [await F.createSharingConfigIx(conn, { mint, creator: user }), await F.openCharityIx(conn, { creator: user, mint, charityId: _.charity }),
  await F.crankCharityIx(conn, { payer: user, mint, charityId: _.charity }), await F.openGithubIx(conn, { payer: user, githubId: _.githubId }),
  await F.lockIx(conn, { mint, creator: user, holders: [{ address: user.toBase58(), bps: 10000 }] })];
const keys = [...new Set(ixs.flatMap((ix) => [ix.programId, ...ix.keys.map((k) => k.pubkey)]).map((k) => k.toBase58()))];
const file = new URL('./clones.txt', import.meta.url);
const have = new Set(fs.readFileSync(file, 'utf8').split(/\s+/).filter((x) => !x.startsWith('--')));
const add = [];
for (let i = 0; i < keys.length; i += 100) {
  const infos = await conn.getMultipleAccountsInfo(keys.slice(i, i + 100).map((k) => new PublicKey(k)));
  infos.forEach((info, j) => {
    const k = keys[i + j];
    if (!info || have.has(k) || ['11111111111111111111111111111111', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', 'SysvarRent111111111111111111111111111111111'].includes(k)) return;
    add.push(info.executable ? `--clone-upgradeable-program ${k}` : `--clone ${k}`);
  });
}
fs.appendFileSync(file, add.map((l) => ` ${l}`).join(''));
console.log(`added ${add.length} clones: ${add.join(' ')}`);
