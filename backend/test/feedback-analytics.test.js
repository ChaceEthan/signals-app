'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { sanitizeErrorText, dailyUserHash, aggregateAnalytics, kigaliDay } = require('../src/feedback-analytics');
const read = f => fs.readFileSync(path.join(__dirname, '../../', f), 'utf8');

async function withServer(fn) {
  const store = createStore(':memory:');
  const app = createApp({ store, env: { ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com' } });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const signup = async email => {
    const res = await fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123' }),
    });
    return res.headers.get('set-cookie');
  };
  try { await fn({ base, store, signup }); }
  finally { await new Promise(r => app.server.close(r)); }
}
const post = (base, p, cookie, body, extra = {}) => fetch(base + p, {
  method: 'POST', headers: { 'content-type': 'application/json', cookie, ...extra },
  body: JSON.stringify(body),
});

test('feedback: auth wall, validation, admin-only list/resolve/delete, rate limit', async () => {
  await withServer(async ({ base, signup }) => {
    let res = await post(base, '/api/feedback', '', { category: 'bug', message: 'Chart broken' });
    assert.equal(res.status, 401);
    const admin = await signup('admin@example.com');
    const user = await signup('user@example.com');
    res = await post(base, '/api/feedback', user, { category: 'nope', message: 'hello there' });
    assert.equal(res.status, 400);
    res = await post(base, '/api/feedback', user, { category: 'bug', message: 'x' });
    assert.equal(res.status, 400);
    res = await post(base, '/api/feedback', user, { category: 'bug', message: 'Chart labels overlap on my phone' });
    assert.equal(res.status, 201);
    // Normal user cannot list feedback, even with the token.
    res = await fetch(base + '/api/admin/feedback', { headers: { cookie: user, 'x-admin-token': 'test-admin-token' } });
    assert.equal(res.status, 403);
    res = await fetch(base + '/api/admin/feedback', { headers: { cookie: admin, 'x-admin-token': 'test-admin-token' } });
    let data = await res.json();
    assert.equal(data.feedback.length, 1);
    assert.equal(data.open, 1);
    assert.equal(data.feedback[0].email, 'user@example.com');
    const id = data.feedback[0].id;
    res = await post(base, `/api/admin/feedback/${id}/resolve`, admin, { resolved: true }, { 'x-admin-token': 'test-admin-token' });
    assert.equal(res.status, 200);
    res = await fetch(base + '/api/admin/feedback', { headers: { cookie: admin, 'x-admin-token': 'test-admin-token' } });
    assert.equal((await res.json()).open, 0);
    res = await fetch(base + `/api/admin/feedback/${id}`, { method: 'DELETE', headers: { cookie: admin, 'x-admin-token': 'test-admin-token' } });
    assert.equal(res.status, 200);
    // Rate limit: 5/hour per user (1 already used above).
    for (let i = 0; i < 4; i++) await post(base, '/api/feedback', user, { category: 'idea', message: 'idea number ' + i });
    res = await post(base, '/api/feedback', user, { category: 'idea', message: 'one too many' });
    assert.equal(res.status, 429);
  });
});

test('analytics: aggregate only, hashed daily users, signups counted, no PII stored', async () => {
  await withServer(async ({ base, store, signup }) => {
    const admin = await signup('admin@example.com');
    const user = await signup('user@example.com');
    await post(base, '/api/analytics/event', user, { screen: 'signals' });
    await post(base, '/api/analytics/event', user, { screen: 'signals' });
    await post(base, '/api/analytics/event', admin, { screen: 'home' });
    await post(base, '/api/analytics/event', user, { screen: 'evil-screen-name' });
    const events = await store.listAnalyticsEvents();
    const raw = JSON.stringify(events);
    assert.ok(!raw.includes('user@example.com') && !raw.includes('admin@example.com'));
    for (const e of events) {
      assert.ok(!e.userId && !e.email && !e.ip);
      assert.match(e.userHash, /^[0-9a-f]{32}$/);
    }
    const res = await fetch(base + '/api/admin/analytics', { headers: { cookie: admin, 'x-admin-token': 'test-admin-token' } });
    const data = await res.json();
    const today = data.days[data.days.length - 1];
    assert.equal(today.day, kigaliDay());
    assert.equal(today.activeUsers, 2);
    assert.equal(today.signups, 2);
    assert.equal(today.screenViews, 4);
    assert.equal(today.screens.signals, 2);
    assert.equal(today.screens.other, 1);
    assert.equal(data.totalUsers, 2);
    // Hash rotates daily and differs per user.
    assert.notEqual(dailyUserHash('u1', '2027-01-01', {}), dailyUserHash('u1', '2027-01-02', {}));
    assert.notEqual(dailyUserHash('u1', '2027-01-01', {}), dailyUserHash('u2', '2027-01-01', {}));
    assert.equal(aggregateAnalytics([], 14).length, 14);
  });
});

