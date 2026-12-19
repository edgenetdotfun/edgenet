// node e2e/pin.mjs <tmp db path> — pin: a pinned key goes to its wallet every time (also after 15 min), never to anyone else, and is retired on go-live
process.env.DB_PATH = process.argv[2];
const { Keypair } = await import('@solana/web3.js');
const db = await import('../api/db.mjs');
const v = await import('../api/vanity.mjs');
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗'} ${m}`); };
const ks = [0, 1, 2].map(() => Keypair.generate());
ks.forEach((k, i) => db.run('INSERT INTO vanity (pubkey, secret, created_at) VALUES (?, ?, ?)', k.publicKey.toBase58(), Buffer.from(k.secretKey).toString('base64'), 1000 + i));
const owner = 'OWNER', other = 'OTHER';
const target = ks[0].publicKey.toBase58();
v.pin(target, owner);
ok(v.issueKey(other).publicKey.toBase58() !== target, 'another wallet never gets the pinned key');
ok(v.issueKey(owner).publicKey.toBase58() === target, 'owner gets it');
db.run("UPDATE vanity SET issued_at = 0 WHERE state = 'issued'"); // 15 min later
ok(v.issueKey(owner).publicKey.toBase58() === target, 'owner still gets it after the reservation window');
let threw = false; try { v.pin(ks[1].publicKey.toBase58(), owner); } catch { threw = true; }
ok(threw, 'an issued key cannot be pinned');
v.markLaunched(target);
ok(v.issueKey(owner).publicKey.toBase58() !== target, 'after launch the owner gets a normal key');
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
