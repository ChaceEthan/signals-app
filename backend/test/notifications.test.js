'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { generateVapidKeys } = require('../src/push');
const read = f => fs.readFileSync(path.join(__dirname, '../../', f), 'utf8');

async function withServer(fn) {
  const keys = generateVapidKeys();
  const store = createStore(':memory:');
  const app = createApp({
    store,
    env: {
      ADMIN_TOKEN: 'test-admin-token', ADMIN_EMAILS: 'admin@example.com',
      VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
      VAPID_SUBJECT: 'mailto:owner@example.com',
    },
    sendPushImpl: async () => ({ status: 201 }),
  });
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const signup = async email => {
    const res = await fetch(base + '/api/auth/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123' }),
    });
    return res.headers.get('set-cookie');
  };
  try { await fn({ base, store, signup, app }); }
  finally { await new Promise(r => app.server.close(r)); }
}

test('inbox: auth wall, broadcast to all users incl sender, read/mark-all, backfill idempotent', async () => {
  await withServer(async ({ base, store, signup }) => {
    let res = await fetch(base + '/api/notifications');
    assert.equal(res.status, 401);
    const adminCookie = await signup('admin@example.com');
    const userCookie = await signup('user@example.com');
    // Pre-inbox broadcast in log -> backfilled once on first list.
    await store.addBroadcastLog({ title: 'Old news', message: 'Before inbox', link: '/learn', devices: 1, sent: 1, failed: 0, pruned: 0 });
    res = await fetch(base + '/api/notifications', { headers: { cookie: userCookie } });
    let data = await res.json();
    assert.equal(data.notifications.length, 1);
    assert.equal(data.unread, 1);
    assert.match(data.notifications[0].title, /Old news/);
    res = await fetch(base + '/api/notifications', { headers: { cookie: userCookie } });
    assert.equal((await res.json()).notifications.length, 1); // no duplicate

    // Broadcast: inbox for admin sender + user even with no push subs.
    res = await fetch(base + '/api/admin/broadcast', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'test-admin-token', cookie: adminCookie },
      body: JSON.stringify({ title: 'Market Closed', message: 'Holiday today', confirm: true }),
    });
    data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.inboxCreated, 2);
    for (const cookie of [adminCookie, userCookie]) {
      const list = await (await fetch(base + '/api/notifications', { headers: { cookie } })).json();
      assert.ok(list.notifications.some(n => /Market Closed/.test(n.title)));
      assert.equal(list.notifications[0].title.includes('Market Closed'), true); // newest first
    }
    // Unread count + mark one read + mark all.
    let count = await (await fetch(base + '/api/notifications/unread-count', { headers: { cookie: userCookie } })).json();
    assert.equal(count.unread, 2);
    const list = await (await fetch(base + '/api/notifications', { headers: { cookie: userCookie } })).json();
    res = await fetch(`${base}/api/notifications/${list.notifications[0].id}/read`,
      { method: 'POST', headers: { cookie: userCookie } });
    assert.equal((await res.json()).unread, 1);
    // Another user cannot mark it / sees own state only.
    res = await fetch(`${base}/api/notifications/${list.notifications[0].id}/read`,
      { method: 'POST', headers: { cookie: adminCookie } });
    assert.equal(res.status, 404);
    res = await fetch(base + '/api/notifications/read-all', { method: 'POST', headers: { cookie: userCookie } });
    assert.equal((await res.json()).unread, 0);
  });
});

