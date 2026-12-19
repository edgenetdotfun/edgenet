// Launch form validation and pump.fun curve pricing. A throwaway database: nothing here touches a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'edgenet-test-')), 'test.db');
process.env.LOG = '0'; process.env.RECORDS = '0'; process.env.PAINTER = '0';
const { validate, cleanMessage } = await import('../api/launch.mjs');
const { tokensForSol, solForTokens, CURVE_FEE } = await import('../lib/pump.mjs');
const { hasLink } = await import('../lib/records.js');

const base = { wallet: 'x', name: 'Quantum Inu', symbol: 'qinu', pair: 'sol' };

test('a launch form is cleaned and normalised', () => {
  const f = validate({ ...base, name: '  Quantum\u200b Inu ', devBuySol: '0.5' });
  assert.equal(f.name, 'Quantum Inu');
  assert.equal(f.symbol, 'QINU');
  assert.equal(f.devBuyLamports, 500_000_000n);
  assert.equal(f.rewards, 'holders');
  assert.equal(validate({ ...base, rewards: 'deployer' }).rewards, 'deployer');
});

test('bad tickers, names and dev buys are refused', () => {
  assert.throws(() => validate({ ...base, symbol: 'TOO LONG TICKER' }), /ticker/);
  assert.throws(() => validate({ ...base, symbol: '' }), /ticker/);
  assert.throws(() => validate({ ...base, name: '' }), /name/);
  assert.throws(() => validate({ ...base, devBuySol: -1 }), /dev buy/);
  assert.throws(() => validate({ ...base, devBuySol: 1e6 }), /dev buy/);
  assert.throws(() => validate({ ...base, devBuySol: 0.0001 }), /smallest dev buy/);
});

test('messages are cleaned, and links are refused but ordinary sentences are not', () => {
  assert.equal(cleanMessage('a\r\nb\t c  \n\n\n\nd'), 'a\nb  c\n\nd');
  for (const t of ['visit edgenet.fun', 'https://x.com/a', 'www.example', 'join t.me/abc', 'discord.gg/x']) assert.ok(hasLink(t), t);
  for (const t of ['Buy now.So good', 'lfg.to the moon', 'Version 1.0 is here']) assert.ok(!hasLink(t), t);
  assert.throws(() => validate({ ...base, message: 'see edgenet.fun' }), /Links/);
});

// a fresh pump.fun curve: 1.073B virtual tokens against 30 virtual SOL, 793.1M for sale
const curve = { virtual_token_reserves: 1_073_000_000_000_000n, virtual_quote_reserves: 30_000_000_000n, real_token_reserves: 793_100_000_000_000n };

test('a buy on a fresh curve prices like pump.fun', () => {
  const tokens = tokensForSol(curve, 1_000_000_000n); // 1 SOL
  const net = BigInt(Math.floor(1e9 * (1 - CURVE_FEE)));
  assert.equal(tokens, curve.virtual_token_reserves - (curve.virtual_quote_reserves * curve.virtual_token_reserves) / (curve.virtual_quote_reserves + net));
  assert.ok(tokens > 34_000_000_000_000n && tokens < 35_000_000_000_000n, String(tokens)); // about 34.1M tokens
});

test('a buy never returns more than the curve holds, and selling back loses the fees', () => {
  assert.equal(tokensForSol(curve, 10_000_000_000_000n), curve.real_token_reserves);
  const tokens = tokensForSol(curve, 1_000_000_000n);
  const after = { ...curve, virtual_token_reserves: curve.virtual_token_reserves - tokens, virtual_quote_reserves: curve.virtual_quote_reserves + BigInt(Math.floor(1e9 * (1 - CURVE_FEE))) };
  const back = solForTokens(after, tokens);
  assert.ok(back < 1_000_000_000n && back > 950_000_000n, String(back));
  assert.equal(tokensForSol(curve, 0n), 0n);
  assert.equal(solForTokens(curve, 0n), 0n);
});
