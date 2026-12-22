// Checks a transaction the server prepared BEFORE the wallet is asked to sign it. Runs in the browser (and in tests):
// the page does not have to trust the server to know what the user signs.
//
// The rule is an allow-list. Each instruction must be one a launch or a claim really needs, with its spending bounded by
// what the user asked for; anything else (a token transfer or approval from the user's accounts, another program, an
// extra signer, a different fee payer) refuses the whole transaction.
import bs58 from 'bs58';

export const PROGRAMS = {
  computeBudget: 'ComputeBudget111111111111111111111111111111',
  system: '11111111111111111111111111111111',
  pump: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  pumpAmm: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  pfee: 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ',
};

// Anchor instruction discriminators (first 8 bytes of the data), from pump.fun's IDLs in lib/.
const IX = {
  createV2: [214, 144, 76, 236, 95, 139, 49, 180],
  buyExactSolIn: [56, 252, 116, 8, 158, 223, 205, 95],
  sweepCreatorFee: [32, 246, 191, 52, 8, 201, 73, 186],
  collectCreatorFee: [20, 22, 86, 123, 198, 28, 219, 132],
  collectCreatorFeeV2: [207, 17, 138, 242, 4, 34, 19, 56],
  multiHopSwap: [43, 100, 73, 19, 233, 246, 111, 148],
  transferCreatorFeesToPump: [139, 52, 134, 85, 228, 229, 108, 241],
  collectCoinCreatorFee: [160, 57, 89, 42, 181, 139, 43, 66],
  transferCreatorFeesToPumpV2: [1, 33, 78, 185, 33, 67, 44, 92],
  distributeCreatorFees: [165, 114, 103, 0, 121, 206, 247, 81],
  distributeCreatorFeesV2: [255, 203, 19, 79, 244, 68, 8, 159],
  // pump.fun's fee sharing (pump_fees): creator fee SPLITS
  createFeeSharingConfig: [195, 78, 86, 76, 111, 52, 251, 213],
  updateFeeShares: [189, 13, 136, 99, 187, 164, 237, 35],
  updateFeeSharesV2: [111, 251, 49, 6, 78, 78, 106, 18],
  createDonationFeePda: [244, 139, 16, 88, 14, 255, 122, 26],
  createSocialFeePda: [144, 224, 59, 211, 78, 248, 202, 220],
  crankDonationFeePda: [220, 10, 189, 167, 169, 17, 25, 69],
};
const SPLIT_IXS = ['createFeeSharingConfig', 'createDonationFeePda', 'updateFeeShares', 'updateFeeSharesV2'];
const ALLOWED = {
  launch: { pump: ['createV2', 'buyExactSolIn', 'sweepCreatorFee'], pumpAmm: ['multiHopSwap'], pfee: SPLIT_IXS },
  // a split's lock sent after the launch (or signed again from the token page)
  lock: { pump: ['sweepCreatorFee'], pumpAmm: [], pfee: SPLIT_IXS },
  claim: { pump: ['sweepCreatorFee', 'collectCreatorFee', 'collectCreatorFeeV2'], pumpAmm: ['sweepCreatorFee', 'transferCreatorFeesToPump', 'collectCoinCreatorFee'], pfee: [] },
  // paying a split token's recipients: anyone may; it moves nothing of the signer's but the fee and the accounts it opens
  payout: { pump: ['sweepCreatorFee', 'distributeCreatorFees', 'distributeCreatorFeesV2'], pumpAmm: ['sweepCreatorFee', 'transferCreatorFeesToPump', 'transferCreatorFeesToPumpV2'], pfee: ['crankDonationFeePda', 'createSocialFeePda'] },
};
export const MAX_PRIORITY_LAMPORTS = 10_000_000n; // 0.01 SOL of priority fee at most
// Token accounts a transaction may create: a launch makes yours for the new token, yours for wrapped SOL, and (paired
// dev buy) one for pump.fun's buyback wallet; a claim makes the creator vault's wrapped-SOL account (twice, idempotent).
// A paired split adds your own account for the pair token (paid to you at the lock) and the creator vault's; a payout may
// open the creator vaults' and the recipients' accounts for the pair token.
const MAX_ACCOUNTS = { launch: { total: 3, others: 1 }, lock: { total: 0, others: 0 }, claim: { total: 2, others: 1 }, payout: { total: 4, others: 4 } };

/* ───────────── wire format ───────────── */

