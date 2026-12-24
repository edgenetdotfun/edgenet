// What Edgenet records besides the paintings: post-quantum CERTIFICATES of launches and HOLDER BACKUPS.
// Pure functions, shared by the server (which writes them) and the browser (which checks them).
//   Certificate: a memo of plain "key: value" lines, after the painting, signed by the painter's ML-DSA-44 key.
//   Holder backup: a memo naming a Merkle root over the token's holder list at one Solana slot; the list itself is
//   served by the site, and anyone can recompute the root from it.
import { sha256 } from '@noble/hashes/sha2.js';
import bs58 from 'bs58';

export const CERT_HEAD = 'EDGENET CERTIFICATE v1';
export const HOLDERS_HEAD = 'EDGENET HOLDERS v1';
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const sha256Hex = (bytes) => hex(sha256(bytes));

/** Certificate memo text. Field order is fixed: the text IS what gets signed. */
export function certText(c) {
  return [
    CERT_HEAD,
    `token: $${c.symbol} ${c.name}`,
    `mint: ${c.mint}`,
    `launcher: ${c.launcher}`,
    `launch tx: ${c.launchTx}`,
    `launched: ${new Date(c.launchedAt).toISOString().replace(/\.\d{3}Z$/, 'Z')}`,
    `supply: ${c.supply}`,
    `metadata: ${c.metadataUri}`,
    `metadata sha256: ${c.metadataSha256}`,
    `painted: Edgenet block ${c.paintSlot}, tx ${c.paintTx}`,
  ].join('\n');
}

/** "key: value" lines of a certificate or holder backup → object (the first line is its head). */
export function parseRecord(text) {
  const [head, ...lines] = String(text).split('\n');
  const out = { head };
  for (const l of lines) { const i = l.indexOf(': '); if (i > 0) out[l.slice(0, i)] = l.slice(i + 2); }
  return out;
}

/**
 * Holder list → Merkle root. Leaves: sha256(owner 32 bytes ‖ amount u64 LE), in list order (amount high to low, then
 * owner); a level is paired left to right, sha256(left ‖ right), an odd last node moves up unchanged. Empty list → 64 zeros.
 */
export function sortHolders(list) {
  return list.slice().sort((a, b) => (BigInt(b[1]) > BigInt(a[1]) ? 1 : BigInt(b[1]) < BigInt(a[1]) ? -1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
export function holdersRoot(list) {
  let level = list.map(([owner, amount]) => {
    const leaf = new Uint8Array(40);
    leaf.set(bs58.decode(owner), 0);
    let v = BigInt(amount);
    for (let i = 0; i < 8; i++) { leaf[32 + i] = Number(v & 0xffn); v >>= 8n; }
    return sha256(leaf);
  });
  if (!level.length) return '0'.repeat(64);
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 === level.length) { next.push(level[i]); continue; }
      const pair = new Uint8Array(64); pair.set(level[i], 0); pair.set(level[i + 1], 32);
      next.push(sha256(pair));
    }
    level = next;
  }
  return hex(level[0]);
}

/** Holder backup memo text. */
export function holdersText(h) {
  return [
    HOLDERS_HEAD,
    `token: $${h.symbol}`,
    `mint: ${h.mint}`,
    `solana slot: ${h.slot}`,
    `holders: ${h.count}`,
    `held: ${h.held}`,
    `root: ${h.root}`,
    `list: ${h.listUrl}`,
  ].join('\n');
}

/* ── the deployer's message ─────────────────────────────────────────────────
 * Written to Edgenet right after the painting, signed by the painter's ML-DSA-44 key. Optionally the deployer's own
 * wallet signs the STATEMENT (ed25519, signMessage) first; that signature rides in the memo as line 4, so anyone can
 * rebuild the statement (the memo without that line) and check it against the deployer named in it. */
/** Text written to Edgenet carries no links: a URL, www., t.me/, discord.gg, or a word ending in a common domain. */
export const LINK = /(https?:\/\/|www\.|\bt\.me\/|discord\.gg|(^|\s)[a-z0-9-]+\.(com|net|org|io|xyz|fun|app|gg|ly|link|site|online|info|dev)\b)/i;
export const hasLink = (text) => LINK.test(String(text ?? ''));

