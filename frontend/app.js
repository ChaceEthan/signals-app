'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = n => n === null || n === undefined ? '-' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 });

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function badge(dir) {
  const cls = dir === 'BUY' ? 'buy' : dir === 'SELL' ? 'sell' : 'notrade';
  dir = dir.replace(/_/g, ' ');
  return `<span class="badge ${cls}">${esc(dir)}</span>`;
}

async function loadStats() {
  const s = await api('/api/stats');
  $('stats').innerHTML = [
    ['Win rate', s.winRate === null ? '—' : s.winRate + '%'],
    ['Resolved', s.resolved], ['Wins', s.wins], ['Losses', s.losses],
    ['Total R', s.totalR], ['Active', s.active],
  ].map(([k, v]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(k)} (losses included)</span></div>`).join('');
}

async function loadHistory() {
  const { signals } = await api('/api/history');
  $('history').innerHTML = signals.length ? signals.map(s => `<tr>
    <td>${esc(s.symbol)}</td><td>${badge(s.direction)}</td><td>${fmt(s.entry)}</td>
    <td>${fmt(s.takeProfit1)}</td><td>${fmt(s.trailingStop ?? s.stopLoss)}</td>
    <td class="${s.resultR > 0 ? 'win' : s.resultR < 0 ? 'loss' : ''}">${esc((s.outcome || s.status).replace(/_/g, ' '))}${s.newsRisk ? ' ⚠️ news risk' : ''}</td>
    <td>${s.resultR === undefined || s.resultR === null ? '-' : esc(s.resultR) + 'R'}</td>
    <td>${esc(new Date(s.createdAt).toLocaleString())}</td></tr>`).join('')
    : '<tr><td colspan="8" class="muted">No signals yet. The first scan will appear here — wins and losses.</td></tr>';
}

async function loadSignals() {
  const data = await api('/api/signals');
  $('signalsSection').classList.remove('hidden');
  $('loginSection').classList.add('hidden');
  $('signalsMeta').textContent = data.latest.length
    ? 'Latest 1h algorithm scan per pair (ADX trend filter on). NO TRADE means conditions are not strong enough — that is honest, not broken.'
    : 'No scan has run yet. Admin: POST /api/scan, or set SCAN_INTERVAL_MINUTES=15 on the host.';
  $('signals').innerHTML = data.latest.map(s => `<article class="signal">
    <h3>${esc(s.symbol)} ${badge(s.direction)}${s.validated === false ? ' <span class="badge notrade">PAPER / UNVALIDATED</span>' : ''}</h3>
    <div class="muted">Confluence score ${esc(s.score)}/7 · ${esc(s.confidence)}% (estimate, not a guarantee) · ADX ${esc(s.indicators?.adx ?? '-')}${s.validated === false ? ' · forex/metals not backtested yet (Phase 4 pending) — do not trade real money on this' : ''}</div>
    <div class="meter"><i style="width:${esc(s.confidence)}%"></i></div>
    <div class="kv">
      <span>Entry</span><b>${fmt(s.entry)}</b>
      <span>TP1 (milestone)</span><b>${fmt(s.takeProfit1)}${s.riskReward1 ? ' (' + esc(s.riskReward1) + 'R)' : ''}</b>
      <span>TP2 (milestone)</span><b>${fmt(s.takeProfit2)}${s.riskReward2 ? ' (' + esc(s.riskReward2) + 'R)' : ''}</b>
      <span>Initial Stop Loss</span><b>${fmt(s.stopLoss)}</b>
      <span>Trailing stop</span><b>${fmt(s.trailingStop)} (4xATR behind best price)</b>
      ${s.stopLossPips !== null && s.stopLossPips !== undefined ? `<span>Distances</span><b>SL ${esc(s.stopLossPips)} pips · TP1 ${esc(s.takeProfit1Pips)} pips · TP2 ${esc(s.takeProfit2Pips)} pips</b>` : ''}
      ${s.estimatedRoundTripCost ? `<span>Est. round-trip cost</span><b>${s.estimatedRoundTripCost.pips !== null && s.estimatedRoundTripCost.pips !== undefined ? esc(s.estimatedRoundTripCost.pips) + ' pips / ' : ''}${esc(s.estimatedRoundTripCost.pct)}%</b>` : ''}
      <span>RSI</span><b>${esc(s.indicators?.rsi ?? '-')}</b>
      <span>Support / Resistance</span><b>${fmt(s.indicators?.support)} / ${fmt(s.indicators?.resistance)}</b>
      <span>Time</span><b>${esc(new Date(s.createdAt).toLocaleString())}</b>
    </div>
    <ul class="reasons">${(s.reasons || []).map(r => `<li>${esc(r)}</li>`).join('')}</ul>
  </article>`).join('');
}

async function refreshAuth() {
  const { user } = await api('/api/me');
  if (user) {
    $('authArea').innerHTML = `<span class="muted">${esc(user.email)}</span> <button id="logoutBtn" class="secondary">Logout</button>`;
    $('logoutBtn').onclick = async () => { await api('/api/auth/logout', { method: 'POST', body: '{}' }); location.reload(); };
    await loadSignals().catch(e => { $('signalsMeta').textContent = e.message; });
  } else {
    $('authArea').innerHTML = '';
    $('loginSection').classList.remove('hidden');
    $('signalsSection').classList.add('hidden');
  }
}

async function auth(path) {
  $('authMsg').textContent = '';
  try {
    await api(path, { method: 'POST', body: JSON.stringify({ email: $('email').value, password: $('password').value }) });
    await refreshAuth();
  } catch (e) { $('authMsg').textContent = e.message; }
}
$('authForm').addEventListener('submit', e => { e.preventDefault(); auth('/api/auth/login'); });
$('signupBtn').addEventListener('click', () => auth('/api/auth/signup'));

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
async function loadCalendar() {
  const c = await api('/api/calendar?days=14');
  const ses = await api('/api/sessions');
  $('sessionsLine').innerHTML = 'Sessions now: <strong>' + esc(ses.active.join(' + ') || 'none (weekend/quiet hours)') + '</strong>'
    + (ses.overlaps.length ? ' · overlap: ' + esc(ses.overlaps.join(', ')) : '');
  const warn = c.calendarStale ? `<div class="warn">⚠️ ${esc(c.staleWarning)}</div>` : '';
  const rows = (c.events || []).filter(e => new Date(e.at) >= new Date(Date.now() - 3600e3)).slice(0, 12).map(e =>
    `<tr><td>${esc(e.currency)}</td><td>${esc(e.name)}${e.timeIsApproximate ? ' (time approx.)' : ''}</td>`
    + `<td>${esc(new Date(e.at).toLocaleString())}</td><td>${esc(e.impact)}</td>`
    + `<td>${e.inWindowNow ? '<strong>WAIT FOR NEWS window</strong>' : esc(new Date(e.windowStart).toLocaleString()) + ' → ' + esc(new Date(e.windowEnd).toLocaleTimeString())}</td></tr>`).join('');
  $('calendarBox').innerHTML = warn + (rows
    ? `<div class="tableWrap"><table><thead><tr><th>Ccy</th><th>Event</th><th>When (your time)</th><th>Impact</th><th>Protection window</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : 'No scheduled high/medium events in the next 14 days in the official seed.');
}
loadCalendar().catch(() => { $('calendarBox').textContent = 'Calendar unavailable.'; });
loadStats().catch(() => {});
loadHistory().catch(() => {});
refreshAuth().catch(() => {});