function reader(bytes) {
  let i = 0;
  const need = (n) => { if (i + n > bytes.length) throw new Error('The transaction is cut short.'); };
  return {
    u8() { need(1); return bytes[i++]; },
    bytes(n) { need(n); const b = bytes.subarray(i, i + n); i += n; return b; },
    shortvec() { let v = 0, s = 0, b; do { b = this.u8(); v |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return v; },
    done: () => i === bytes.length,
  };
}
const u32 = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] * 2 ** 24);
const u64 = (b, o) => { let v = 0n; for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(b[o + k]); return v; };
const same = (data, disc) => data.length >= 8 && disc.every((x, k) => data[k] === x);

/** A serialized legacy or v0 transaction → its parts. */
export function parseTx(bytes) {
  const r = reader(bytes);
  const nSig = r.shortvec();
  r.bytes(64 * nSig);
  let version = 'legacy';
  const first = r.u8();
  let header;
  if (first & 0x80) { version = first & 0x7f; if (version !== 0) throw new Error(`Unsupported transaction version ${version}.`); header = [r.u8(), r.u8(), r.u8()]; } else header = [first, r.u8(), r.u8()];
  const keys = Array.from({ length: r.shortvec() }, () => bs58.encode(r.bytes(32)));
  r.bytes(32); // recent blockhash
  const instructions = Array.from({ length: r.shortvec() }, () => {
    const programIndex = r.u8();
    const accounts = Array.from(r.bytes(r.shortvec()));
    const data = r.bytes(r.shortvec());
    return { programIndex, accounts, data };
  });
  const lookups = version === 0 ? Array.from({ length: r.shortvec() }, () => ({ table: bs58.encode(r.bytes(32)), writable: Array.from(r.bytes(r.shortvec())), readonly: Array.from(r.bytes(r.shortvec())) })) : [];
  if (!r.done()) throw new Error('The transaction has trailing bytes.');
  return { nSig, version, header: { signers: header[0], readonlySigned: header[1], readonlyUnsigned: header[2] }, keys, instructions, lookups };
}

/* ───────────── the check ───────────── */

// the server's own cleaning of a name or ticker (api/launch.mjs): NFKC, invisible characters out, trimmed
const tidy = (s) => String(s ?? '').normalize('NFKC').replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
function borshString(d, o) { const n = u32(d, o); return [new TextDecoder().decode(d.subarray(o + 4, o + 4 + n)), o + 4 + n]; }

/**
 * Throws an Error that says what is wrong, or returns a summary. `want`:
 *   { kind: 'launch', payer, mint, devBuyLamports, name, symbol, rewards: 'holders'|'deployer'|'split', split? }
 *   { kind: 'lock', payer, mint, split }           a split's lock, when it is its own transaction
 *   { kind: 'claim', payer }
 *   { kind: 'payout', payer, mint }                paying a split token's recipients
 * `split` = { holders: [{ address, bps }], charities: [donation account addresses], pair: 'sol' | the pair token's mint }
 * (lib/split.js works them out from what the launcher typed). A split's summary (`split` in the result) is checked across
 * its transactions by checkSplit.
 */
