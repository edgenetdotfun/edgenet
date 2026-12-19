import { test } from 'node:test';
import assert from 'node:assert/strict';
import { certText, parseRecord, messageStatement, messageMemo, parseMessage, sortHolders, holdersRoot } from '../lib/records.js';

const msg = { symbol: 'EDGE', mint: '5RLfuXNGArPGHwcCk1wsBWwdJ8cN6Wf97bRj2va7edge', deployer: 'EDGEjnfBGbSKXZmZ2En2xzw7SgvpdKAL98WASC1JTdDi', text: 'Built for the post quantum era.\n\nSecond line.' };

test('an unsigned message round-trips', () => {
  const p = parseMessage(messageMemo(msg));
  assert.equal(p.sig, null);
  assert.equal(p.text, msg.text);
  assert.equal(p.deployer, msg.deployer);
  assert.equal(p.statement, messageStatement(msg));
});

test('a signed message gives back the exact statement the wallet signed', () => {
  const p = parseMessage(messageMemo(msg, '3xSig'));
  assert.equal(p.sig, '3xSig');
  assert.equal(p.statement, messageStatement(msg));
  assert.equal(p.text, msg.text);
});

test('other memos are not messages', () => {
  assert.equal(parseMessage('EDGENET CERTIFICATE v1\nmint: x'), null);
  assert.equal(parseMessage('EDGENET MESSAGE v1\ntoken: $A B\ndeployer: C\nnot blank\ntext'), null);
});

test('a certificate parses back into its fields', () => {
  const c = { symbol: 'EDGE', name: 'Edgenet', mint: 'M', launcher: 'L', launchTx: 'T', launchedAt: Date.UTC(2026, 11, 18), supply: '1000000000', metadataUri: 'ipfs://x', metadataSha256: 'ab', paintSlot: 194007, paintTx: 'P' };
  const r = parseRecord(certText(c));
  assert.equal(r.head, 'EDGENET CERTIFICATE v1');
  assert.equal(r.mint, 'M');
  assert.equal(r.painted, 'Edgenet block 194007, tx P');
});

test('holders sort by amount, then owner, and the root depends on every entry', () => {
  const list = [['b', '5'], ['a', '5'], ['c', '9']];
  assert.deepEqual(sortHolders(list).map((h) => h[0]), ['c', 'a', 'b']);
  const owners = ['11111111111111111111111111111111', 'So11111111111111111111111111111111111111112'];
  const root = holdersRoot([[owners[0], '2'], [owners[1], '1']]);
  assert.match(root, /^[0-9a-f]{64}$/);
  assert.notEqual(root, holdersRoot([[owners[0], '2'], [owners[1], '3']]));
  assert.equal(holdersRoot([]), '0'.repeat(64));
});
