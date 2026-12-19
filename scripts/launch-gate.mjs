// Launching on/off, the official coin, and a test wallet allowed while closed. Run on the server (it writes the live database):
//   node scripts/launch-gate.mjs status | open | close | official <MINT> | allow <WALLET> | disallow <WALLET> | pin <CA> <WALLET>
//   | hide|unhide <post id>   (community post off the site; it stays on Edgenet)
//   | hide-message|unhide-message <MINT>   (a deployer's message off the site; it stays on Edgenet)
// The server reads these on every request: no restart needed.
import { getKv, setKv } from '../api/db.mjs';
const [cmd, arg, arg2] = process.argv.slice(2);
const isKey = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s || '');
if (cmd === 'open') setKv('launchOpen', true);
else if (cmd === 'close') setKv('launchOpen', false);
else if (cmd === 'official') { if (!isKey(arg)) throw new Error('official <MINT>'); setKv('official', { mint: arg }); }
else if (cmd === 'allow' || cmd === 'disallow') {
  if (!isKey(arg)) throw new Error(`${cmd} <WALLET>`);
  const list = new Set(getKv('launchAllow', []) || []);
  cmd === 'allow' ? list.add(arg) : list.delete(arg);
  setKv('launchAllow', [...list]);
} else if (cmd === 'pin') {
  if (!isKey(arg) || !isKey(arg2)) throw new Error('pin <CA> <WALLET>');
  const vanity = await import('../api/vanity.mjs');
  vanity.pin(arg, arg2);
} else if (cmd === 'hide' || cmd === 'unhide') {
  // a guestbook message, announcement or canvas edit off the site (it stays on Edgenet): hide <post id>
  const { db } = await import('../api/db.mjs');
  const n = db.prepare('UPDATE pq_posts SET hidden = ? WHERE id = ?').run(cmd === 'hide' ? 1 : 0, Number(arg)).changes;
  console.log(n ? `post ${arg} ${cmd === 'hide' ? 'hidden' : 'shown'}` : `no post ${arg}`);
} else if (cmd === 'hide-message' || cmd === 'unhide-message') {
  if (!isKey(arg)) throw new Error(`${cmd} <MINT>`);
  const { db } = await import('../api/db.mjs');
  const n = db.prepare('UPDATE launches SET message_hidden = ? WHERE mint = ? AND message IS NOT NULL').run(cmd === 'hide-message' ? 1 : 0, arg).changes;
  console.log(n ? `message of ${arg} ${cmd === 'hide-message' ? 'hidden' : 'shown'}` : `no message for ${arg}`);
} else if (cmd !== 'status') throw new Error('status | open | close | official <MINT> | allow <WALLET> | disallow <WALLET>');
const { one } = await import('../api/db.mjs');
await import('../api/vanity.mjs');
console.log({ launchOpen: getKv('launchOpen', false), official: getKv('official', null), allow: getKv('launchAllow', []), pinned: (() => { try { return one("SELECT pubkey, launcher FROM vanity WHERE state = 'pinned'") || null; } catch { return null; } })() });