export function checkTx(bytes, want) {
  const t = parseTx(bytes);
  const fail = (why) => { throw new Error(`This transaction was not signed: ${why}`); };
  const signers = want.kind === 'launch' ? [want.payer, want.mint] : [want.payer];
  if (['lock', 'payout'].includes(want.kind) && !want.mint) fail('it names no token.');
  if ((want.kind === 'lock' || want.rewards === 'split') && !want.split) fail('the split to check is missing.');
  if (t.header.signers !== signers.length || t.nSig !== signers.length) fail('it asks for an unexpected signer.');
  signers.forEach((s, k) => { if (t.keys[k] !== s) fail(k === 0 ? 'your wallet is not the one paying for it.' : 'it is not signed by the new token address.'); });
  const allowed = ALLOWED[want.kind];
  if (!allowed) fail('unknown kind.');
  const budget = want.kind === 'launch' ? BigInt(want.devBuyLamports || 0) + 1_000n : 0n; // SOL the transaction may move out on its own
  let spent = 0n, cuLimit = 200_000n, cuPrice = 0n, created = 0, accounts = 0;
  // token accounts this transaction creates for YOUR wallet (address index → mint index). The ATA program derives the
  // address from (wallet, mint) and refuses any other, so an index in here is an account only your wallet controls.
  const yours = new Map(), others = new Set();
  const mintIndex = want.mint ? t.keys.indexOf(want.mint) : -1;
  const key = (i) => (i < t.keys.length ? t.keys[i] : null); // an account from a lookup table cannot be checked: refused
  const seen = { configs: 0, locks: [], opens: [] };
  const yoursFor = (i, mint = null) => yours.has(i) && (mint == null || yours.get(i) === mint);
  for (const ix of t.instructions) {
    if (ix.programIndex >= t.keys.length) fail('it calls a program it does not name.');
    const program = t.keys[ix.programIndex], d = ix.data, acc = ix.accounts;
    if (program === PROGRAMS.computeBudget) {
      if (d[0] === 2) cuLimit = BigInt(u32(d, 1));
      else if (d[0] === 3) cuPrice = u64(d, 1);
      else if (d[0] !== 1 && d[0] !== 4) fail('it sets an unknown compute-budget option.');
    } else if (program === PROGRAMS.system) {
      // only a transfer from the wallet, to wrap the dev buy's SOL for a paired swap
      if (u32(d, 0) !== 2 || acc[0] !== 0 || want.kind !== 'launch') fail('it moves SOL in a way a launch does not need.');
      if (!yoursFor(acc[1])) fail('it sends SOL to an account that is not yours.');
      spent += u64(d, 4);
    } else if (program === PROGRAMS.ata) {
      if (!(d.length === 0 || d[0] === 0 || d[0] === 1) || acc[0] !== 0 || acc.length < 4) fail('it creates a token account in an unexpected way.');
      if (acc[2] === 0) yours.set(acc[1], acc[3]); else others.add(acc[1]);
      const pairSplit = want.split && want.split.pair !== 'sol' ? 1 : 0;
      if (++accounts > MAX_ACCOUNTS[want.kind].total + 2 * pairSplit || others.size > MAX_ACCOUNTS[want.kind].others + pairSplit) fail('it creates more token accounts than it needs, paid by you.');
    } else if (program === PROGRAMS.token || program === PROGRAMS.token2022) {
      // SyncNative (wrap SOL) and CloseAccount back to the wallet only: never a transfer, approval or authority change
      if (d[0] === 17 && yoursFor(acc[0])) continue;
      if (d[0] === 9 && yoursFor(acc[0]) && acc[1] === 0 && acc[2] === 0) continue;
      fail('it moves or approves tokens from your accounts.');
    } else if (program === PROGRAMS.pfee) {
      const name = allowed.pfee.find((n) => same(d, IX[n]));
      if (!name) fail(`it calls a pump.fun fee instruction a ${want.kind} does not need.`);
      if (SPLIT_IXS.includes(name)) {
        if (!want.split) fail('it changes who earns the creator fee.');
        // every split step is for THIS token and signed and paid by your wallet
        if (acc[2] !== 0) fail('a step of the split is not done by your wallet.');
        const mintAt = name === 'createDonationFeePda' ? 7 : 4;
        if (key(acc[mintAt]) !== want.mint) fail('the split is for another token.');
        const sp = want.split;
        if (name === 'createFeeSharingConfig') seen.configs++;
        if (name === 'createDonationFeePda') {
          const at = key(acc[5]);
          if (!sp.charities.includes(at)) fail('it opens a charity account you did not pick.');
          seen.opens.push(at);
        }
        if (name === 'updateFeeShares' || name === 'updateFeeSharesV2') {
          const v2 = name === 'updateFeeSharesV2';
          if (v2 !== (sp.pair !== 'sol')) fail('the split is set up for the wrong pair.');
          // (the pair token may come from the pair's lookup table: then pump.fun itself checks it against the token)
          if (v2 && key(acc[14]) !== null && key(acc[14]) !== sp.pair) fail('the split is set up for the wrong pair.');
          // the recipients, exactly: count, then each address and share in basis points
          const n = u32(d, 8);
          if (d.length !== 12 + 34 * n) fail('the split is cut short.');
          const got = Array.from({ length: n }, (_, k) => ({ address: bs58.encode(d.subarray(12 + 34 * k, 44 + 34 * k)), bps: d[44 + 34 * k] | (d[45 + 34 * k] << 8) }));
          if (got.length !== sp.holders.length || got.some((h, k) => h.address !== sp.holders[k].address || h.bps !== sp.holders[k].bps)) fail('the split is not the one you entered.');
          // what the creator vault holds at the lock is paid to the old shareholder: you (and, paired, your own account)
          const rest = acc.slice(v2 ? 19 : 18);
          if (v2 ? !(rest.length === 2 && rest[0] === 0 && yoursFor(rest[1])) : !(rest.length === 1 && rest[0] === 0)) fail('the split would pay waiting fees to someone else.');
          seen.locks.push(got);
        }
      } else if (name === 'crankDonationFeePda') {
        if (acc[2] !== 0) fail('it asks your wallet to pay in an unexpected way.');
      } else if (name === 'createSocialFeePda') {
        if (acc[0] !== 0) fail('it asks your wallet to pay in an unexpected way.');
      }
    } else if (program === PROGRAMS.pump || program === PROGRAMS.pumpAmm) {
      const names = allowed[program === PROGRAMS.pump ? 'pump' : 'pumpAmm'];
      const name = names.find((n) => same(d, IX[n]));
      if (!name) fail(`it calls a pump.fun instruction a ${want.kind} does not need.`);
      if (name === 'createV2') {
        created++;
        const [nm, o1] = borshString(d, 8), [sym, o2] = borshString(d, o1), [, o3] = borshString(d, o2);
        // creator: pubkey, is_mayhem_mode: bool, is_cashback_enabled: (bool), creator_fee_bps: (u64), is_holder_reward: (bool)
        if (d.length < o3 + 32 + 1 + 1 + 8 + 1) fail('its create instruction is cut short.');
        const creator = bs58.encode(d.subarray(o3, o3 + 32)), holders = d[o3 + 32 + 1 + 1 + 8] === 1;
        if (nm !== tidy(want.name) || sym !== tidy(want.symbol).toUpperCase()) fail('the token name or ticker is not the one you entered.');
        if (creator !== want.payer) fail('the token would be created for another wallet.');
        if (want.rewards === 'deployer' && holders) fail('the creator fee would go to holders, not to your wallet.');
        if (want.rewards === 'split' && holders) fail('the creator fee would go to holders, not to your split.');
        if (want.rewards === 'holders' && !holders) fail('the creator fee would go to your wallet, not to holders.');
      }
      if (name === 'buyExactSolIn') {
        // accounts: global, fee recipient, mint, curve, curve's account, YOUR account for the token, you, …
        if (d.length < 24 || acc[2] !== mintIndex || acc[6] !== 0 || !yoursFor(acc[5], mintIndex)) fail('the dev buy does not buy the new token into your wallet.');
        if (u64(d, 16) === 0n) fail('the dev buy has no minimum amount of tokens.');
        spent += u64(d, 8);
      }
      if (name === 'distributeCreatorFees' && key(acc[0]) !== want.mint) fail('it pays out another token.');
      if (name === 'distributeCreatorFeesV2' && key(acc[1]) !== want.mint) fail('it pays out another token.');
      if (name === 'multiHopSwap') {
        // accounts: you, your wrapped-SOL account (in), YOUR account for the new token (out), …; the new mint in its hops
        if (d.length < 24 || acc[0] !== 0 || !yoursFor(acc[1]) || !yoursFor(acc[2], mintIndex) || !acc.includes(mintIndex)) fail('the dev buy does not buy the new token into your wallet.');
        if (u64(d, 16) === 0n) fail('the dev buy has no minimum amount of tokens.');
        if (u64(d, 8) > budget) fail('the dev buy is larger than the one you entered.');
      }
    } else fail(`it calls a program a ${want.kind} does not use (${program}).`);
  }
  if (want.kind === 'launch' && created !== 1) fail('it does not create exactly one token.');
  if (spent > budget) fail('it spends more SOL than the dev buy you entered.');
  const priority = (cuLimit * cuPrice) / 1_000_000n;
  if (priority > MAX_PRIORITY_LAMPORTS) fail('its priority fee is unusually high.');
  return { instructions: t.instructions.length, spentLamports: spent, priorityLamports: priority, split: seen };
}

/**
 * A split across its transactions (in the order they are sent: the launch, then its lock), from each checkTx summary:
 * sharing switched on once (unless it already is: `configExists`), before the lock; each picked charity's account opened
 * once; ONE lock. Throws like checkTx.
 */
export function checkSplit(summaries, want) {
  const fail = (why) => { throw new Error(`This transaction was not signed: ${why}`); };
  const configs = summaries.map((s) => s.split.configs), locks = summaries.map((s) => s.split.locks.length);
  const configAt = configs.findIndex((n) => n > 0), lockAt = locks.findIndex((n) => n > 0);
  const nConfig = configs.reduce((a, b) => a + b, 0), nLock = locks.reduce((a, b) => a + b, 0);
  if (nConfig !== (want.configExists ? 0 : 1)) fail('the split is not switched on exactly once.');
  if (nLock !== 1) fail('the split is not locked exactly once.');
  if (!want.configExists && configAt > lockAt) fail('the split is locked before it is switched on.');
  const opens = summaries.flatMap((s) => s.split.opens);
  if (opens.length !== new Set(opens).size || [...want.split.charities].sort().join() !== [...opens].sort().join()) fail('it does not open exactly the charity accounts you picked.');
  return true;
}