test('client errors: sanitized (no email/token), admin list + delete', async () => {
  assert.ok(!sanitizeErrorText('fail for a@b.com token=supersecretvalue1234567890abcdef').includes('a@b.com'));
  assert.ok(!sanitizeErrorText('Bearer abcdefghijklmnopqrstuvwxyz0123456789').includes('abcdefghijklmnopqrstuvwxyz'));
  await withServer(async ({ base, signup }) => {
    const admin = await signup('admin@example.com');
    const user = await signup('user@example.com');
    let res = await post(base, '/api/client-errors', user, {
      message: 'TypeError for user@example.com token=abcdefgh12345678',
      stack: 'at x (https://app.example/?key=secretvalue)', screen: 'signals',
    });
    assert.equal(res.status, 202);
    res = await fetch(base + '/api/admin/client-errors', { headers: { cookie: user, 'x-admin-token': 'test-admin-token' } });
    assert.equal(res.status, 403);
    res = await fetch(base + '/api/admin/client-errors', { headers: { cookie: admin, 'x-admin-token': 'test-admin-token' } });
    const data = await res.json();
    assert.equal(data.errors.length, 1);
    assert.ok(!JSON.stringify(data.errors).includes('user@example.com'));
    assert.ok(!JSON.stringify(data.errors).includes('secretvalue'));
    res = await fetch(base + `/api/admin/client-errors/${data.errors[0].id}`,
      { method: 'DELETE', headers: { cookie: admin, 'x-admin-token': 'test-admin-token' } });
    assert.equal(res.status, 200);
  });
});

test('frontend: feedback screen in drawer, admin dashboard, privacy copy, SW v51', () => {
  const redesign = read('frontend/redesign.js');
  assert.match(redesign, /Send Feedback/);
  assert.match(redesign, /feedbackSection/);
  assert.match(redesign, /daily-rotating hash/);
  const app = read('frontend/app.js');
  assert.match(app, /FWTrackScreen/);
  assert.match(app, /\/api\/feedback/);
  assert.match(app, /\/api\/client-errors/);
  assert.match(read('frontend/index.html'), /analyticsBtn/);
  assert.match(read('frontend/sw.js'), /signals-app-v53/);
  assert.match(read('backend/src/public-pages.js'), /daily-rotating hash/);
  assert.match(read('backend/src/schema.js'), /CREATE TABLE IF NOT EXISTS feedback/);
  assert.match(read('backend/src/schema.js'), /analytics_events/);
});

test('feedback notifies admin only (inbox), sender gets none, admin own feedback notifies', async () => {
  await withServer(async ({ base, store, signup }) => {
    const admin = await signup('admin@example.com');
    const user = await signup('user@example.com');
    const long = 'Chart is broken on my phone ' + 'x'.repeat(200);
    let res = await post(base, '/api/feedback', user, { category: 'bug', message: long });
    assert.equal(res.status, 201);
    const users = await store.listUsers();
    const adminId = users.find(u => u.email === 'admin@example.com').id;
    const userId = users.find(u => u.email === 'user@example.com').id;
    const adminNotes = await store.listNotifications(adminId);
    assert.equal(adminNotes.length, 1);
    assert.equal(adminNotes[0].kind, 'feedback');
    assert.match(adminNotes[0].title, /New feedback — bug/);
    assert.ok(adminNotes[0].body.length < 200 && adminNotes[0].body.includes('...'));
    assert.ok(adminNotes[0].body.includes('user@example.com'));
    assert.equal(adminNotes[0].link, '/#admin');
    assert.equal((await store.listNotifications(userId)).length, 0);
    // Admin's own feedback still notifies the admin (test path).
    res = await post(base, '/api/feedback', admin, { category: 'idea', message: 'testing my own feedback' });
    assert.equal(res.status, 201);
    assert.equal((await store.listNotifications(adminId)).length, 2);
    // Unread badge count reflects it via API.
    res = await fetch(base + '/api/notifications/unread-count', { headers: { cookie: admin } });
    assert.equal((await res.json()).unread, 2);
    assert.match(read('frontend/sw.js'), /signals-app-v53/);
    assert.match(read('frontend/redesign.js'), /#admin/);
  });
});
