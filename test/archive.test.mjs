// The Edgenet archive checks without Edgenet: a real slice (the first 40 log entries and the checkpoint that covers
// them, as Edgenet served them) passes scripts/verify-archive.mjs, and any changed byte is caught.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectV2 } from '../lib/edge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'archive-slice.json');
const script = path.join(here, '..', 'scripts', 'verify-archive.mjs');
const check = (file) => spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
const tmp = (obj) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'arch-')), 'a.json'); fs.writeFileSync(f, JSON.stringify(obj)); return f; };
const slice = JSON.parse(fs.readFileSync(fixture, 'utf8'));

test('a real archive slice verifies offline', () => {
  const r = check(fixture);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /41 of 41 ML-DSA-44 signatures valid/);
  assert.match(r.stdout, /1 of 1 checkpoints/);
});

test('every archived transaction verifies from its bytes alone', () => {
  for (const t of slice.transactions) assert.ok(inspectV2(Uint8Array.from(Buffer.from(t.raw, 'base64'))).ok, t.tx);
});

test('a changed memo byte breaks its signature and the log root', () => {
  const a = structuredClone(slice);
  const t = a.transactions.find((x) => x.logIndex === 7), raw = Buffer.from(t.raw, 'base64');
  raw[raw.length - 2500] ^= 1; // inside the signed message
  t.raw = raw.toString('base64');
  const r = check(tmp(a));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /signature does not verify/);
});

test('a dropped entry or a wrong root is caught', () => {
  const a = structuredClone(slice);
  a.transactions = a.transactions.filter((x) => x.logIndex !== 3);
  assert.equal(check(tmp(a)).status, 1);
  const b = structuredClone(slice);
  b.checkpoints[0].root = '00'.repeat(32);
  assert.match(check(tmp(b)).stdout, /root 0{64}, rebuilt/);
});

test('another signer is caught', () => {
  const a = structuredClone(slice);
  a.painter = 'ApvQbQfRECN7M8R2mGXugSXh1hdJcSEt6aEX3urdffxU';
  assert.equal(check(tmp(a)).status, 1);
});

test('the archive anchor memo round-trips and is short', async () => {
  const { archiveAnchorText, parseArchiveAnchor } = await import('../lib/log.js');
  const a = { sha256: 'ab'.repeat(32), bytes: 3836864, transactions: 541, checkpoints: 94, geneses: ['wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk', 'AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC'] };
  const t = archiveAnchorText(a);
  assert.deepEqual(parseArchiveAnchor(t), a);
  assert.ok(Buffer.byteLength(t) < 300);
  assert.equal(parseArchiveAnchor(t.replace('sha256 ab', 'sha256 zz')), null);
});
