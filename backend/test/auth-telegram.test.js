'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hashPassword, verifyPassword, safeEqual } = require('../src/auth');
const { formatSignal, formatResolution, sendTelegram } = require('../src/telegram');

test('password hashing: correct verifies, wrong fails, salt differs', () => {
  const h1 = hashPassword('correct horse battery');
  const h2 = hashPassword('correct horse battery');
  assert.notEqual(h1, h2);
  assert.ok(verifyPassword('correct horse battery', h1));
  assert.equal(verifyPassword('wrong password', h1), false);
  assert.equal(verifyPassword('anything', 'garbage'), false);
});

test('safeEqual for admin token', () => {
  assert.ok(safeEqual('secret-token', 'secret-token'));
  assert.equal(safeEqual('secret-token', 'other'), false);
  assert.equal(safeEqual('', 'x'), false);
  assert.equal(safeEqual(null, null), false);
});

const sample = { symbol: 'BTCUSDT', direction: 'BUY', score: 6, confidence: 86, entry: 48656.63, takeProfit1: 49500, takeProfit2: 50100, stopLoss: 48100, riskReward1: 1.5, riskReward2: 2.5, reasons: ['15m trend is up <script>'] };

test('telegram formatter includes TP/SL, disclaimer, escapes HTML', () => {
  const text = formatSignal(sample);
  assert.match(text, /🟢 <b>BTCUSDT — BUY<\/b>/);
  assert.match(text, /TP1:/); assert.match(text, /Stop Loss:/);
  assert.match(text, /Past performance does not guarantee\s+future results/);
  assert.doesNotMatch(text, /<script>/);
});

test('telegram resolution formatter reports losses too', () => {
  const text = formatResolution({ ...sample, status: 'sl_hit', resolvedPrice: 48100 });
  assert.match(text, /STOP LOSS HIT/);
});

test('sendTelegram without env does not throw and reports not_configured', async () => {
  const r = await sendTelegram('hi', { token: '', chatId: '' });
  assert.deepEqual(r, { sent: false, reason: 'not_configured' });
});

test('sendTelegram posts to Bot API when configured (mocked, no network)', async () => {
  let called = null;
  const fakeFetch = async (url, opts) => { called = { url, body: JSON.parse(opts.body) }; return { ok: true }; };
  const r = await sendTelegram('hello', { token: 'TESTTOKEN', chatId: '-100123', fetchImpl: fakeFetch });
  assert.equal(r.sent, true);
  assert.match(called.url, /api\.telegram\.org\/botTESTTOKEN\/sendMessage/);
  assert.equal(called.body.chat_id, '-100123');
});