export const MESSAGE_HEAD = 'EDGENET MESSAGE v1';
export const MESSAGE_MAX_CHARS = 1000;
export const SIG_LINE = 'deployer signature: ';
/** What the deployer's wallet signs; with no signature it is also the whole memo. */
export function messageStatement({ symbol, mint, deployer, text }) {
  return `${MESSAGE_HEAD}\ntoken: $${symbol} ${mint}\ndeployer: ${deployer}\n\n${text}`;
}
export function messageMemo(m, sig = null) {
  const lines = messageStatement(m).split('\n');
  if (sig) lines.splice(3, 0, `${SIG_LINE}${sig}`);
  return lines.join('\n');
}
/** memo → { statement, sig (base58 or null), deployer, token, text }, or null if it is not a message. */
export function parseMessage(memo) {
  const lines = String(memo).split('\n');
  if (lines[0] !== MESSAGE_HEAD || lines.length < 5) return null;
  const sig = lines[3].startsWith(SIG_LINE) ? lines.splice(3, 1)[0].slice(SIG_LINE.length) : null;
  if (lines[3] !== '') return null;
  return { statement: lines.join('\n'), sig, deployer: lines[2].replace(/^deployer: /, ''), token: lines[1].replace(/^token: /, ''), text: lines.slice(4).join('\n') };
}

/* ── a creator fee split, recorded once pump.fun has locked it ──
 * One "recipient:" line each, in pump.fun's order: share, kind, what it names (GitHub account id, Donate.gg charity id)
 * and the address pump.fun pays. The browser checks each address derives from what it names (lib/split.js), and that
 * pump.fun's lock on Solana still holds exactly these shares. */
export const SPLIT_HEAD = 'EDGENET SPLIT v1';
export function splitText(s) {
  return [
    SPLIT_HEAD,
    `token: $${s.symbol} ${s.name}`,
    `mint: ${s.mint}`,
    `fee account: ${s.config}`,
    `pair: ${s.pair}`,
    `locked at solana slot: ${s.slot}`,
    ...s.recipients.map((r) => `recipient: ${(r.bps / 100).toFixed(2)}% ${r.kind}${r.kind === 'wallet' ? '' : ` ${r.id}`} ${r.address}`),
  ].join('\n');
}
export function parseSplit(text) {
  const lines = String(text ?? '').split('\n');
  if (lines[0] !== SPLIT_HEAD) return null;
  const f = { recipients: [] };
  for (const l of lines.slice(1)) {
    const i = l.indexOf(': ');
    if (i < 0) return null;
    const k = l.slice(0, i), v = l.slice(i + 2);
    if (k !== 'recipient') { f[k] = v; continue; }
    const m = /^(\d{1,3}\.\d{2})% (wallet|github|charity)(?: (\S+))? (\S+)$/.exec(v);
    if (!m || (m[2] === 'wallet') !== (m[3] === undefined)) return null;
    f.recipients.push({ bps: Math.round(Number(m[1]) * 100), kind: m[2], id: m[2] === 'wallet' ? m[4] : m[3], address: m[4] });
  }
  return f;
}

/* ── a QUANTUM CLAIM: a wallet names its post-quantum key and commits to what it held at one Solana slot ──
 * The wallet signs this statement (ed25519, signMessage); the memo is the statement plus a "wallet signature:" line, and
 * the member's Quantum ID key co-signs the Edgenet transaction. Holdings are a Merkle root (holdersRoot, leaves = mint ‖
 * amount, SOL as the wrapped SOL mint in lamports); the list is served at the "list:" URL. */
export const CLAIM_HEAD = 'EDGENET CLAIM v1';
export const WSOL = 'So11111111111111111111111111111111111111112';
export function claimStatement(c) {
  return [
    CLAIM_HEAD,
    `wallet: ${c.wallet}`,
    `edgenet key: ${c.address}`,
    `issued: ${c.issued}`,
    `solana slot: ${c.slot}`,
    `holdings: ${c.tokens} tokens and ${(Number(c.lamports) / 1e9).toFixed(4)} SOL`,
    `holdings root: ${c.root}`,
    `list: ${c.listUrl}`,
    'claim: if ed25519 is broken, only this edgenet key speaks for this wallet',
  ].join('\n');
}
