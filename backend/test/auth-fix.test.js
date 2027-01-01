'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');

async function withServer(fn) {
  process.env.ADMIN_TOKEN = 'test-admin-token';
  process.env.ADMIN_EMAILS='owner@b.rw';
  const app = createApp({
    store: createStore(':memory:'),
    fetchCandlesImpl: async () => [],
    fetchPriceImpl: async () => 100,
    sendTelegramImpl: async () => ({ sent: false, reason: 'not_configured' }),
  });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { await fn(base, app); } finally { app.server.close(); }
}
async function post(base, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, cookie: res.headers.get('set-cookie'), body: await res.json().catch(() => ({})) };
}

test('auth errors distinguish no-account, wrong password, duplicate signup', async () => {
  await withServer(async (base) => {
    const noAccount = await post(base, '/api/auth/login', { email: 'new@b.rw', password: 'password123' });
    assert.equal(noAccount.status, 401);
    assert.equal(noAccount.body.code, 'no_account');
    assert.match(noAccount.body.error, /Register screen first/);

    const signup = await post(base, '/api/auth/signup', { email: ' New@B.rw ', password: 'password123' });
    assert.equal(signup.status, 201);
    assert.equal(signup.body.user.email, 'new@b.rw');
    assert.match(signup.cookie, /HttpOnly/);
    assert.match(signup.cookie, /SameSite=Lax/);

    const duplicate = await post(base, '/api/auth/signup', { email: 'new@b.rw', password: 'password123' });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, 'account_exists');

    const wrong = await post(base, '/api/auth/login', { email: 'new@b.rw', password: 'wrong-password' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, 'wrong_password');

    const ok = await post(base, '/api/auth/login', { email: 'new@b.rw', password: 'password123' });
    assert.equal(ok.status, 200);
    const cookie = ok.cookie.split(';')[0];
    const me = await (await fetch(base + '/api/me', { headers: { cookie } })).json();
    assert.equal(me.user.email, 'new@b.rw');
    assert.equal((await fetch(base + '/api/journal', { headers: { cookie } })).status, 200);
    assert.equal((await fetch(base + '/api/signals', { headers: { cookie } })).status, 200);
  });
});

test('admin reset-password recovers a forgotten password and kills old sessions', async () => {
  await withServer(async (base) => {
    const signup = await post(base, '/api/auth/signup', { email: 'owner@b.rw', password: 'old-password-1' });
    const oldCookie = signup.cookie.split(';')[0];

    const noToken = await post(base, '/api/admin/reset-password', { email: 'owner@b.rw', newPassword: 'new-password-2' });
    assert.equal(noToken.status, 403);

    const missing = await post(base, '/api/admin/reset-password',
      { email: 'ghost@b.rw', newPassword: 'new-password-2' }, { 'x-admin-token': 'test-admin-token', cookie: oldCookie });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'no_account');

    const reset = await post(base, '/api/admin/reset-password',
      { email: 'owner@b.rw', newPassword: 'new-password-2' }, { 'x-admin-token': 'test-admin-token', cookie: oldCookie });
    assert.equal(reset.status, 200);

    const meOld = await (await fetch(base + '/api/me', { headers: { cookie: oldCookie } })).json();
    assert.equal(meOld.user, null);
    assert.equal((await post(base, '/api/auth/login', { email: 'owner@b.rw', password: 'old-password-1' })).status, 401);
    assert.equal((await post(base, '/api/auth/login', { email: 'owner@b.rw', password: 'new-password-2' })).status, 200);
  });
});

test('change-password requires login and current password', async () => {
  await withServer(async (base) => {
    assert.equal((await post(base, '/api/auth/change-password',
      { currentPassword: 'x', newPassword: 'new-password-2' })).status, 401);
    const signup = await post(base, '/api/auth/signup', { email: 'c@b.rw', password: 'password123' });
    const cookie = signup.cookie.split(';')[0];
    assert.equal((await post(base, '/api/auth/change-password',
      { currentPassword: 'wrong-password', newPassword: 'new-password-2' }, { cookie })).status, 401);
    assert.equal((await post(base, '/api/auth/change-password',
      { currentPassword: 'password123', newPassword: 'new-password-2' }, { cookie })).status, 200);
    assert.equal((await post(base, '/api/auth/login', { email: 'c@b.rw', password: 'new-password-2' })).status, 200);
  });
});
