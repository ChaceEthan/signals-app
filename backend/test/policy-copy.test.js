'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = p => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');

test('policy/footer/detail/Telegram use professional risk disclosure, no scary repetition', () => {
  const surfaces = [
    read('frontend/index.html'), read('frontend/redesign.js'),
    read('frontend/app.js'), read('backend/src/telegram.js'),
    read('backend/src/insights.js'),
  ].join('\n');
  // The exact quoted policy sentence and its scary fragments are gone
  // from these user-facing surfaces.
  assert.doesNotMatch(surfaces, /Do not trade real money on unproven signals/);
  assert.doesNotMatch(surfaces, /Paper only — do not trade real money/);
  assert.doesNotMatch(surfaces, /Paper\/unvalidated · [Nn]o profit guarantee/);
  assert.doesNotMatch(surfaces, /never trade real money on them/);
  // Honest core remains.
  assert.match(surfaces, /Trading involves risk/);
  assert.match(surfaces, /Past performance does not guarantee\s+future results/);
  assert.match(surfaces, /no profit is guaranteed/i);
  assert.match(surfaces, /history is shown transparently, including losses/);
  assert.match(surfaces, /You make your own trading decisions/);
  assert.match(surfaces, /risk management/);
  // No proven/win-rate claim introduced.
  assert.doesNotMatch(surfaces, /proven signals|guaranteed returns|win rate of \d/);
});

test('premium copy focuses tools/analysis/alerts, payments off', () => {
  const { premiumComparison } = require('../src/insights');
  const p = premiumComparison();
  assert.equal(p.paymentsEnabled, false);
  assert.match(p.priceNote, /advanced analysis, tools and alerts/);
  assert.match(p.priceNote, /Payments are off/);
  assert.doesNotMatch(JSON.stringify(p), /unproven|paper\/unvalidated/);
});