test('inbox: test notification creates entry for requester', async () => {
  await withServer(async ({ base, store, signup }) => {
    const cookie = await signup('admin@example.com');
    const me = await (await fetch(base + '/api/me', { headers: { cookie } })).json();
    const userId = (me.user && me.user.id) || store.data.users[0].id;
    await store.addPushSubscription(userId, { endpoint: 'https://push.example/a', keys: { p256dh: 'x', auth: 'y' } });
    const res = await fetch(base + '/api/push/test', { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    const list = await (await fetch(base + '/api/notifications', { headers: { cookie } })).json();
    assert.ok(list.notifications.some(n => n.kind === 'test' && /SYSTEM TEST/.test(n.body)));
  });
});

test('frontend: bell opens Notifications screen with badge, SW v47', () => {
  const js = read('frontend/redesign.js');
  assert.match(js, /bellBadge/);
  assert.match(js, /openScreenLater\('notifications'\)/);
  assert.doesNotMatch(js, /bell\.onclick.*settings/);
  assert.match(js, /Mark all read/);
  assert.match(js, /\/api\/notifications/);
  assert.match(read('frontend/sw.js'), /signals-app-v51/);
  assert.match(read('backend/src/schema.js'), /CREATE TABLE IF NOT EXISTS notifications/);
});

test('frontend: notification opens own detail screen, preview clamped, SW v47', () => {
  const js = read('frontend/redesign.js');
  const css = read('frontend/redesign.css');
  assert.match(js, /notificationDetailSection/);
  assert.match(js, /SignalsScreens\.open\('notificationDetail'\)/);
  assert.match(js, /notifDetailBody/);
  assert.match(js, /notifDetailOpen/);
  assert.doesNotMatch(js, /data-notif-link[^]*location\.href = link; return/);
  assert.match(css, /notifPreviewBody\{-webkit-line-clamp:3\}/);
  assert.match(css, /notifDetailBody\{white-space:pre-wrap/);
  assert.match(read('frontend/sw.js'), /signals-app-v51/);
});

test('delete notifications: own only, badge count, delete-all, backfill no resurrection', async () => {
  await withServer(async ({ base, store, signup }) => {
    const a = await signup('a@example.com');
    const b = await signup('b@example.com');
    await store.addBroadcastLog({ title: 'Old', message: 'M', link: '/', devices: 1, sent: 1, failed: 0, pruned: 0 });
    let res = await fetch(base + '/api/notifications', { headers: { cookie: a } });
    let data = await res.json();
    assert.equal(data.notifications.length, 1);
    const id = data.notifications[0].id;
    // Other user cannot delete it (own copy is separate; unknown id for b after b lists)
    res = await fetch(base + '/api/notifications/' + id, { method: 'DELETE', headers: { cookie: b } });
    assert.equal(res.status, 404);
    // Unauth cannot delete
    res = await fetch(base + '/api/notifications/' + id, { method: 'DELETE' });
    assert.equal(res.status, 401);
    // Owner deletes immediately; unread drops to 0
    res = await fetch(base + '/api/notifications/' + id, { method: 'DELETE', headers: { cookie: a } });
    data = await res.json();
    assert.equal(res.status, 200); assert.equal(data.unread, 0);
    // Backfill must not resurrect the deleted broadcast
    res = await fetch(base + '/api/notifications', { headers: { cookie: a } });
    data = await res.json();
    assert.equal(data.notifications.length, 0); assert.equal(data.unread, 0);
    // Delete all
    const users = await store.listUsers();
    const me = users.find(u => u.email === 'a@example.com');
    await store.addNotification({ userId: me.id, kind: 'test', title: 'T1', body: 'x' });
    await store.addNotification({ userId: me.id, kind: 'test', title: 'T2', body: 'y' });
    res = await fetch(base + '/api/notifications', { method: 'DELETE', headers: { cookie: a } });
    data = await res.json();
    assert.equal(data.deleted, 2); assert.equal(data.unread, 0);
    res = await fetch(base + '/api/notifications', { headers: { cookie: a } });
    assert.equal((await res.json()).notifications.length, 0);
  });
});

test('delete UI: three-dot menus, delete all, detail delete, SW v50', () => {
  const js = read('frontend/redesign.js');
  assert.match(js, /data-notif-dots/);
  assert.match(js, /data-notif-delete/);
  assert.match(js, /Delete all notifications/);
  assert.match(js, /notifDetailDelete/);
  assert.match(js, /method: 'DELETE'/);
  assert.match(read('frontend/sw.js'), /signals-app-v51/);
  assert.match(read('backend/src/schema.js'), /deleted_at/);
});
