'use strict';
/**
 * Storage behind one module so it can be swapped for Postgres/Supabase later.
 *
 * WARNING (honest): this is a JSON file store. On Render's free plan the disk
 * is EPHEMERAL — users/signals are lost on redeploy or restart. That is fine
 * for testing the MVP at $0, but before charging users, move to Supabase
 * Postgres (free tier) via DATABASE_URL. Do not fake persistence.
 */
const fs = require('fs');
const path = require('path');

function createStore(file = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'store.json')) {
  let data = { users: [], sessions: [], signals: [], latest: {} };
  if (file !== ':memory:' && fs.existsSync(file)) {
    try { data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (e) { console.error('store: could not parse existing file, starting empty:', e.message); }
  }
  function save() {
    if (file === ':memory:') return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }
  return {
    get data() { return data; },
    save,
    findUserByEmail(email) { return data.users.find(u => u.email === email) || null; },
    addUser(user) { data.users.push(user); save(); return user; },
    addSession(s) { data.sessions.push(s); save(); },
    findSession(token) { return data.sessions.find(s => s.token === token && s.expiresAt > Date.now()) || null; },
    removeSession(token) { data.sessions = data.sessions.filter(s => s.token !== token); save(); },
    setLatest(symbol, result) { data.latest[symbol] = result; save(); },
    addSignal(sig) { data.signals.push(sig); save(); return sig; },
    updateSignal(id, patch) {
      const s = data.signals.find(x => x.id === id);
      if (s) { Object.assign(s, patch); save(); }
      return s || null;
    },
  };
}

module.exports = { createStore };