// Admin Phase 4 backtest: token lives only in this input + request header.
// Never localStorage, never logged. Polling keeps Render free awake.
let backtestPoll = null;
async function adminApi(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-admin-token': $('adminToken').value, ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.job) throw new Error(data.error || ('HTTP ' + res.status));
  return { status: res.status, data };
}
function showBacktestJob(job) {
  const p = job.progress || {};
  $('backtestMsg').textContent =
    `Job ${job.status} · phase ${p.phase || '-'} · instruments ${p.instrumentsDone ?? 0}/${p.instrumentsTotal ?? 8}`
    + (p.currentInstrument ? ` · now ${p.currentInstrument}` : '')
    + ` · credits used ${job.creditsUsed ?? 0} (est. ${p.creditsEstimated ?? 32})`
    + (job.error ? ` · ${job.error}` : '')
    + (job.storageWarning ? ` · ⚠️ ${job.storageWarning}` : '');
  if (job.reportMarkdown) {
    $('backtestReport').textContent = job.reportMarkdown;
    $('backtestReport').classList.remove('hidden');
  } else if (job.partial && job.partial.perInstrument) {
    const done = Object.entries(job.partial.perInstrument)
      .map(([sym, r]) => `${sym}: ${r.verdict}${r.test ? ` (test ${r.test.trades} trades, exp ${r.test.expectancyR}R)` : ''}`).join('\n');
    if (done) { $('backtestReport').textContent = 'Partial results so far:\n' + done; $('backtestReport').classList.remove('hidden'); }
  }
}
// Admin Telegram test: same token box; sends one labelled test message to
// the channel via the server outbox (rate-limited server-side, 1/5 min).
$('testTelegramBtn').addEventListener('click', async () => {
  $('telegramTestMsg').textContent = 'Sending test…';
  $('testTelegramBtn').disabled = true;
  try {
    const { data } = await adminApi('/api/admin/telegram-test', { method: 'POST', body: '{}' });
    $('telegramTestMsg').textContent = data.sent
      ? '✅ Test sent — check your Telegram channel.'
      : ('❌ Not sent: ' + (data.error || 'unknown error'));
  } catch (e) {
    $('telegramTestMsg').textContent = '❌ ' + e.message;
  } finally {
    $('testTelegramBtn').disabled = false;
  }
});
$('runBacktestBtn').addEventListener('click', async () => {
  $('backtestMsg').textContent = 'Starting…';
  $('runBacktestBtn').disabled = true;
  try {
    const { data } = await adminApi('/api/admin/backtest-phase4', {
      method: 'POST',
      body: JSON.stringify({ years: Number($('backtestYears').value) }),
    });
    const job = data.job;
    showBacktestJob(job);
    if (['completed', 'failed', 'interrupted'].includes(job.status)) { $('runBacktestBtn').disabled = false; return; }
    clearInterval(backtestPoll);
    backtestPoll = setInterval(async () => {
      try {
        const { data: d } = await adminApi('/api/admin/backtest-phase4/' + job.id);
        showBacktestJob(d.job);
        if (['completed', 'failed', 'interrupted'].includes(d.job.status)) {
          clearInterval(backtestPoll);
          $('runBacktestBtn').disabled = false;
        }
      } catch (e) { $('backtestMsg').textContent = e.message; }
    }, 5000);
  } catch (e) {
    $('backtestMsg').textContent = e.message;
    $('runBacktestBtn').disabled = false;
  }
});
