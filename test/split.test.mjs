// Creator fee splits: the shared rules (lib/split.js) and the browser's check of split transactions (lib/txcheck.js), on
// real transactions the server prepared on a local mainnet clone (e2e/split.mjs with KEEP_FIXTURES=1), and tampered copies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import * as S from '../lib/split.js';
import { checkTx, checkSplit, parseTx } from '../lib/txcheck.js';

const fixtures = JSON.parse(fs.readFileSync(new URL('./fixtures/split-txs.json', import.meta.url), 'utf8'));
const bytes = (b64) => Buffer.from(b64, 'base64');
const addr = () => Keypair.generate().publicKey.toBase58();
const launchWant = (f, split = f.split) => ({ kind: 'launch', payer: f.payer, mint: f.mint, devBuyLamports: BigInt(f.devBuy), name: f.name, symbol: f.symbol, rewards: 'split', split });
const sums = (f, split = f.split) => [checkTx(bytes(f.tx), launchWant(f, split)), ...(f.lock ? [checkTx(bytes(f.lock), { kind: 'lock', payer: f.payer, mint: f.mint, split })] : [])];
const launches = fixtures.filter((f) => f.kind === 'launch');

test('the addresses match web3.js', () => {
  const mint = addr();
  assert.equal(S.sharingConfigAddress(mint), PublicKey.findProgramAddressSync([Buffer.from('sharing-config'), new PublicKey(mint).toBuffer()], new PublicKey(S.PFEE))[0].toBase58());
  const id = Buffer.alloc(8); id.writeBigUInt64LE(583231n);
  assert.equal(S.socialFeeAddress('583231'), PublicKey.findProgramAddressSync([Buffer.from('social-fee-pda'), Buffer.from('583231'), Buffer.from([S.PLATFORM_GITHUB])], new PublicKey(S.PFEE))[0].toBase58());
});

test('the rules: 1 to 10 recipients, shares adding up to 100%, no duplicates, GitHub and charities on SOL only', () => {
  const mint = addr(), w = addr();
  assert.equal(S.shareholders(mint, [{ kind: 'wallet', id: w, bps: 10_000 }]).length, 1);
  assert.throws(() => S.shareholders(mint, []), /at least one/);
  assert.throws(() => S.shareholders(mint, Array.from({ length: 11 }, () => ({ kind: 'wallet', id: addr(), bps: 1 }))), /at most 10/);
  assert.throws(() => S.shareholders(mint, [{ kind: 'wallet', id: w, bps: 5000 }]), /add up to 50%/);
  assert.throws(() => S.shareholders(mint, [{ kind: 'wallet', id: w, bps: 5000 }, { kind: 'wallet', id: w, bps: 5000 }]), /twice/);
  assert.throws(() => S.shareholders(mint, [{ kind: 'wallet', id: w, bps: 0.5 }]), /between/);
  assert.throws(() => S.shareholders(mint, [{ kind: 'github', id: '583231', bps: 10_000 }], { pair: addr() }), /SOL-paired/);
  assert.throws(() => S.shareholders(mint, [{ kind: 'nobody', id: w, bps: 10_000 }]), /wallet, a GitHub account or a charity/);
});

test('every split the server prepared passes, in one transaction and in two', () => {
  assert.ok(launches.some((f) => f.lock) && launches.some((f) => !f.lock), 'fixtures cover both');
  for (const f of launches) assert.doesNotThrow(() => checkSplit(sums(f), { split: f.split }), f.label);
  for (const f of fixtures.filter((x) => x.kind === 'payout')) assert.doesNotThrow(() => checkTx(bytes(f.tx), { kind: 'payout', payer: f.payer, mint: f.mint }), f.label);
});

test('a split with other recipients or other shares is refused', () => {
  for (const f of launches) {
    const swapped = { ...f.split, holders: f.split.holders.map((h, i) => (i === 0 ? { ...h, address: addr() } : h)) };
    assert.throws(() => checkSplit(sums(f, swapped), { split: swapped }), /not the one you entered/, f.label);
    if (f.split.holders.length > 1) {
      const moved = { ...f.split, holders: f.split.holders.map((h, i) => ({ ...h, bps: h.bps + (i === 0 ? 1 : i === 1 ? -1 : 0) })) };
      assert.throws(() => checkSplit(sums(f, moved), { split: moved }), /not the one you entered/, f.label);
    }
  }
});

test('the launch alone, without its lock, or a lock without a split, is refused', () => {
  const two = launches.find((f) => f.lock);
  assert.throws(() => checkSplit([checkTx(bytes(two.tx), launchWant(two))], { split: two.split }), /not locked exactly once/);
  // a plain holders launch must not switch fee sharing on
  assert.throws(() => checkTx(bytes(two.tx), { ...launchWant(two), rewards: 'deployer', split: undefined }), /changes who earns|creator fee/);
  assert.throws(() => checkTx(bytes(two.lock), { kind: 'lock', payer: two.payer, mint: two.mint }), /split to check is missing/);
});

test('a split for another token, another payer, or a charity not picked is refused', () => {
  const f = launches.find((x) => x.lock) || launches[0];
  assert.throws(() => checkTx(bytes(f.lock || f.tx), { ...(f.lock ? { kind: 'lock' } : launchWant(f)), payer: addr(), mint: f.mint, split: f.split }), /paying|not done by your wallet|signer/);
  const withCharity = launches.find((x) => x.split.charities.length);
  if (withCharity) {
    const none = { ...withCharity.split, charities: [] };
    assert.throws(() => sums(withCharity, none), /charity account you did not pick/);
  }
});

test('a payout of another token is refused', () => {
  const f = fixtures.find((x) => x.kind === 'payout');
  assert.throws(() => checkTx(bytes(f.tx), { kind: 'payout', payer: f.payer, mint: launches.find((l) => l.mint !== f.mint).mint }), /another token|token/);
});

test('fixtures are v0 transactions paid by the launcher', () => {
  for (const f of launches) assert.equal(parseTx(bytes(f.tx)).keys[0], f.payer, f.label);
});

/* ── the split as recorded on Edgenet (lib/records.js) and checked in the browser ── */
import anchor from '@coral-xyz/anchor';
import { splitText, parseSplit } from '../lib/records.js';
import { feesIdl } from '../lib/pump.mjs';

const recorded = (f) => ({ symbol: f.symbol, name: f.name, mint: f.mint, config: S.sharingConfigAddress(f.mint), pair: f.split.pair === 'sol' ? 'SOL' : f.split.pair, slot: 123,
  recipients: f.split.holders.map((h) => ({ ...h, kind: 'wallet', id: h.address })) });

test('a split record reads back as written', () => {
  const mint = addr(), w = addr();
  const rs = [{ kind: 'wallet', id: w, bps: 4000 }, { kind: 'github', id: '583231', bps: 2500 }, { kind: 'charity', id: '0xdc5048cf6f801b9b9a3d2d671f1869386bd455ec1fd4f2fb181c26985ec4ad46', bps: 3500 }]
    .map((r) => ({ ...r, address: S.recipientAddress(mint, r) }));
  const text = splitText({ symbol: 'Q', name: 'Q', mint, config: S.sharingConfigAddress(mint), pair: 'SOL', slot: 9, recipients: rs });
  const back = parseSplit(text);
  assert.deepEqual(back.recipients, rs.map(({ kind, id, bps, address }) => ({ bps, kind, id, address })));
  assert.equal(back.mint, mint);
  assert.deepEqual(S.splitRecordChecks(mint, back.recipients), { derive: true, total: true });
  // another address for the GitHub account, or another share: refused
  const moved = back.recipients.map((r, i) => (i === 1 ? { ...r, address: addr() } : r));
  assert.equal(S.splitRecordChecks(mint, moved).derive, false);
  assert.equal(S.splitRecordChecks(mint, back.recipients.map((r, i) => (i === 0 ? { ...r, bps: 3999 } : r))).total, false);
  // the same charity names another account for another token
  assert.equal(S.splitRecordChecks(addr(), back.recipients).derive, false);
  assert.equal(parseSplit(text.replace('EDGENET SPLIT v1', 'EDGENET SPLIT v2')), null);
  assert.equal(parseSplit(`${text}\nrecipient: 1.00% wallet`), null);
  for (const f of launches) assert.ok(Buffer.byteLength(splitText(recorded(f))) < 4340, f.label);
});

test("the browser's reading of pump.fun's sharing config matches Anchor's", async () => {
  const coder = new anchor.BorshAccountsCoder(feesIdl);
  const mint = Keypair.generate().publicKey, admin = Keypair.generate().publicKey;
  const shareholders = Array.from({ length: 10 }, (_, i) => ({ address: Keypair.generate().publicKey, shareBps: i < 9 ? 1000 : 1000 }));
  for (const adminRevoked of [true, false]) {
    const data = await coder.encode('SharingConfig', { bump: 254, version: 1, status: { Active: {} }, mint, admin, admin_revoked: adminRevoked, shareholders: shareholders.map((h) => ({ address: h.address, share_bps: h.shareBps })) });
    const d = S.decodeSharingConfig(data);
    assert.equal(d.mint, mint.toBase58());
    assert.equal(d.locked, adminRevoked);
    assert.deepEqual(d.shareholders, shareholders.map((h) => ({ address: h.address.toBase58(), bps: h.shareBps })));
  }
  assert.equal(S.decodeSharingConfig(new Uint8Array(100)), null);
});
