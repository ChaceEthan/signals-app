'use strict';
const $ = id => document.getElementById(id);
let calendarEvents = [];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = n => n === null || n === undefined || !Number.isFinite(Number(n)) ? '-' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 5 });
// Price display follows the instrument registry precision (forex 5,
// JPY pairs 3, gold 2, silver 3); crypto quoted in USD shows 2 decimals
// at normal magnitudes. Raw floats like 1.067884139999 must never render.
function fmtPrice(symbol, n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '-';
  const sym = String(symbol || '').toUpperCase();
  const v = Number(n);
  let digits;
  if (sym.includes('JPY')) digits = 3;
  else if (sym.includes('XAU')) digits = 2;
  else if (sym.includes('XAG')) digits = 3;
  else if (sym.endsWith('USDT') || /^(BTC|ETH|SOL)/.test(sym)) digits = Math.abs(v) >= 1 ? 2 : 6;
  else if (sym.includes('/')) digits = 5;
  else digits = Math.abs(v) >= 100 ? 2 : Math.abs(v) >= 1 ? 4 : 6;
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

const fmtR = n => n === null || n === undefined || !Number.isFinite(Number(n)) ? '-' : Number(n).toFixed(3) + 'R';
const fmt1 = n => n === null || n === undefined || !Number.isFinite(Number(n)) ? '-' : Number(n).toFixed(1);
let currentUser = null;
let pendingIntent = null;
let lastDestination = { tab: 'markets' };
const GATED_TABS = ['signals', 'journal', 'calendar', 'more'];
let detailReturnTab = 'markets';
// Compact detail tiles: label above value, 2 per row. Long values (UUIDs)
// must never squeeze a label column into vertical letter-by-letter text.
const shortId = id => { const v=String(id||'-'); return v.length>14 ? v.slice(0,8)+'…'+v.slice(-4) : v; };
const idValue = id => id ? `<span title="${esc(id)}">${esc(shortId(id))}</span> <button type="button" class="copyId" data-copy="${esc(id)}" aria-label="Copy full signal ID">Copy</button>` : '-';
const tile = (label,value,wide) => `<div class="tile${wide?' tileWide':''}"><span class="tileLabel">${esc(label)}</span><b class="tileValue">${value}</b></div>`;
const kvTiles = pairs => `<div class="kvTiles">${pairs.filter(Boolean).map(([l,v,w])=>tile(l,v,w)).join('')}</div>`;
const fmtWhen = iso => iso ? esc(new Date(iso).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})) : 'unavailable';
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('.copyId');
  if (!b) return;
  e.stopPropagation(); e.preventDefault();
  const done = () => { b.textContent='Copied'; setTimeout(()=>{b.textContent='Copy';},1500); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(b.dataset.copy).then(done).catch(()=>{});
});
function currentTab() {
  const b = document.querySelector('.tabBtn.active');
  return b ? b.dataset.tab : 'markets';
}
// Unauthenticated tap on an auth-required control: go to login first,
// remember where the user wanted to be, and return there after login.
function requireAuth(intent) {
  if (currentUser) return true;
  pendingIntent = intent || lastDestination || { tab: currentTab() };
  lastDestination = pendingIntent;
  showAuthWall();
  const msg = authScreen === 'login' ? $('authMsg') : $('regMsg');
  if (msg) { msg.style.color = ''; msg.textContent = 'Register or log in first — after login we take you straight back to what you tapped.'; }
  return false;
}
function runPendingIntent() {
  if (!pendingIntent || !currentUser) return;
  const intent = pendingIntent;
  pendingIntent = null;
  lastDestination = intent;
  if (intent.symbol) { openSignalBySymbol(intent.symbol, intent.tab || 'markets'); return; }
  showTab(intent.tab || 'markets');
  // Redesign layer (tools/settings/drawer destinations) listens for this
  // and reopens the exact tool/section the user originally tapped.
  document.dispatchEvent(new CustomEvent('signals:pending-intent', { detail: intent }));
  if (intent.section && !intent.tool) {
    const el = $(intent.section);
    if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  }
}
// Bridge for redesign.js: one auth system everywhere, no bypass.
window.SignalsAuth = {
  isLoggedIn: () => Boolean(currentUser),
  isAdmin: () => Boolean(currentUser && currentUser.isAdmin),
  requireAuth,
  currentTab,
  rememberDestination: intent => { lastDestination = intent; },
};
// ---- Separate Register / Login screens ---------------------------
// New visitor (no saved flag) starts on Register; a returning user
// (account created/logged in on this device before) starts on Login.
let authScreen = 'register';
try { if (localStorage.getItem('fw_has_account') === '1') authScreen = 'login'; } catch {}
function markHasAccount() { try { localStorage.setItem('fw_has_account', '1'); } catch {} }
function showAuthScreen(which) {
  authScreen = which === 'login' ? 'login' : 'register';
  const reg = $('registerForm'), log = $('loginForm');
  if (reg) reg.classList.toggle('hidden', authScreen !== 'register');
  if (log) log.classList.toggle('hidden', authScreen !== 'login');
  return authScreen;
}
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-auth-switch]');
  if (!b) return;
  // Carry the typed email across so switching never loses it.
  const from = authScreen === 'login' ? $('email') : $('regEmail');
  showAuthScreen(b.dataset.authSwitch);
  const to = authScreen === 'login' ? $('email') : $('regEmail');
  if (from && to && from.value && !to.value) to.value = from.value;
  if (to) setTimeout(() => to.focus({ preventScroll: true }), 50);
});
// ---- Auth wall ----------------------------------------------------
// Logged out: only the landing (Register/Login + paper warning). No
// protected API is called and no signal/tool/news content is rendered
// until a session exists. Logout clears rendered data and caches.
// ---- Boot splash --------------------------------------------------
// Until the first /api/me answer, body.boot-checking shows only the
// splash: no Login/Register flash for a logged-in user refreshing, and
// no protected data before the session is confirmed. A network failure
// during boot shows a retry splash instead of the Login wall.
let bootResolved = false;
function endBoot() {
  bootResolved = true;
  document.body.classList.remove('boot-checking');
}
function showBootRetry() {
  const msg = $('bootMsg'), btn = $('bootRetry');
  if (msg) msg.textContent = 'Connection problem — the server may be waking up. Your login is not lost.';
  if (btn) btn.classList.remove('hidden');
}
const bootRetryBtn = $('bootRetry');
if (bootRetryBtn) bootRetryBtn.addEventListener('click', () => {
  bootRetryBtn.classList.add('hidden');
  const msg = $('bootMsg'); if (msg) msg.textContent = 'Loading…';
  refreshAuth().catch(() => showBootRetry());
});
function showAuthWall() {
  endBoot();
  document.body.classList.add('auth-locked');
  document.body.classList.remove('authed');
  const login = $('loginSection');
  if (login) login.classList.remove('hidden');
  showAuthScreen(authScreen);
  const email = $(authScreen === 'login' ? 'email' : 'regEmail');
  if (email) setTimeout(() => email.focus({ preventScroll: true }), 100);
  window.scrollTo({ top: 0 });
}
function clearRenderedData() {
  latestMarkets = []; historySignals = []; activeSignals = []; calendarEvents = [];
  for (const id of ['signals', 'signalsApproved', 'history', 'stats',
    'performanceGroups', 'groupStats', 'marketOverview', 'marketDetail',
    'journalList', 'journalStats', 'calendarBox', 'dailySummaryBox',
    'weeklyOutlookBox', 'educationBox', 'premiumBox', 'guardResult',
    'riskBox', 'scannerBox', 'researchBox', 'calcResult']) {
    const el = $(id); if (el) el.innerHTML = '';
  }
  const meta = $('signalsMeta'); if (meta) meta.textContent = '';
  try {
    localStorage.removeItem('signalsFavs');
    localStorage.removeItem('signalsPrefs');
    // NOTE: the remembered admin token is NOT cleared here. This runs on
    // any 401/session hiccup and on boot when /api/me says logged out;
    // wiping it there made the token "immediately disappear" for the
    // owner. It is cleared only on explicit Logout, Clear saved token,
    // or turning Remember off (clearAdminToken).
  } catch {}
  document.dispatchEvent(new CustomEvent('signals:logout'));
}
async function clearCaches() {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  } catch {}
}
let protectedLoaded = false;
function loadProtectedData() {
  if (!currentUser) return;
  loadCalendar().catch(() => { const b = $('calendarBox'); if (b) b.textContent = 'Calendar unavailable.'; });
  loadStats().catch(() => {});
  loadHistory().catch(() => {});
  loadInsights();
  document.dispatchEvent(new CustomEvent('signals:login'));
  protectedLoaded = true;
}
let latestMarkets = [];
let historySignals = [];
let activeSignals = [];
let marketCategory = 'all';
let marketQuery = '';
const categoryOfSymbol = sym => {
  const x = String(sym || '').toUpperCase();
  if (x.includes('XAU')) return 'gold';
  if (x.endsWith('USDT') || ['BTC','ETH','SOL'].some(c => x.startsWith(c))) return 'crypto';
  return 'forex';
};
const ageLabel = iso => {
  if (!iso) return 'freshness unknown';
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return mins < 1 ? 'just now' : mins < 60 ? mins + ' min ago' : Math.round(mins / 60) + ' h ago';
};

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, { credentials: 'same-origin', headers: { 'content-type': 'application/json' }, ...opts });
  } catch {
    throw new Error('Network error — the free server may be waking up (can take ~50 seconds). Wait, then tap again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth') && path !== '/api/me') {
      currentUser = null;
      clearRenderedData();
      requireAuth(pendingIntent || lastDestination || { tab: currentTab() });
    }
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.code = data.code || null;
    err.status = res.status;
    throw err;
  }
  return data;
}

function badge(dir) {
  const cls = String(dir).includes('BUY') ? 'buy' : String(dir).includes('SELL') ? 'sell' : 'notrade';
  dir = dir.replace(/_/g, ' ');
  return `<span class="badge ${cls}">${esc(dir)}</span>`;
}


// Lifecycle banner: one clear status everywhere. Backend lifecycle is
// source of truth; fallback derives from stored fields only.
function lifecycleOf(s){
  if(!s) return null;
  if(s.status==='active'&&s.marketPaused) return {code:'PAUSED',label:'⏸️ PAUSED — market closed',detail:'Active '+(s.direction||'')+' paused — resumes when the market reopens',at:s.createdAt,active:true,milestones:(s.lifecycle&&s.lifecycle.milestones)||[]};
  if(s.lifecycle&&s.lifecycle.label!=='CLOSED'&&s.lifecycle.label!=='CLOSED ✅') return s.lifecycle;
  if(s.status==='active'){
    const ref=Number(s.referencePrice ?? s.lastQuotePrice), stop=Number(s.trailingStop ?? s.stopLoss);
    if(Number.isFinite(ref)&&Number.isFinite(stop)&&(s.direction==='BUY'?ref<=stop:ref>=stop)) return {code:'SL_BREACHED',label:'SL BREACHED ❌',detail:'Latest known price crossed the stop — closing, do not enter',at:s.lastQuoteAt||s.createdAt,active:false};
    if(s.tp2HitAt) return {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached — still ACTIVE, trailing stop protects the rest',at:s.tp2HitAt,active:true};
    if(s.tp1HitAt) return {code:'TP1_DONE',label:'TP1 DONE ✅',detail:'TP1 reached — still ACTIVE toward TP2 / trailing stop',at:s.tp1HitAt,active:true};
    return {code:'ACTIVE',label:'ACTIVE '+(s.direction||''),detail:'Still open — TP1/TP2/SL not reached yet',at:s.createdAt,active:true};
  }
  const o=String(s.outcome||s.status||'').toLowerCase();
  const at=s.resolvedAt||s.closedAt||null;
  if(o.includes('timeout')||o.includes('expir')) return {code:'EXPIRED',label:'EXPIRED ⏱',detail:'Time stop — closed at market',at,active:false,finalR:s.resultR};
  if(o.includes('stop')||o.includes('sl')){
    if(!(s.resultR>0)) return {code:'SL_HIT',label:'SL HIT ❌',detail:'Stop loss hit',at,active:false,finalR:s.resultR};
    return s.tp2HitAt ? {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached — trailing stop closed in profit',at,active:false,finalR:s.resultR}
      : {code:'CLOSED_PROFIT',label:'CLOSED IN PROFIT ✅',detail:'Trailing stop closed in profit',at,active:false,finalR:s.resultR};
  }
  if(s.tp2HitAt&&!(s.resultR<0)) return {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached',at,active:false,finalR:s.resultR};
  return {code:'RESOLVED',label:s.resultR>0?'CLOSED IN PROFIT ✅':s.resultR<0?'CLOSED IN LOSS ❌':'RESOLVED',detail:'Signal finished',at,active:false,finalR:s.resultR};
}
function lifecycleBanner(s){
  const lc=lifecycleOf(s); if(!lc) return '';
  const cls=lc.code==='SL_HIT'||lc.code==='SL_BREACHED'?'lcSl':lc.code==='EXPIRED'?'lcExpired':lc.code.startsWith('TP')||lc.code==='CLOSED_PROFIT'?'lcTp':'lcActive';
  const when=lc.at?` · ${fmtWhen(lc.at)}`:'';
  const fin=!lc.active&&lc.finalR!==null&&lc.finalR!==undefined?` · Final ${fmtR(lc.finalR)}`:'';
  const miles=(lc.milestones||[]).map(m=>`${esc(m.label)} ${fmtWhen(m.at)}`).join(' · ');
  return `<span class="lifecycleBanner ${cls}"><strong>${esc(lc.label)}</strong> — ${esc(lc.detail)}${when}${fin}${miles&&lc.code!=='TP1_DONE'&&lc.code!=='TP2_DONE'?`<br><small>${miles}</small>`:''}</span>`;
}

async function loadStats() {
  const s = await api('/api/stats');
  $('stats').innerHTML = [
    ['Win rate', s.winRateLabel || (s.winRate === null ? 'N/A (0 resolved)' : s.winRate + '%')],
    ['Resolved', s.resolved], ['Wins', s.wins], ['Losses', s.losses],
    ['Total R', s.totalR], ['Active', s.active],
  ].map(([k, v]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(k)} (losses included)</span></div>`).join('');
  const pt = s.paperTrading;
  if (pt) {
    $('paperClock').textContent = `Paper trading since ${pt.startDate} · day ${pt.daysElapsed} of ${pt.targetDays} · crypto resolved ${pt.cryptoTelegramResolved} (active ${pt.cryptoTelegramActive}) · review ${pt.reviewWindow.from} → ${pt.reviewWindow.to}. Telegram: ${pt.telegramInstruments.join(', ')} only.`;
    const g = s.groups;
    if (g) {
      $('groupStats').textContent = 'Forward paper trading since ' + pt.startDate + ' · strategy v2 frozen · research/backtest results are separate (Research lab). Losses included; win rate is N/A until a sample resolves.';
      const perf = [['Forex majors (research only)', g.majorsResearch], ['Gold (app-only)', g.goldApp], ['Crypto (Telegram)', g.cryptoTelegram]];
      $('performanceGroups').innerHTML = perf.map(([label, x]) => `<div class="perfCard"><h3>${esc(label)}</h3>
        ${kvTiles([['Resolved (sample)',esc(x.resolved)],['Wins / Losses',esc(x.wins)+' / '+esc(x.losses)],['Win rate',esc(x.winRateLabel || 'N/A (0 resolved)')],['Net R',esc(x.totalR)+'R'],['Expectancy',x.avgR===null||x.avgR===undefined?'N/A':esc(x.avgR)+'R'],['Active',esc(x.active)]])}</div>`).join('');
    }
  }
}

async function loadHistory() {
  const { signals } = await api('/api/history');
  historySignals = signals;
  renderApprovedSignals();
  $('history').innerHTML = signals.length ? signals.map(s => `<tr class="historyRow" data-open-symbol="${esc(s.symbol)}" title="Tap for detail">
    <td>${esc(s.symbol)}</td><td>${badge(s.direction)}</td><td>${fmtPrice(s.symbol, s.entry)}</td>
    <td>${fmtPrice(s.symbol, s.takeProfit1)}</td><td>${fmtPrice(s.symbol, s.trailingStop ?? s.stopLoss)}</td>
    <td class="${s.resultR > 0 ? 'win' : s.resultR < 0 ? 'loss' : ''}">${lifecycleBanner(s)}${s.newsRisk ? ' ⚠️ news risk' : ''}</td>
    <td>${s.resultR === undefined || s.resultR === null ? '-' : fmtR(s.resultR)}</td>
    <td>${esc(new Date(s.createdAt).toLocaleString())}</td></tr>`).join('')
    : '<tr><td colspan="8" class="muted">No signals yet. The first scan will appear here — wins and losses.</td></tr>';
}

function decisionLabel(s) {
  // Latest-scan decision only (about opening a NEW signal). An active
  // signal is a separate fact and must not be overwritten by this.
  return ((s.scanDecision && s.scanDecision.status) || s.scanStatus
    || s.status || s.direction || 'NO_TRADE').replace(/_/g, ' ');
}
const normSym = v => String(v || '').toUpperCase().replace(/\s+/g, '')
  .replace('BTC/USD', 'BTCUSDT').replace('ETH/USD', 'ETHUSDT')
  .replace('SOL/USD', 'SOLUSDT').replace('XAUUSD', 'XAU/USD');
function activeOf(s) {
  if (s.activeSignal) return s.activeSignal;
  const keys = [normSym(s.symbol), normSym(s.instrument)];
  return activeSignals.find(a => keys.includes(normSym(a.symbol))
    || keys.includes(normSym(a.instrument))) || null;
}
function publishingLabel(s) {
  const pub = s.publishingEligibility
    || (activeOf(s) && activeOf(s).publishingEligibility);
  if (!pub) return '';
  return pub.publishingRestricted
    ? '' : pub.telegramAllowed ? 'Telegram eligible' : '';
}
function renderOverview() {
  const bias = { bullish: 0, bearish: 0, neutral: 0 };
  latestMarkets.forEach(s => { bias[s.marketBias || 'neutral'] = (bias[s.marketBias || 'neutral'] || 0) + 1; });
  const activeCount = Math.max(
    latestMarkets.filter(s => activeOf(s)).length, activeSignals.length);
  const last = latestMarkets.map(s => s.createdAt).filter(Boolean).sort().pop();
  const unavailable = latestMarkets.filter(s => decisionLabel(s) === 'DATA UNAVAILABLE').length;
  $('dataStatus').textContent = unavailable ? unavailable + ' instrument(s) data unavailable' : 'Data OK from latest scan';
  $('marketOverview').innerHTML = [
    ['Last scan', last ? new Date(last).toLocaleString() : 'none yet'],
    ['Monitored', latestMarkets.length + ' instruments'],
    ['Bias bullish / bearish / neutral', bias.bullish + ' / ' + bias.bearish + ' / ' + bias.neutral],
    ['Active paper signals', activeCount],
  ].map(([k, v]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(k)}</span></div>`).join('');
}
function renderMarkets() {
  renderOverview();
  const rows = latestMarkets.filter(s =>
    (marketCategory === 'all' || categoryOfSymbol(s.symbol) === marketCategory)
    && (!marketQuery || String(s.symbol).toLowerCase().includes(marketQuery)));
  $('signals').innerHTML = rows.length ? rows.map(s => {
    const approved = s.approvedSignal === true;
    const active = activeOf(s);
    const headline = active ? (active.marketPaused ? '⏸️ PAUSED — market closed' : `ACTIVE ${active.direction}`)
      : approved ? s.direction : decisionLabel(s);
    const price = approved ? s.entry : s.referencePrice;
    const pub = publishingLabel(s);
    return `<button type="button" class="marketCard${active ? ' hasActive' : ''}" data-open-symbol="${esc(s.symbol)}" aria-label="Open ${esc(s.symbol)} detail">
      <span class="mcTop"><strong>${esc(s.symbol)}</strong>${badge(headline)}</span>${active?lifecycleBanner(active):''}
      ${active ? `<span class="mcPrice">Active entry <b>${fmtPrice(s.symbol, active.entry)}</b> · Initial SL <b>${fmtPrice(s.symbol, active.initialStopLoss ?? active.stopLoss)}</b> · Trailing <b>${fmtPrice(s.symbol, active.trailingStop)}</b></span>
      <span class="mcMeta">TP1 / TP2 ${fmtPrice(s.symbol, active.takeProfit1)} / ${fmtPrice(s.symbol, active.takeProfit2)} · Reference Price ${fmtPrice(s.symbol, active.referencePrice ?? s.referencePrice)}${active.unrealizedR === null || active.unrealizedR === undefined ? '' : ` · Unrealized ${fmtR(active.unrealizedR)} (gross, latest scan)`} · paper</span>`
      : `<span class="mcPrice">${approved ? 'Entry' : 'Reference Price'} <b>${fmtPrice(s.symbol, price)}</b></span>`}
      <span class="mcMeta">Latest scan: ${esc(decisionLabel(s))} · Bias ${esc(s.marketBias || 'neutral')} · ADX ${fmt1(s.indicators?.adx)} · ${esc(s.confluence ? s.confluence.label : 'Confluence unavailable')}</span>
      <span class="mcMeta">${esc(s.watchlistLabel || s.presentationLabel || (approved ? 'Approved experimental paper signal' : 'Market observation — not an approved signal'))} · scan ${esc(ageLabel(s.createdAt))}${s.stale ? ' · stale data' : ''}</span>
      ${pub ? `<span class="mcMeta">${esc(pub)}</span>` : ''}
    </button>`;
  }).join('') : '<div class="emptyState">No instruments match this filter. <button type="button" class="secondary" id="clearMarketFilter">Clear filter</button></div>';
  const clear = $('clearMarketFilter');
  if (clear) clear.onclick = () => { marketCategory = 'all'; marketQuery = ''; $('marketSearch').value = '';
    document.querySelectorAll('[data-category]').forEach(b => b.classList.toggle('active', b.dataset.category === 'all')); renderMarkets(); };
}

// Admin broadcast: preview + subscriber count; Send sends immediately (no OK dialog).
// Wired once at top level on load (regression: this block was nested
// inside the clear-filter onclick, so the buttons did nothing at all).
function broadcastPreviewUpdate() {
  const box = $('broadcastPreview'); if (!box) return;
  const title = $('broadcastTitle').value.trim();
  const message = $('broadcastMessage').value.trim();
  box.textContent = (title || message)
    ? `Preview — ForexWise Signals — ${title || '(title)'}: ${message || '(message)'}`
    : '';
}
['broadcastTitle', 'broadcastMessage', 'broadcastLink'].forEach(id => {
  const el = $(id); if (el) el.addEventListener('input', broadcastPreviewUpdate);
});
function broadcastShow(text, kind) {
  const msg = $('broadcastMsg'); if (!msg) return;
  msg.textContent = text;
  msg.className = 'broadcastResult' + (kind ? ' ' + kind : '');
  msg.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function broadcastPlainError(e) {
  const m = String((e && e.message) || e || 'Something went wrong.');
  if (/invalid admin token/i.test(m)) return '❌ Wrong admin token. Check the token at the top of the Admin screen and try again.';
  if (/not available/i.test(m)) return '❌ This account is not the admin account. Log in with the owner email.';
  if (/limit reached/i.test(m)) return '❌ ' + m; // server message carries the exact retry time in CAT
  if (/push.*not configured/i.test(m)) return '❌ Push notifications are not configured on the server yet (push keys in server settings).';
  if (/admin is not configured/i.test(m)) return '❌ Admin token is not set on the server (in server settings).';
  if (/looks like a trading signal/i.test(m)) return '❌ ' + m;
  return '❌ ' + m;
}
function broadcastNeedToken() {
  if ($('adminToken').value.trim()) return false;
  broadcastShow('❌ Enter your admin token first — it is at the very top of this Admin screen (scroll up).', 'error');
  const t = $('adminToken');
  t.scrollIntoView({ block: 'center', behavior: 'smooth' });
  setTimeout(() => t.focus(), 400);
  return true;
}
function broadcastBusy(busy, label) {
  [['broadcastCountBtn', 'Check subscribers'], ['broadcastSendBtn', 'Send broadcast']].forEach(([id, text]) => {
    const b = $(id); if (!b) return;
    b.disabled = busy;
    b.textContent = busy && label && id === label[0] ? label[1] : text;
  });
}
const broadcastCountBtn = $('broadcastCountBtn');
if (broadcastCountBtn) broadcastCountBtn.onclick = async () => {
  if (broadcastNeedToken()) return;
  broadcastBusy(true, ['broadcastCountBtn', 'Checking…']);
  broadcastShow('Checking subscribers…');
  try {
    const { data } = await adminApi('/api/admin/broadcast');
    if (!data.pushConfigured) broadcastShow('❌ Push notifications are not configured on the server yet (push keys in server settings).', 'error');
    else if (!data.devices) broadcastShow('⚠️ 0 subscribers — nobody has turned Push ON yet. Open Settings → Push ON on a phone first, then check again.', 'error');
    else broadcastShow(`✅ ${data.subscribers} subscriber(s), ${data.devices} device(s) will receive it.`, 'ok');
    const hist = $('broadcastHistory');
    const catTime = at => {
      const d = new Date(at);
      return Number.isNaN(d.getTime()) ? String(at || '') : new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Kigali', day: '2-digit', month: 'short',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(d) + ' CAT';
    };
    if (hist) hist.textContent = (data.history || []).length
      ? 'Recent: ' + data.history.map(h => `${catTime(h.at)} “${h.title}” sent ${h.sent}/${h.devices}${h.telegramRequested ? ' · Telegram ' + (h.telegramStatus || '?') : ''}`).join(' · ')
      : 'No broadcasts sent yet.';
  } catch (e) { broadcastShow(broadcastPlainError(e), 'error'); }
  finally { broadcastBusy(false); }
};
const broadcastSendBtn = $('broadcastSendBtn');
if (broadcastSendBtn) broadcastSendBtn.onclick = async () => {
  if (broadcastNeedToken()) return;
  const title = $('broadcastTitle').value.trim();
  const message = $('broadcastMessage').value.trim();
  const link = $('broadcastLink').value.trim();
  if (!title || !message) { broadcastShow('❌ Title and message are required.', 'error'); return; }
  // No OK/confirm dialog: tapping Send broadcast sends immediately.
  broadcastBusy(true, ['broadcastSendBtn', 'Sending…']);
  broadcastShow('Sending broadcast…');
  const send = ack => adminApi('/api/admin/broadcast', {
    method: 'POST',
    body: JSON.stringify({ title, message, link, confirm: true, acknowledgeSignalLike: ack, telegram: !$('broadcastTelegram') || $('broadcastTelegram').checked }),
  });
  try {
    let data;
    try { ({ data } = await send(false)); }
    catch (e) {
      if (!/looks like a trading signal/i.test(e.message)) throw e;
      // No dialog here either: signal-like wording is refused with a
      // plain message so the owner rewords it as an announcement.
      broadcastShow('❌ Not sent — this looks like a trading signal. Broadcasts are announcements only; reword it and tap Send again.', 'error');
      return;
    }
    const tg = data.telegram && data.telegram.requested
      ? (data.telegram.status === 'sent' ? ' Telegram: sent ✅.' : ` Telegram: ${data.telegram.status} ⚠️.`) : ' Telegram: not requested.';
    if (!data.devices) broadcastShow(`⚠️ In-app inbox: ${data.inboxCreated || 0} user(s). Push: 0 devices (nobody has Push ON).${tg}`, 'ok');
    else {
      // Honest wording: 2xx from the push service means accepted for
      // delivery, not proof the phone displayed it.
      broadcastShow(`✅ Accepted by the push service for ${data.sent} of ${data.devices} device(s) (${data.failed} failed, ${data.pruned} dead removed). In-app inbox: ${data.inboxCreated || 0}.${tg}`, data.failed && !data.sent ? 'error' : 'ok');
      // Admin copy: show the announcement on THIS phone right away as
      // feedback, with the broadcast's own tag so the real push (which
      // also goes to the admin) dedupes in the service worker instead
      // of alerting twice.
      try {
        if ('serviceWorker' in navigator && 'Notification' in window && Notification.permission === 'granted') {
          const reg = await navigator.serviceWorker.ready;
          await reg.showNotification(`📣 Your broadcast — ${title}`, {
            body: message, icon: '/icon-192.png', badge: '/badge-96.png',
            tag: data.tag || ('forexwise-announcement-' + Date.now()), renotify: true, silent: false, vibrate: [200, 100, 200],
            data: { url: link || '/', kind: 'broadcast-admin-copy', id: data.broadcastId || '' },
          });
        }
      } catch { /* admin copy is feedback only; result box already shows */ }
    }
  } catch (e) { broadcastShow(broadcastPlainError(e), 'error'); }
  finally { broadcastBusy(false); }
};
function filterChecks(s) {
  const codes = (s.scanDecision && s.scanDecision.rejectionCodes)
    || (s.diagnostics && s.diagnostics.rejectionCodes) || [];
  if (Array.isArray(s.checks) && s.checks.length) {
    return s.checks.map(c => `<li class="${c.passed === true ? 'pass' : c.passed === false ? 'fail' : ''}">${
      c.passed === true ? 'Passed' : c.passed === false ? 'Failed' : 'Unknown'} — ${esc(c.label)}${c.detail ? ` (${esc(c.detail)})` : ''}</li>`).join('')
      + (codes.length ? `<li>Rejection codes: ${esc(codes.join(', '))}</li>` : '');
  }
  const adx = s.indicators?.adx;
  const checks = [
    ['Confluence at least 5/7', Math.abs(s.score ?? 0) >= 5],
    ['ADX at least 30', typeof adx === 'number' && adx >= 30],
    ['H4 trend confirmation', !codes.includes('HTF_TREND_CONFLICT')],
    ['No news blackout', !codes.includes('NEWS_BLACKOUT')],
    ['Fresh completed candles', !codes.includes('STALE_DATA') && !codes.includes('MISSING_CANDLES') && decisionLabel(s) !== 'DATA UNAVAILABLE'],
    ['Market open', decisionLabel(s) !== 'MARKET CLOSED' && !codes.includes('MARKET_CLOSED')],
    ['No active/cooldown block for a NEW signal', !activeOf(s) && !codes.includes('ACTIVE_SIGNAL_EXISTS') && !codes.includes('RISK_LIMIT_EXCEEDED')],
  ];
  return checks.map(([label, ok]) => `<li class="${ok ? 'pass' : 'fail'}">${ok ? 'Passed' : 'Failed'} — ${esc(label)}</li>`).join('')
    + (codes.length ? `<li>Rejection codes: ${esc(codes.join(', '))}</li>` : '');
}
function detailStatus(sig) {
  const lc = lifecycleOf(sig);
  return lc ? lc.label : (sig.status === 'active' ? 'ACTIVE ' + sig.direction : sig.direction);
}
function detailSubNav(symbol) {
  return `<div class="row detailNav">
    <button type="button" class="secondary" data-detail-view="analysis">${window.FWIcon('chart')} Analysis</button>
    <button type="button" class="secondary" data-detail-view="history">${window.FWIcon('folder')} History</button></div>
    <p class="muted">Market analysis for education. Trading involves risk; past performance does not guarantee future results.</p>`;
}
function wireDetailViews() {
  const root = $('marketDetail');
  root.querySelectorAll('[data-detail-view]').forEach(b => {
    b.onclick = () => {
      root.querySelector('#detailMain').classList.add('hidden');
      root.querySelector('#detailAnalysis').classList.toggle('hidden', b.dataset.detailView !== 'analysis');
      root.querySelector('#detailHistory').classList.toggle('hidden', b.dataset.detailView !== 'history');
      window.scrollTo({ top: 0 });
    };
  });
  root.querySelectorAll('[data-detail-back]').forEach(b => {
    b.onclick = () => {
      root.querySelector('#detailAnalysis').classList.add('hidden');
      root.querySelector('#detailHistory').classList.add('hidden');
      root.querySelector('#detailMain').classList.remove('hidden');
      window.scrollTo({ top: 0 });
    };
  });
}
function openMarketDetail(symbol) {
  const s = latestMarkets.find(x => x.symbol === symbol);
  if (!s) return;
  const approved = s.approvedSignal === true;
  const active = activeOf(s);
  const ccys = String(symbol).replace('USDT', '/USD').split('/');
  const news = calendarEvents.filter(e => ccys.includes(e.currency)).slice(0, 3);
  const hist = historySignals.filter(x => x.symbol === symbol).slice(0, 5);
  const cat = categoryOfSymbol(symbol);
  const pub = s.publishingEligibility
    || (active && active.publishingEligibility) || null;
  const sig = active || (approved ? s : null);
  $('marketDetail').innerHTML = `
    <div id="detailMain">
    <button type="button" class="secondary backBtn" id="closeDetail">${window.FWIcon('back')}<span>Back</span></button>
    <div class="sectionHead"><h2 tabindex="-1" id="detailTitle">${esc(symbol)}</h2></div>
    <p>${sig ? badge(sig.direction) + ' ' + badge(detailStatus(sig)) : badge(decisionLabel(s))}</p>
    ${active && active.staleWarning ? `<p class="warn">${esc(active.staleWarning)}</p>` : ''}
    ${sig ? kvTiles([
      ['Entry', fmtPrice(symbol, sig.entry)],
      ['Stop Loss', fmtPrice(symbol, sig.initialStopLoss ?? sig.stopLoss)],
      ['Trailing stop', fmtPrice(symbol, sig.trailingStop ?? sig.stopLoss)],
      ['Live price', fmtPrice(symbol, (active && active.referencePrice) ?? s.referencePrice)],
      ['R', active ? (active.unrealizedR === null || active.unrealizedR === undefined ? '—' : fmtR(active.unrealizedR))
        : (sig.resultR === null || sig.resultR === undefined ? 'Waiting' : fmtR(sig.resultR))],
      ['Opened', fmtWhen(sig.createdAt)],
    ]) : kvTiles([
      ['Reference Price', fmtPrice(symbol, s.referencePrice)],
      ['Scan', fmtWhen(s.createdAt)],
    ])}
    <div id="detailChecklistSlot"></div>
    ${detailSubNav(symbol)}
    </div>
    <div id="detailAnalysis" class="hidden">
    <button type="button" class="secondary backBtn" data-detail-back>${window.FWIcon('back')}<span>Back</span></button>
    <h2>${esc(symbol)} Analysis</h2>
    ${active ? `<p class="warn">${active.marketPaused ? '⏸️ PAUSED — market closed. Active '+esc(active.direction)+' resumes when the market reopens.' : '✅ Active '+esc(active.direction)+' stays open — this signal is still running.'}</p>
    <h3>Latest scan: no NEW signal</h3>
    <p class="muted">The latest scan only decides whether to open another signal. It does not close or cancel the active ${esc(active.direction)} above.</p>`
    : `<h3>Latest scan</h3>
    <p>${badge(decisionLabel(s))}</p>`}
    <p class="muted">${esc(s.presentationLabel || '')} · Bias ${esc(s.marketBias || 'neutral')} · ${esc(s.confluence ? s.confluence.label : '')} (count, not a win probability) · scan ${esc(ageLabel(s.createdAt))}</p>
    ${kvTiles([
      ['Reference Price', fmtPrice(symbol, s.referencePrice)],
      ['ADX', fmt1(s.indicators?.adx)], ['RSI', fmt1(s.indicators?.rsi)],
      ['Support / Resistance', fmtPrice(symbol, s.indicators?.support) + ' / ' + fmtPrice(symbol, s.indicators?.resistance), true],
      ...(active ? [['Signal ID', idValue(active.id)], ['Last monitored', fmtWhen(active.lastMonitoredAt)],
        ['Strategy', esc(active.strategyLabel || 'Strategy v2 (frozen)')]] : []),
      ['Research', cat === 'crypto' ? 'Crypto paper; Telegram if approved' : cat === 'gold' ? 'Gold app-only; never Telegram' : 'Forex research only; never Telegram', true],
    ])}
    <h3>Requirements</h3><ul class="checks">${filterChecks(s)}</ul>
    <h3>Why</h3><ul class="reasons">${(s.reasons || ['No explanation recorded for this scan.']).map(r => `<li>${esc(r)}</li>`).join('')}</ul>
    <h3>News</h3>${news.length ? news.map(e => `<p class="muted">${esc(e.currency)} ${esc(e.name)} — ${esc(new Date(e.at).toLocaleString())} (${esc(e.impact)}). Schedule only.</p>`).join('') : '<p class="muted">No upcoming events in the loaded calendar.</p>'}
    <p class="muted">No chart: no authorized candle-history endpoint yet.</p>
    </div>
    <div id="detailHistory" class="hidden">
    <button type="button" class="secondary backBtn" data-detail-back>${window.FWIcon('back')}<span>Back</span></button>
    <h2>${esc(symbol)} History</h2>
    ${hist.length ? hist.map(x => `<div class="muted">${esc(x.direction)} ${lifecycleBanner(x)} · ${fmtWhen(x.createdAt)}</div>`).join('') : '<p class="muted">No signals recorded yet.</p>'}
    </div>`;
  wireDetailViews();
  showDetailView();
}
function showDetailView() {
  // Detail replaces the list on screen: all details structured in one
  // place, Back returns to the list — no hunting through scroll.
  $('panel-markets').classList.add('detail-open');
  $('marketDetail').classList.remove('hidden');
  window.scrollTo({ top: 0 });
  const t = $('detailTitle');
  if (t) t.focus({ preventScroll: true });
  const back = $('closeDetail');
  if (back) back.onclick = closeMarketDetail;
}
function closeMarketDetail() {
  $('panel-markets').classList.remove('detail-open');
  $('marketDetail').classList.add('hidden');
  showTab(detailReturnTab || 'markets');
  if ((detailReturnTab || 'markets') === 'markets') {
    const card = document.querySelector('.marketCard');
    if (card) card.scrollIntoView({ block: 'start' });
  }
}
function openSignalBySymbol(symbol, returnTab) {
  if (!requireAuth({ symbol, tab: returnTab || currentTab() })) return;
  detailReturnTab = returnTab || currentTab();
  showTab('markets');
  if (latestMarkets.some(x => x.symbol === symbol)) { openMarketDetail(symbol); return; }
  // No live scan row (e.g. completed history signal): structured detail
  // from the signal record itself, never invented levels.
  const sig = activeSignals.find(x => x.symbol === symbol)
    || historySignals.find(x => x.symbol === symbol);
  const hist = historySignals.filter(x => x.symbol === symbol).slice(0, 5);
  $('marketDetail').innerHTML = `
    <div id="detailMain">
    <button type="button" class="secondary backBtn" id="closeDetail">${window.FWIcon('back')}<span>Back</span></button>
    <div class="sectionHead"><h2 tabindex="-1" id="detailTitle">${esc(symbol)}</h2></div>
    ${sig ? `<p>${badge(sig.direction)} ${badge(detailStatus(sig))}</p>
    ${kvTiles([
      ['Entry', fmtPrice(symbol, sig.entry)],
      ['Stop Loss', fmtPrice(symbol, sig.initialStopLoss ?? sig.stopLoss)],
      ['Trailing stop', fmtPrice(symbol, sig.trailingStop ?? sig.stopLoss)],
      ['Live price', fmtPrice(symbol, sig.referencePrice)],
      ['R', sig.resultR === null || sig.resultR === undefined
        ? (sig.unrealizedR === null || sig.unrealizedR === undefined ? 'Waiting' : fmtR(sig.unrealizedR))
        : fmtR(sig.resultR)],
      ['Opened', fmtWhen(sig.createdAt)],
    ])}
    <div id="detailChecklistSlot"></div>
    ${detailSubNav(symbol)}` : '<p class="muted">No detail recorded yet.</p>'}
    </div>
    <div id="detailAnalysis" class="hidden">
    <button type="button" class="secondary backBtn" data-detail-back>${window.FWIcon('back')}<span>Back</span></button>
    <h2>${esc(symbol)} Analysis</h2>
    ${sig ? kvTiles([
      ['Signal ID', idValue(sig.id)],
      ['Status', esc(detailStatus(sig))],
      ['Last monitored', fmtWhen(sig.lastMonitoredAt)],
      ['Strategy', esc(sig.strategyLabel || 'Strategy v2 (frozen)')],
    ]) : '<p class="muted">No analysis recorded.</p>'}
    </div>
    <div id="detailHistory" class="hidden">
    <button type="button" class="secondary backBtn" data-detail-back>${window.FWIcon('back')}<span>Back</span></button>
    <h2>${esc(symbol)} History</h2>
    ${hist.length ? hist.map(x => `<div class="muted">${esc(x.direction)} ${lifecycleBanner(x)} · ${fmtWhen(x.createdAt)}</div>`).join('') : '<p class="muted">No signals recorded yet.</p>'}
    </div>`;
  wireDetailViews();
  showDetailView();
}
function renderApprovedSignals() {
  const box = $('signalsApproved');
  if (!box) return;
  const groups = { Active: [], 'Pending entry': [], Completed: [], Expired: [], Invalidated: [] };
  const merged = historySignals.map(s => {
    const detailed = activeSignals.find(a => a.id && a.id === s.id);
    return detailed ? { ...s, ...detailed } : s;
  });
  activeSignals.forEach(a => {
    if (!merged.some(s => s.id && s.id === a.id)) merged.push(a);
  });
  merged.forEach(s => {
    const st = String(s.outcome || s.status || '').toLowerCase();
    if (s.status === 'active') groups.Active.push(s);
    else if (st.includes('expir')) groups.Expired.push(s);
    else if (st.includes('invalid')) groups.Invalidated.push(s);
    else groups.Completed.push(s);
  });
  const card = s => `<article class="signal signalCard" role="button" tabindex="0" data-open-symbol="${esc(s.symbol)}" aria-label="Open ${esc(s.symbol)} detail">${lifecycleBanner(s)}<h3>${esc(s.symbol)} ${badge(s.status === 'active' ? (s.marketPaused ? '⏸️ PAUSED — market closed' : `ACTIVE ${s.direction}`) : s.direction)} </h3>
    ${kvTiles([
      ['Signal ID', idValue(s.id)], ['Entry', fmtPrice(s.symbol,s.entry)],
      ['Initial SL', fmtPrice(s.symbol,s.initialStopLoss ?? s.stopLoss)],
      ['Trailing stop', fmtPrice(s.symbol,s.trailingStop ?? s.stopLoss)],
      ['TP1 / TP2', fmtPrice(s.symbol,s.takeProfit1)+' / '+fmtPrice(s.symbol,s.takeProfit2)],
      ...(s.status==='active' ? [
        ['Reference Price', fmtPrice(s.symbol,s.referencePrice)],
        ['Unrealized R', s.unrealizedR===null||s.unrealizedR===undefined ? '—' : fmtR(s.unrealizedR)],
        ['Last monitored', fmtWhen(s.lastMonitoredAt)],
        ['Strategy', esc(s.strategyLabel || 'Strategy v2 (frozen)')],
      ] : []),
      ['Result', s.resultR===null||s.resultR===undefined ? esc((s.outcome||s.status).replace(/_/g,' ')) : fmtR(s.resultR)],
      ['Created', fmtWhen(s.createdAt)],
    ])}
    </article>`;
  const any = Object.values(groups).some(g => g.length);
  box.innerHTML = (any ? '' : '<div class="emptyState"><strong>No qualifying trading setups at the moment. Market monitoring continues.</strong><br><button type="button" class="secondary" data-goto="markets">Open Market Scanner</button></div>')
    + Object.entries(groups).map(([label, rows]) => `<h3>${esc(label)} (${rows.length})</h3>`
      + (rows.length ? `<div class="grid">${rows.map(card).join('')}</div>` : '<p class="muted">None.</p>')).join('');
}
async function loadSignals() {
  const data = await api('/api/signals');
  latestMarkets = data.latest || [];
  activeSignals = data.active || [];
  $('signalsSection').classList.remove('hidden');
  $('loginSection').classList.add('hidden');
  $('signalsMeta').textContent = latestMarkets.length
    ? 'Latest 1h scan per instrument, with any ACTIVE BUY/SELL paper signal shown first. Latest scan NO TRADE only means no new signal — it does not close or hide an active one. Tap a card for detail.'
    : 'No scan has run yet. The scheduler may be asleep on the free tier; data will appear after the next scan.';
  renderMarkets();
  renderApprovedSignals();
}

async function refreshAuth() {
  let user;
  try {
    ({ user } = await api('/api/me'));
  } catch (e) {
    // Boot network failure is not a logout: keep the splash + retry,
    // never flash Login at a user whose session may still be valid.
    if (!bootResolved) { showBootRetry(); return null; }
    throw e;
  }
  currentUser = user || null;
  document.body.classList.toggle('is-admin', Boolean(user && user.isAdmin));
  if (user && user.isAdmin) restoreAdminToken();
  else if (user) { const at=$('adminToken'); if (at) at.value=''; updateAdminTokenSaved(); }
  if (user) {
    markHasAccount();
    document.body.classList.remove('auth-locked');
    document.body.classList.add('authed');
    endBoot();
    $('authArea').innerHTML = `<div class="profileWrap"><button type="button" id="profileBtn" class="secondary roundIcon avatarBtn" aria-haspopup="true" aria-expanded="false" aria-label="Profile" title="Profile">${window.FWIcon('profile')}</button>
      <div id="profileMenu" class="profileMenu hidden" role="menu"><div class="muted">${esc(user.email)}</div>
      <button type="button" id="profileSettingsBtn" class="secondary">Settings</button>
      <button type="button" id="profileInstallBtn" class="secondary">Install app</button>
      <button type="button" id="logoutBtn" class="secondary">Logout</button></div></div>`;
    $('profileInstallBtn').onclick = () => { $('profileMenu').classList.add('hidden'); if (window.FWInstallApp) window.FWInstallApp(); };
    $('profileSettingsBtn').onclick = () => { $('profileMenu').classList.add('hidden'); const b=document.querySelector('.tabBtn[data-tab="more"]'); if(b) b.click(); setTimeout(()=>{const el=$('settingsSection'); if(el) el.scrollIntoView({behavior:'smooth'});},80); };
    $('profileBtn').onclick = () => {
      const menu = $('profileMenu');
      const open = menu.classList.toggle('hidden') === false;
      $('profileBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    $('logoutBtn').onclick = async () => {
      try { await api('/api/auth/logout', { method: 'POST', body: '{}' }); } catch {}
      currentUser = null; document.body.classList.remove('is-admin'); pendingIntent = null; protectedLoaded = false;
      clearAdminToken();
      clearRenderedData();
      await clearCaches();
      $('authArea').innerHTML = '';
      showAuthWall();
    };
    await loadSignals().catch(e => { $('signalsMeta').textContent = e.message; });
    loadProtectedData();
    loadJournal().catch(() => {});
    if (pendingIntent) setTimeout(runPendingIntent, 60);
    else {
      // Notification tap deep link (/?signal=EUR%2FUSD&id=...): open
      // that signal's detail once data is loaded, then clean the URL
      // so a refresh does not reopen it.
      const q = new URLSearchParams(location.search);
      const sym = q.get('signal');
      if (sym) {
        history.replaceState(null, '', location.pathname + location.hash);
        setTimeout(() => openSignalBySymbol(sym, 'signals'), 80);
      }
    }
    api('/api/tools/preferences').then(({ preferences }) => {
      if (preferences) $('notifyInApp').checked = Boolean(preferences.notifyInApp);
    }).catch(() => {});
  } else {
    const sym = new URLSearchParams(location.search).get('signal');
    if (sym && !pendingIntent) pendingIntent = { symbol: sym, tab: 'signals' };
    clearRenderedData();
    showAuthWall();
  }
  return user;
}

async function auth(path) {
  const isSignup = path.endsWith('signup');
  const msg = $(isSignup ? 'regMsg' : 'authMsg');
  const email = $(isSignup ? 'regEmail' : 'email').value.trim().toLowerCase();
  const password = $(isSignup ? 'regPassword' : 'password').value;
  if (!email || !password) { msg.style.color = ''; msg.textContent = 'Type your email and password first.'; return; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.style.color = ''; msg.textContent = 'Enter a valid email address.'; return; }
  if (password.length < 8) { msg.style.color = ''; msg.textContent = 'Password must be at least 8 characters.'; return; }
  const btn = $(isSignup ? 'signupBtn' : 'loginBtn');
  btn.disabled = true;
  msg.style.color = '';
  msg.textContent = isSignup ? 'Creating account…' : 'Logging in…';
  try {
    // Register creates the account only (no session): Isaac's flow is
    // register first, then the user taps Login on the Login screen.
    const data = await api(path, { method: 'POST', body: JSON.stringify(isSignup ? { email, password, noSession: true } : { email, password }) });
    if (isSignup) {
      markHasAccount();
      showAuthScreen('login');
      $('email').value = email;
      $('password').value = '';
      const lmsg = $('authMsg');
      lmsg.style.color = '#4ade80';
      lmsg.textContent = 'Account created. Now log in with your password.';
      setTimeout(() => $('password').focus({ preventScroll: true }), 50);
      return;
    }
    markHasAccount();
    const user = await refreshAuth();
    if (user) {
      msg.style.color = '#4ade80';
      msg.textContent = (data.message || 'Logged in.') + ' Welcome.';
      runPendingIntent();
    } else {
      msg.style.color = '';
      msg.textContent = 'Login accepted, but this browser did not keep the login cookie. Open signals-app-ww2o.onrender.com directly in Chrome (not inside another app), then tap Login.';
    }
  } catch (e) {
    msg.style.color = '';
    msg.textContent = e.message;
    // Account already exists -> guide to Login screen, email carried.
    if (isSignup && e.code === 'account_exists') {
      showAuthScreen('login');
      $('email').value = email;
      $('authMsg').textContent = e.message;
    }
    if (!isSignup && e.code === 'no_account') {
      showAuthScreen('register');
      $('regEmail').value = email;
      $('regMsg').textContent = e.message;
    }
  } finally {
    btn.disabled = false;
  }
}
$('loginForm').addEventListener('submit', e => { e.preventDefault(); auth('/api/auth/login'); });
$('registerForm').addEventListener('submit', e => { e.preventDefault(); auth('/api/auth/signup'); });
const forgotBtn = $('forgotBtn');
if (forgotBtn) forgotBtn.addEventListener('click', async () => {
  const msg = $('authMsg');
  const email = $('email').value.trim().toLowerCase();
  if (!email) { msg.style.color = ''; msg.textContent = 'Type your email above first, then tap Forgot password.'; return; }
  forgotBtn.disabled = true;
  msg.style.color = '';
  msg.textContent = 'Sending reset link…';
  try {
    const data = await api('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
    msg.textContent = data.message || 'If an account exists for that email, a reset link is on its way.';
  } catch (e) {
    msg.textContent = e.message;
  } finally {
    forgotBtn.disabled = false;
  }
});
const showPw = $('showPassword');
if (showPw) showPw.addEventListener('change', () => { $('password').type = showPw.checked ? 'text' : 'password'; });
const showRegPw = $('showRegPassword');
if (showRegPw) showRegPw.addEventListener('change', () => { $('regPassword').type = showRegPw.checked ? 'text' : 'password'; });

window.addEventListener('offline', () => { const d = $('dataStatus'); if (d) d.textContent = 'Offline — showing last loaded data, may be stale'; });
window.addEventListener('online', () => { const d = $('dataStatus'); if (d) d.textContent = 'Back online — refresh for fresh scan'; });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
async function loadCalendar() {
  const c = await api('/api/calendar?days=14');
  const ses = await api('/api/sessions');
  $('sessionsLine').innerHTML = 'Sessions now: <strong>' + esc(ses.active.join(' + ') || 'none (weekend/quiet hours)') + '</strong>'
    + (ses.overlaps.length ? ' · overlap: ' + esc(ses.overlaps.join(', ')) : '');
  const warn = c.calendarStale ? `<div class="warn">⚠️ ${esc(c.staleWarning)}</div>` : '';
  calendarEvents = c.events || [];
  const ccys = [...new Set(calendarEvents.map(e => e.currency))].sort();
  const sel = $('calendarCcy');
  if (sel && sel.options.length <= 1) ccys.forEach(cy => { const o = document.createElement('option'); o.value = cy; o.textContent = cy; sel.appendChild(o); });
  const ccyFilter = sel ? sel.value : '';
  const rows = calendarEvents.filter(e => new Date(e.at) >= new Date(Date.now() - 3600e3) && (!ccyFilter || e.currency === ccyFilter)).slice(0, 12).map(e =>
    `<tr><td>${esc(e.currency)}</td><td>${esc(e.name)}${e.timeIsApproximate ? ' (time approx.)' : ''}<br><small>${esc(e.explanation || '')} Forecast/actual: not shown (licensed, never invented).</small></td>`
    + `<td>${esc(new Date(e.at).toLocaleString())}</td><td>${esc(e.impact)}</td>`
    + `<td>${e.inWindowNow ? '<strong>WAIT FOR NEWS window</strong>' : esc(new Date(e.windowStart).toLocaleString()) + ' → ' + esc(new Date(e.windowEnd).toLocaleTimeString())}</td></tr>`).join('');
  $('calendarBox').innerHTML = warn + (rows
    ? `<div class="tableWrap"><table><thead><tr><th>Ccy</th><th>Event</th><th>When (your time)</th><th>Impact</th><th>Protection window</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : 'No scheduled high/medium events in the next 14 days in the official seed.');
}
// The one login/register form lives on the auth wall landing.
(function mountAuthWall() {
  const slot = $('authWallForm');
  const login = $('loginSection');
  if (slot && login) slot.appendChild(login);
  showAuthScreen(authScreen);
})();
refreshAuth().catch(() => { if (!bootResolved) showBootRetry(); else showAuthWall(); });

// Admin token remember: saved only in this device's localStorage when the
// owner leaves the toggle on; sent only to this app as x-admin-token.
// Cleared ONLY on explicit Logout, Clear saved token, or toggle off —
// never by session-expiry/boot cleanup (that was the disappearing bug).
function adminRememberOn() {
  const t = $('rememberAdminToken');
  if (t) return t.checked;
  try { return localStorage.getItem('fw_admin_remember') !== '0'; } catch { return true; }
}
function updateAdminTokenSaved() {
  const el = $('adminTokenSaved'); if (!el) return;
  let saved = false;
  try { saved = Boolean(localStorage.getItem('fw_admin_token')); } catch {}
  el.textContent = saved ? 'Saved on this device ✓' : '';
  el.classList.toggle('hidden', !saved);
}
function restoreAdminToken() {
  try {
    const pref = localStorage.getItem('fw_admin_remember');
    const t = $('rememberAdminToken');
    if (t && pref !== null) t.checked = pref !== '0';
    if (!adminRememberOn()) { updateAdminTokenSaved(); return; }
    const saved = localStorage.getItem('fw_admin_token');
    if (saved && !$('adminToken').value) $('adminToken').value = saved;
  } catch {}
  updateAdminTokenSaved();
}
function persistAdminToken() {
  try {
    const on = adminRememberOn();
    localStorage.setItem('fw_admin_remember', on ? '1' : '0');
    if (on && $('adminToken').value) {
      localStorage.setItem('fw_admin_token', $('adminToken').value);
    } else if (!on) {
      localStorage.removeItem('fw_admin_token');
    }
  } catch {}
  updateAdminTokenSaved();
}
function clearAdminToken() {
  try { localStorage.removeItem('fw_admin_token'); } catch {}
  const at = $('adminToken'); if (at) at.value = '';
  updateAdminTokenSaved();
}
window.FWRestoreAdminToken = restoreAdminToken;
$('adminToken').addEventListener('input', persistAdminToken);
$('adminToken').addEventListener('blur', persistAdminToken);
$('adminToken').addEventListener('change', persistAdminToken);
$('rememberAdminToken').addEventListener('change', persistAdminToken);
$('clearAdminTokenBtn').addEventListener('click', () => {
  clearAdminToken();
  $('backtestMsg').textContent = 'Saved admin token cleared from this device.';
});
document.addEventListener('signals:login', () => {
  if (currentUser && currentUser.isAdmin) restoreAdminToken();
});
// Admin Phase 4 backtest. Polling keeps Render free awake.
let backtestPoll = null;
async function adminApi(path, opts = {}) {
  // Client timeout: a waking/busy Render free instance must never leave
  // the UI on 'Starting…' forever.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let res;
  try {
    res = await fetch(path, {
      ...opts, signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-admin-token': $('adminToken').value, ...(opts.headers || {}) },
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError'
      ? 'Server did not answer in 25s (Render free waking or busy simulating). Wait a minute, then tap "Load latest job" — do not keep tapping Run.'
      : e.message);
  } finally { clearTimeout(timer); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.job) {
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.status = res.status; err.code = data.code || '';
    throw err;
  }
  persistAdminToken();
  return { status: res.status, data };
}
function showBacktestJob(job) {
  const p = job.progress || {};
  $('backtestMsg').textContent =
    `Job ${job.status} · phase ${p.phase || '-'} · instruments ${p.instrumentsDone ?? 0}/${p.instrumentsTotal ?? 8}`
    + (p.currentInstrument ? ` · now ${p.currentInstrument}` : '')
    + ` · credits used ${job.creditsUsed ?? 0} (est. ${p.creditsEstimated ?? 40})`
    + (p.detail ? ` · ${p.detail}` : '')
    + (job.heartbeatAgeSeconds != null && ['running', 'queued'].includes(job.status)
      ? ` · heartbeat ${job.heartbeatAgeSeconds}s ago` : '')
    + (job.staleWarning ? ` · ⚠️ ${job.staleWarning}` : '')
    + (job.error ? ` · ${job.error}` : '')
    + (job.storageWarning ? ` · ⚠️ ${job.storageWarning}` : '');
  // Phase 4b variant table (partial while running, final with verdicts).
  const variantRows = job.result && job.result.variants
    ? job.result.variants.map(v => ({
      id: v.id, name: v.name, tv: v.trainValidation, test: v.pooled.test, verdict: v.verdict,
    }))
    : (job.partial && job.partial.variants
      ? Object.entries(job.partial.variants).map(([id, v]) => ({
        id, name: v.name, tv: v.trainValidation, test: v.test, verdict: 'running…',
      }))
      : null);
  if (variantRows && variantRows.length) {
    const fmtS = s => (s && s.trades
      ? `${s.trades} trades, exp ${s.expectancyR}R, CI95 [${s.ci95 ? `${s.ci95.low}, ${s.ci95.high}` : 'n/a'}]`
      : '—');
    $('backtest4bTable').innerHTML =
      '<table><thead><tr><th>Variant</th><th>Train+Validation</th><th>Test (untouched)</th><th>Verdict</th></tr></thead><tbody>'
      + variantRows.map(r => `<tr><td>${esc(r.id)} ${esc(r.name)}</td><td>${esc(fmtS(r.tv))}</td>`
        + `<td>${esc(fmtS(r.test))}</td><td>${esc(r.verdict || '')}</td></tr>`).join('')
      + '</tbody></table>'
      + (job.result && job.result.selectedVariantId !== undefined
        ? `<p class="muted">Selected on train+validation: ${esc(job.result.selectedVariantId || 'none')} · cache: ${esc(job.result.cache ? job.result.cache.summary : '')} · credits used: ${esc(job.creditsUsed ?? 0)}</p>`
        : '');
  } else {
    $('backtest4bTable').innerHTML = '';
  }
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
function setBacktestButtons(disabled) {
  $('runBacktestBtn').disabled = disabled;
  $('runBacktest4bBtn').disabled = disabled;
}
function pollBacktestJob(job) {
  showBacktestJob(job);
  if (['completed', 'failed', 'interrupted'].includes(job.status)) {
    setBacktestButtons(false);
    return;
  }
  setBacktestButtons(true);
  const kind = (job.params && job.params.kind) || 'phase4';
  clearInterval(backtestPoll);
  backtestPoll = setInterval(async () => {
    try {
      const { data: d } = await adminApi(`/api/admin/backtest-${kind}/` + job.id);
      showBacktestJob(d.job);
      if (['completed', 'failed', 'interrupted'].includes(d.job.status)) {
        clearInterval(backtestPoll);
        setBacktestButtons(false);
      }
    } catch (e) { $('backtestMsg').textContent = e.message; }
  }, 5000);
}
async function loadLatestJob() {
  if (!$('adminToken').value) return;
  try {
    const [p4, p4b] = await Promise.all([
      adminApi('/api/admin/backtest-phase4'),
      adminApi('/api/admin/backtest-phase4b'),
    ]);
    const jobs = [...(p4.data.jobs || []), ...(p4b.data.jobs || [])]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const latest = jobs[0];
    if (!latest) { $('backtestMsg').textContent = 'No backtest job yet.'; return; }
    pollBacktestJob(latest); // shows partials/report; resumes polling if running
  } catch (e) { $('backtestMsg').textContent = e.message; }
}
$('loadLatestJobBtn').addEventListener('click', loadLatestJob);
// After a refresh, entering the token reloads the latest job's partials.
$('adminToken').addEventListener('change', loadLatestJob);
async function startBacktest(kind) {
  $('backtestMsg').textContent = 'Starting…';
  setBacktestButtons(true);
  try {
    const instrument = $('backtestInstrument').value;
    const variant = kind === 'phase4b' ? $('backtestVariant').value : '';
    const { status, data } = await adminApi(`/api/admin/backtest-${kind}`, {
      method: 'POST',
      body: JSON.stringify({
        years: Number($('backtestYears').value),
        ...(instrument ? { instruments: [instrument] } : {}),
        ...(variant ? { variants: [variant] } : {}),
      }),
    });
    if (status === 409 && data.job) {
      // Duplicate tap: clear message + follow the job already running.
      $('backtestMsg').textContent = data.error;
      pollBacktestJob(data.job);
      return;
    }
    pollBacktestJob(data.job);
  } catch (e) {
    $('backtestMsg').textContent = e.message;
    setBacktestButtons(false);
  }
}
$('runBacktestBtn').addEventListener('click', () => startBacktest('phase4'));
$('runBacktest4bBtn').addEventListener('click', () => startBacktest('phase4b'));

// ---- Phase 6 tools ----
let journalEditId = null;
async function loadJournal() {
  const data = await api('/api/journal');
  const st = data.stats;
  $('journalStats').innerHTML = `<div class="stats">${[
    ['Closed', st.closedTrades], ['Win rate', st.winRateLabel || (st.winRate === null ? 'N/A (0 resolved)' : st.winRate + '%')],
    ['Expectancy', st.expectancyR === null ? '—' : st.expectancyR + 'R'],
    ['Total R', st.totalR ?? '—'], ['Profit factor', st.profitFactor ?? '—'],
    ['Max DD (R)', st.maxDrawdownR ?? '—'], ['Open', st.openTrades],
    ['Plan adherence', st.discipline.adherencePct === null ? '—' : st.discipline.adherencePct + '%'],
  ].map(([k, v]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(k)}</span></div>`).join('')}</div>
  <p class="muted">${esc(st.note)} Trades/week: ${esc(st.tradesPerWeek ?? '—')} · avg hold: ${esc(st.avgHoldHours ?? '—')}h</p>`;
  $('journalList').innerHTML = data.trades.length
    ? `<div class="tableWrap"><table><thead><tr><th>Instrument</th><th>Dir</th><th>Entry</th><th>Exit</th><th>Size</th><th>P&amp;L</th><th>R</th><th></th></tr></thead><tbody>${
      data.trades.map(t => `<tr><td>${esc(t.instrument)}${t.screenshotUrl ? ` <a href="${esc(t.screenshotUrl)}" target="_blank" rel="noopener">📷</a>` : ''}<br><small>${esc(t.notes || '')}</small></td>
      <td>${badge(t.direction)}</td><td>${fmtPrice(t.instrument, t.entryPrice)}</td><td>${fmtPrice(t.instrument, t.exitPrice)}</td>
      <td>${esc(t.size)} ${esc(t.sizeUnit)}</td>
      <td class="${t.result.pnl > 0 ? 'win' : t.result.pnl < 0 ? 'loss' : ''}">${t.result.pnl ?? 'open'}</td>
      <td>${t.result.realizedR ?? '—'}</td>
      <td><button type="button" class="secondary" data-edit="${esc(t.id)}">Edit</button>
      <button type="button" class="secondary" data-del="${esc(t.id)}">Delete</button></td></tr>`).join('')
    }</tbody></table></div>`
    : 'No journal trades yet. Add your first manual trade above.';
  document.querySelectorAll('[data-del]').forEach(b => { b.onclick = async () => {
    if (!confirm('Delete this journal trade?')) return;
    await api('/api/journal/' + b.dataset.del, { method: 'DELETE' }); loadJournal();
  }; });
  document.querySelectorAll('[data-edit]').forEach(b => { b.onclick = () => {
    const t = data.trades.find(x => x.id === b.dataset.edit); if (!t) return;
    journalEditId = t.id;
    $('jInstrument').value = t.instrument; $('jDirection').value = t.direction;
    $('jEntry').value = t.entryPrice; $('jExit').value = t.exitPrice ?? '';
    $('jStop').value = t.stopLoss ?? ''; $('jSize').value = t.size;
    $('jSizeUnit').value = t.sizeUnit; $('jCosts').value = t.costs || '';
    $('jNotes').value = t.notes || ''; $('jScreenshot').value = t.screenshotUrl || '';
    $('jPlan').value = t.followedPlan === null ? '' : String(t.followedPlan);
    $('journalSaveBtn').textContent = 'Save edit';
    $('journalCancelEdit').style.display = '';
    $('journalSection').scrollIntoView({ behavior: 'smooth' });
  }; });
}
$('journalCancelEdit').onclick = () => {
  journalEditId = null; $('journalForm').reset();
  $('journalSaveBtn').textContent = 'Add trade'; $('journalCancelEdit').style.display = 'none';
};
$('journalForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!requireAuth({ tab: 'journal' })) return;
  $('journalMsg').textContent = '';
  const body = {
    instrument: $('jInstrument').value, direction: $('jDirection').value,
    entryPrice: $('jEntry').value, exitPrice: $('jExit').value || null,
    stopLoss: $('jStop').value || null, size: $('jSize').value,
    sizeUnit: $('jSizeUnit').value, costs: $('jCosts').value || 0,
    openedAt: $('jOpened').value || null, closedAt: $('jClosed').value || null,
    notes: $('jNotes').value, screenshotUrl: $('jScreenshot').value,
    followedPlan: $('jPlan').value === '' ? null : $('jPlan').value === 'true',
  };
  try {
    await api(journalEditId ? '/api/journal/' + journalEditId : '/api/journal',
      { method: journalEditId ? 'PUT' : 'POST', body: JSON.stringify(body) });
    journalEditId = null; $('journalForm').reset();
    $('journalSaveBtn').textContent = 'Add trade'; $('journalCancelEdit').style.display = 'none';
    await loadJournal();
  } catch (err) { $('journalMsg').textContent = err.message; }
});
$('journalImport').addEventListener('change', async e => {
  const file = e.target.files[0]; if (!file) return;
  if (!requireAuth({ tab: 'journal' })) { e.target.value = ''; return; }
  try {
    const csv = await file.text();
    const r = await api('/api/journal/import', { method: 'POST', body: JSON.stringify({ csv }) });
    $('journalMsg').textContent = `Imported ${r.imported} trades.`
      + (r.errors.length ? ' Row errors: ' + r.errors.map(x => `row ${x.row}: ${x.error}`).join(' | ') : '');
    await loadJournal();
  } catch (err) { $('journalMsg').textContent = err.message; }
});
$('calcForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!requireAuth({ tab: 'more', section: 'calcForm' })) return; $('calcMsg').textContent = '';
  try {
    const r = await api('/api/tools/position-size', { method: 'POST', body: JSON.stringify({
      balance: $('cBalance').value, riskPct: $('cRisk').value,
      accountCurrency: $('cAccount').value, instrument: $('cInstrument').value,
      entryPrice: $('cEntry').value || null, slDistance: $('cSl').value,
      slUnit: $('cSlUnit').value, conversionRate: $('cRate').value || null,
    }) });
    $('calcResult').innerHTML = `<p><strong>${esc(r.lots)} lots</strong> (${esc(r.units)} units) · risk ${esc(r.riskAmount)} ${esc(r.accountCurrency)}
      · SL ${esc(r.slPips ?? '—')} pips · pip value/lot ${esc(r.pipValuePerLot ?? '—')} ${esc(r.accountCurrency)}</p>
      <p>${esc(r.example)}</p>${(r.warnings || []).map(w => `<div class="warn">⚠️ ${esc(w)}</div>`).join('')}
      <p class="muted">${esc(r.note)}</p>`;
  } catch (err) { $('calcMsg').textContent = err.message; }
});

document.querySelectorAll('[data-guard-balance]').forEach(b => { b.onclick = () => { $('gBalance').value = b.dataset.guardBalance; }; });
$('guardForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!requireAuth({ tab: 'more', section: 'guardSection' })) return;
  $('guardMsg').textContent = '';
  try {
    const r = await api('/api/tools/small-account-guard', { method: 'POST', body: JSON.stringify({
      balance: $('gBalance').value, riskPct: $('gRisk').value }) });
    $('guardResult').innerHTML = `<p>Risk budget <strong>$${esc(r.riskBudgetUsd)}</strong>/trade (${esc(r.riskPct)}%) · daily loss stop $${esc(r.dailyLossStopUsd)} · max open risk $${esc(r.maxOpenRiskUsd)}</p>
      <p>${esc(r.guidance)}</p>${r.openRiskWarning ? `<div class="warn">⚠️ ${esc(r.openRiskWarning)}</div>` : ''}
      ${r.rows.length ? `<div class="tableWrap"><table><thead><tr><th>Signal</th><th>Verdict</th><th>Size / risk</th><th>Why</th></tr></thead><tbody>${r.rows.map(x => `<tr><td>${esc(x.symbol)} ${esc(x.direction || '')}<br><small>Entry ${fmtPrice(x.symbol, x.entry)} · SL ${fmtPrice(x.symbol, x.stopLoss)}</small></td><td><strong>${esc(x.verdict)}</strong></td><td>${x.suggestedLots ? esc(x.suggestedLots) + ' lots' : x.suggestedUnits ? esc(x.suggestedUnits) + ' units' : x.minLotRiskUsd ? 'min lot risks $' + esc(x.minLotRiskUsd) : '—'}${x.riskUsd ? '<br><small>risk $' + esc(x.riskUsd) + '</small>' : ''}</td><td>${esc(x.reason)}</td></tr>`).join('')}</tbody></table></div>` : '<p>No active signals right now — nothing to size. That is normal; do not force a trade.</p>'}
      <p class="muted">${esc(r.note)}</p>`;
  } catch (err) { $('guardMsg').textContent = err.message; }
});
$('riskBtn').onclick = async () => {
  if (!requireAuth({ tab: 'more', section: 'riskSection' })) return;
  try {
    const r = await api('/api/tools/portfolio-risk?riskPct=' + encodeURIComponent($('riskPct').value || 1));
    $('riskBox').innerHTML = `<p>${esc(r.positionCount)} open positions · aggregate risk ≈ <strong>${esc(r.aggregateRiskPct)}%</strong> at ${esc(r.riskPctPerTrade)}%/trade</p>
      <p>Currency exposure: ${esc(Object.entries(r.currencyExposure).map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(' · ') || 'none')}
      · Groups: ${esc(Object.entries(r.groups).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'none')}</p>
      ${(r.warnings || []).map(w => `<div class="warn">⚠️ ${esc(w)}</div>`).join('')}
      <p class="muted">${esc(r.note)}</p>`;
  } catch (err) { $('riskBox').textContent = err.message; }
};
$('scannerBtn').onclick = async () => {
  if (!requireAuth({ tab: 'more', section: 'scannerSection' })) return;
  try {
    const r = await api('/api/tools/scanner');
    $('scannerBox').innerHTML = `<div class="tableWrap"><table><thead><tr><th>Instrument</th><th>Observation</th><th>Trend</th><th>Volatility</th><th>Data age</th></tr></thead><tbody>${
      r.rows.map(x => x.available
        ? `<tr><td>${esc(x.symbol)}<br><small>${esc(x.watchlistLabel || x.presentationLabel || x.label)}</small></td><td><strong>${esc(x.displayLabel || (x.status || '').replace(/_/g, ' '))}</strong><br><small>Latest scan: ${esc((x.scanStatus || x.status || '').replace(/_/g, ' '))} · ${esc(x.condition)} · bias ${esc(x.marketBias || 'neutral')} · ${esc(x.confluence ? x.confluence.label : '')}</small><br><small>Passed: ${esc((x.passedChecks || []).join(', ') || 'none')} · Failed: ${esc((x.failedChecks || []).join(', ') || 'none')}</small>${x.activeSignal ? `<br><small>Active entry ${fmtPrice(x.symbol, x.activeSignal.entry)} · Initial SL ${fmtPrice(x.symbol, x.activeSignal.initialStopLoss)} · Trailing ${fmtPrice(x.symbol, x.activeSignal.trailingStop)} · TP1/TP2 ${fmtPrice(x.symbol, x.activeSignal.takeProfit1)}/${fmtPrice(x.symbol, x.activeSignal.takeProfit2)}${x.activeSignal.unrealizedR === null || x.activeSignal.unrealizedR === undefined ? '' : ' · Unrealized ' + fmtR(x.activeSignal.unrealizedR)}</small>` : ''}</td><td>${esc(x.trend)} · 4h ${esc(x.higherTrend)}</td><td>${esc(x.volatility)} · RSI ${fmt1(x.rsi)}</td><td>${esc(x.dataAgeMinutes ?? '—')} min${x.stale ? ' ⚠️ stale' : ''}</td></tr>`
        : `<tr><td>${esc(x.symbol)}</td><td colspan="4">${x.activeSignal ? `<strong>ACTIVE ${esc(x.activeSignal.direction)}</strong> · ` : ''}${esc(x.condition)}</td></tr>`).join('')
    }</tbody></table></div><p class="muted">${esc(r.note)}</p>`;
  } catch (err) { $('scannerBox').textContent = err.message; }
};
$('researchBtn').onclick = async () => {
  if (!requireAuth({ tab: 'more', section: 'researchBtn' })) return;
  try {
    const r = await api('/api/tools/research');
    $('researchBox').innerHTML = `
      <h3>Strategy versions</h3>${r.strategyVersions.map(v => `<p><strong>${esc(v.version)}:</strong> ${esc(v.summary)}</p>`).join('')}
      <h3>Phase 4</h3><p>${esc(r.phase4.summary)} Majors test expectancy: ${esc(Object.entries(r.phase4.forexMajorsTestExpectancyR).map(([k, v]) => `${k} ${v}R`).join(' · '))}</p>
      <p>Gold: ${esc(r.phase4.gold)} Crypto: ${esc(r.phase4.crypto)} Pooled: ${esc(r.phase4.pooledBaseline)}</p>
      <h3>Phase 4b — all rejected</h3><p>${esc(r.phase4b.summary)}</p><ul>${r.phase4b.variants.map(v => `<li>${esc(v)}</li>`).join('')}</ul>
      <h3>Hypotheses</h3>${r.hypotheses.map(h => `<p><strong>${esc(h.id)} ${esc(h.name)}</strong> — ${esc(h.status)}<br>${esc(h.rationale)}<br><small>${esc((h.references || []).join(' '))}</small></p>`).join('')}
      <h3>Promotion gate</h3><p>${esc(r.promotionGate)}</p>
      <h3>Methodology</h3><p>${esc(r.methodology)}</p>
      <h3>Limitations</h3><ul>${r.limitations.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`;
  } catch (err) { $('researchBox').textContent = err.message; }
};

const calSel = $('calendarCcy');
if (calSel) calSel.addEventListener('change', () => loadCalendar().catch(() => {}));
const notifyBox = $('notifyInApp');
if (notifyBox) notifyBox.addEventListener('change', async () => {
  if (!currentUser) { notifyBox.checked = false; requireAuth({ tab: 'calendar' }); return; }
  try {
    await api('/api/tools/preferences', { method: 'PUT', body: JSON.stringify({
      calendarCurrencies: calSel && calSel.value ? [calSel.value] : [],
      notifyInApp: notifyBox.checked,
    }) });
  } catch { /* logged-out: preference applies after login */ }
});
const pubBtn = $('publishingBtn');
if (pubBtn) pubBtn.onclick = async () => {
  try {
    const { data: r } = await adminApi('/api/admin/publishing');
    $('backtestMsg').textContent = 'Telegram: ' + r.telegramInstruments.join(', ')
      + ' · ' + Object.entries(r.modes).map(([k, v]) => k + ': ' + v).join(' · ')
      + ' · ' + r.note;
  } catch (e) { $('backtestMsg').textContent = e.message; }
};
const diagBtn = $('diagnosticsBtn');
if (diagBtn) diagBtn.onclick = async () => {
  const box = $('diagnosticsBox');
  box.textContent = 'Loading diagnostics…';
  try {
    const windowSel = $('diagnosticsWindow') ? $('diagnosticsWindow').value : '24h';
    const { data: r } = await adminApi('/api/admin/diagnostics?window=' + encodeURIComponent(windowSel));
    const f = r.funnel;
    const fmtCounts = obj => Object.entries(obj || {})
      .sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'none';
    const rows = Object.entries(f.perInstrument).map(([inst, x]) =>
      `<tr><td>${esc(inst)}</td><td>${esc(x.scans)}</td><td>${esc(x.signalsCreated)}</td>`
      + `<td>${esc(fmtCounts(x.decisions))}</td><td>${esc(fmtCounts(x.firstRejection))}</td>`
      + `<td>${esc(fmtCounts(x.allRejections))}</td></tr>`).join('');
    const th = r.telegramHealth;
    const hb = th.lastSchedulerHeartbeat;
    box.innerHTML =
      `<p><strong>${esc(f.window)}</strong> · ${esc(f.coverage.scanRunsInWindow)} scan runs`
      + ` · coverage ${esc(f.coverage.oldestScanAt || 'none')} → ${esc(f.coverage.newestScanAt || 'none')}</p>`
      + `<p>Totals: ${esc(f.totals.scans)} scans · ${esc(f.totals.signalsCreated)} signals created`
      + ` · decisions ${esc(fmtCounts(f.totals.decisions))}</p>`
      + `<p>First rejection: ${esc(fmtCounts(f.totals.firstRejection))}</p>`
      + `<p>All rejection codes: ${esc(fmtCounts(f.totals.allRejections))}</p>`
      + (rows ? `<div class="tableWrap"><table><thead><tr><th>Instrument</th><th>Scans</th><th>Signals</th><th>Decisions</th><th>First rejection</th><th>All codes</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>No scan runs in this window.</p>')
      + `<h4>Telegram health</h4>`
      + `<p>Configured: ${th.configured ? 'yes' : 'NO'} · allowlist: ${esc(th.allowlist.join(', '))}`
      + ` · pending ${esc(th.pendingDeliveries)} · sent ${esc(th.counts.sent)} · failed ${esc(th.counts.failed)} · suppressed ${esc(th.counts.suppressed)}</p>`
      + `<p>Last sent: ${esc(th.lastSuccessfulMessage ? (th.lastSuccessfulMessage.kind + ' at ' + th.lastSuccessfulMessage.sentAt) : 'none')}`
      + ` · Last failed: ${esc(th.lastFailedMessage ? (th.lastFailedMessage.kind + ' — ' + (th.lastFailedMessage.lastError || '')) : 'none')}</p>`
      + `<p>Last generated signal: ${esc(th.lastGeneratedSignal ? (th.lastGeneratedSignal.symbol + ' ' + th.lastGeneratedSignal.direction + ' ' + th.lastGeneratedSignal.createdAt) : 'none')}`
      + ` · Last published signal: ${esc(th.lastPublishedSignal ? ((th.lastPublishedSignal.symbol || '') + ' ' + (th.lastPublishedSignal.direction || '') + ' ' + th.lastPublishedSignal.sentAt) : 'none')}</p>`
      + `<p>Scheduler heartbeat: ${esc(hb ? (hb.status + ' via ' + hb.source + ' at ' + hb.at + ' (' + hb.ageSeconds + 's ago)') : 'none recorded yet')}`
      + ` · interval ${esc(r.scheduler.intervalMinutes)} min. ${esc(r.scheduler.note)}</p>`
      + (th.recentErrors.length ? `<p>Recent Telegram errors: ${esc(th.recentErrors.map(e => e.kind + ': ' + e.error).join(' | '))}</p>` : '')
      + `<p class="muted">${esc(f.coverage.note)} ${esc(th.note)}</p>`;
  } catch (e) { box.textContent = '❌ ' + e.message; }
};
const resetBtn = $('resetPasswordBtn');
if (resetBtn) resetBtn.onclick = async () => {
  const msg = $('resetMsg');
  if (!$('adminToken').value) { msg.style.color = ''; msg.textContent = 'Enter your admin token in the Admin card first.'; return; }
  msg.style.color = '';
  msg.textContent = 'Resetting password…';
  try {
    const { data } = await adminApi('/api/admin/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email: $('resetEmail').value.trim().toLowerCase(), newPassword: $('resetPassword').value }),
    });
    msg.style.color = '#4ade80';
    msg.textContent = data.message + ' Scroll up and tap Login.';
    $('email').value = $('resetEmail').value.trim().toLowerCase();
    $('password').value = '';
  } catch (e) { msg.style.color = ''; msg.textContent = e.message; }
};


document.querySelectorAll('[data-category]').forEach(btn => btn.addEventListener('click', () => {
  marketCategory = btn.dataset.category;
  document.querySelectorAll('[data-category]').forEach(b => b.classList.toggle('active', b === btn));
  renderMarkets();
}));
const marketSearchEl = $('marketSearch');
if (marketSearchEl) marketSearchEl.addEventListener('input', () => { marketQuery = marketSearchEl.value.trim().toLowerCase(); renderMarkets(); });

// --- Tab navigation (UI redesign; panels wrap existing sections, IDs unchanged) ---
function showTab(name) {
  document.querySelectorAll('.tabPanel').forEach(el => el.classList.toggle('hidden', el.id !== 'panel-' + name));
  document.querySelectorAll('.tabBtn').forEach(btn => {
    const active = btn.dataset.tab === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  try { history.replaceState(null, '', '#' + name); } catch {}
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('.tabBtn').forEach(btn => btn.addEventListener('click', () => {
  if (GATED_TABS.includes(btn.dataset.tab) && !requireAuth({ tab: btn.dataset.tab })) return;
  lastDestination = { tab: btn.dataset.tab };
  $('panel-markets').classList.remove('detail-open');
  $('marketDetail').classList.add('hidden');
  showTab(btn.dataset.tab);
}));
const initialTab = (location.hash || '').replace('#', '');
if (['markets', 'signals', 'journal', 'calendar', 'more'].includes(initialTab)) showTab(initialTab);
else if (initialTab === 'tools') showTab('more');

// --- Competitor-gap insights: daily summary, weekly outlook, education,
// Free vs Premium (coming soon / validation; no payments) ---
document.addEventListener('click', e => {
  const opener = e.target.closest('[data-open-symbol]');
  if (opener) { openSignalBySymbol(opener.dataset.openSymbol, currentTab()); return; }
  const gotoBtn = e.target.closest('[data-goto]');
  if (gotoBtn) {
    const target = gotoBtn.dataset.goto;
    if (['markets', 'signals', 'journal', 'calendar', 'more'].includes(target)) {
      if (GATED_TABS.includes(target) && !requireAuth({ tab: target })) return;
      showTab(target);
    } else {
      if (!requireAuth({ tab: 'more', section: target })) return;
      showTab('more');
      const el = $(target);
      if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
    }
  }
});
document.addEventListener('keydown', e => {
  const card = e.target.closest && e.target.closest('.signalCard');
  if (card && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    openSignalBySymbol(card.dataset.openSymbol, currentTab());
  }
  if (e.key === 'Escape') {
    const menu = $('profileMenu');
    if (menu) menu.classList.add('hidden');
  }
});
document.addEventListener('click', e => {
  const menu = $('profileMenu');
  if (menu && !e.target.closest('.profileWrap')) menu.classList.add('hidden');
});
function insightRow(r) {
  return `<li><button type="button" class="linkBtn" data-open-symbol="${esc(r.symbol)}"><strong>${esc(r.symbol)}</strong> — ${esc(r.bias)}, ${esc(r.confluence || '')}`
    + `${r.adx !== null && r.adx !== undefined ? `, ADX ${fmt1(r.adx)}` : ''} · ${esc(r.state)}`
    + `${r.entry ? ` · Entry ${fmtPrice(r.symbol, r.entry)} · SL ${fmtPrice(r.symbol, r.stopLoss)} · TP1 ${fmtPrice(r.symbol, r.takeProfit1)} / TP2 ${fmtPrice(r.symbol, r.takeProfit2)}` : ''} ›</button></li>`;
}
async function loadInsights() {
  try {
    const res = await fetch('/api/insights');
    const d = await res.json();
    const ds = d.dailySummary, wo = d.weeklyOutlook, pr = d.premium;
    $('dailySummaryBox').innerHTML =
      `<p>${esc(ds.source)}</p>`
      + `<p>Bias: <strong>${ds.biasCounts.bullish || 0} bullish · ${ds.biasCounts.bearish || 0} bearish · ${ds.biasCounts.neutral || 0} neutral</strong> (${ds.instrumentsScanned} scanned)</p>`
      + (ds.activeSignals.length
        ? `<p><strong>Active paper signals</strong></p><ul>${ds.activeSignals.map(s => `<li><button type="button" class="linkBtn" data-open-symbol="${esc(s.symbol)}"><strong>${esc(s.symbol)} ${esc(s.direction)}</strong> ${s.lifecycle?esc(s.lifecycle.label)+' — ':''}Entry ${fmtPrice(s.symbol, s.entry)} · SL ${fmtPrice(s.symbol, s.stopLoss)} · TP1 ${fmtPrice(s.symbol, s.takeProfit1)} / TP2 ${fmtPrice(s.symbol, s.takeProfit2)} ›</button></li>`).join('')}</ul>`
        : '<p>No active paper signals right now.</p>')
      + (ds.watching.length ? `<p><strong>Watching</strong></p><ul>${ds.watching.map(insightRow).join('')}</ul>` : '')
      + (ds.resolvedToday.length ? `<p><strong>Resolved today</strong>: ${ds.resolvedToday.map(s => `${esc(s.symbol)} ${s.lifecycle?esc(s.lifecycle.label)+' ':''}${fmtR(s.resultR)}`).join(', ')}</p>` : '')
      + (ds.upcomingEvents.length ? `<p><strong>Upcoming events</strong></p><ul>${ds.upcomingEvents.map(e => `<li>${esc(e.name)} (${esc(e.currency || '')}) — ${esc(new Date(e.time).toLocaleString())}</li>`).join('')}</ul>` : '')
      + `<p class="muted">${esc(ds.disclaimer)}</p>`;
    $('weeklyOutlookBox').innerHTML =
      `<p>${esc(wo.note)}</p>`
      + (wo.watchlist.length ? `<p><strong>Watchlist</strong></p><ul>${wo.watchlist.map(insightRow).join('')}</ul>` : '<p>Watchlist empty — no qualifying setup.</p>')
      + `<p>Bullish: ${wo.bullish.map(r => esc(r.symbol)).join(', ') || 'none'}<br>Bearish: ${wo.bearish.map(r => esc(r.symbol)).join(', ') || 'none'}</p>`
      + (wo.eventsThisWeek.length ? `<p><strong>Events this week</strong></p><ul>${wo.eventsThisWeek.map(e => `<li>${esc(e.name)} (${esc(e.currency || '')}) — ${esc(new Date(e.time).toLocaleString())}</li>`).join('')}</ul>` : '')
      + `<p class="muted">${esc(wo.disclaimer)}</p>`;
    $('educationBox').innerHTML = d.education.map(l =>
      `<details><summary><strong>${esc(l.title)}</strong></summary><p>${esc(l.body)}</p></details>`).join('');
    $('premiumBox').innerHTML =
      `<p><strong>Premium: coming soon / validation.</strong> Indicative $${esc(pr.indicativePriceUsdPerMonth)}/month placeholder — ${esc(pr.priceNote)}</p>`
      + `<div class="tableWrap"><table><thead><tr><th>Feature</th><th>Free</th><th>Premium</th></tr></thead><tbody>`
      + pr.features.map(f => `<tr><td>${esc(f.feature)}</td><td>${esc(f.free)}</td><td>${esc(f.premium)}</td></tr>`).join('')
      + `</tbody></table></div><p class="muted">${esc(pr.stockSignals.note)}</p><p class="muted">${esc(pr.disclaimer)}</p>`;
  } catch (e) {
    for (const id of ['dailySummaryBox', 'weeklyOutlookBox', 'educationBox', 'premiumBox']) {
      const el = $(id); if (el) el.textContent = 'Insights unavailable right now — try again shortly.';
    }
  }
}

// Mobile stacked tables: copy each column header onto its cells so the
// CSS can show "Label: value" rows instead of a clipped wide table.
function labelTables() {
  document.querySelectorAll('table').forEach(table => {
    const heads = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
    if (!heads.length) return;
    table.querySelectorAll('tbody tr').forEach(tr => {
      [...tr.children].forEach((td, i) => { if (heads[i]) td.dataset.label = heads[i]; });
    });
  });
}
labelTables();
new MutationObserver(() => labelTables()).observe(document.body, { childList: true, subtree: true });
const exportBtn = $('exportCsvBtn');
if (exportBtn) exportBtn.onclick = () => {
  if (!requireAuth({ tab: 'journal' })) return;
  location.href = '/api/journal/export.csv';
};

// ---- Feedback, privacy-safe analytics, client error reports ----
// Analytics sends only an allowlisted screen name; the server stores a
// daily-rotating hash, never IP/email/fingerprint. Throttled per screen.
const fwTracked = {};
window.FWTrackScreen = screen => {
  const allowed = ['home','signals','news','tools','journal','settings','notifications','feedback','admin','learn'];
  const name = allowed.includes(screen) ? screen : 'other';
  const now = Date.now();
  if (fwTracked[name] && now - fwTracked[name] < 60000) return;
  fwTracked[name] = now;
  fetch('/api/analytics/event', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ screen: name }) }).catch(() => {});
};
document.addEventListener('click', e => {
  const tab = e.target.closest && e.target.closest('.tabBtn[data-tab]');
  if (tab) window.FWTrackScreen({ markets: 'home', signals: 'signals', calendar: 'news', more: 'tools', journal: 'journal' }[tab.dataset.tab] || 'other');
});
document.addEventListener('signals:login', () => window.FWTrackScreen('home'));
// Sanitized error reports (server strips emails/tokens again). Max 5/session.
let fwErrorsSent = 0;
window.addEventListener('error', e => {
  if (fwErrorsSent >= 5 || !e.message) return;
  fwErrorsSent++;
  fetch('/api/client-errors', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: String(e.message).slice(0, 300),
      stack: String((e.error && e.error.stack) || '').slice(0, 1000), screen: 'other' }) }).catch(() => {});
});
// Feedback form (section is created by redesign.js; delegate clicks).
document.addEventListener('click', async e => {
  if (!e.target.closest || !e.target.closest('#feedbackSendBtn')) return;
  const msg = $('feedbackMsg'); const btn = $('feedbackSendBtn');
  const message = $('feedbackMessage').value.trim();
  if (message.length < 3) { msg.textContent = 'Write a short message first.'; return; }
  btn.disabled = true; msg.textContent = 'Sending…';
  try {
    const res = await fetch('/api/feedback', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category: $('feedbackCategory').value, message }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    $('feedbackMessage').value = '';
    msg.textContent = '✅ Thank you — your message was sent.';
  } catch (err) { msg.textContent = '❌ ' + err.message; }
  finally { btn.disabled = false; }
});
// Admin: analytics dashboard + feedback list + error reports.
async function loadAdminAnalytics() {
  const box = $('analyticsBox'); box.textContent = 'Loading analytics…';
  try {
    const { data } = await adminApi('/api/admin/analytics');
    const today = data.days[data.days.length - 1] || {};
    const rows = data.days.map(d => `<tr><td>${esc(d.day)}</td><td>${d.activeUsers}</td><td>${d.screenViews}</td><td>${d.signups}</td></tr>`).join('');
    box.innerHTML = `<p><strong>Today:</strong> ${today.activeUsers || 0} active · ${today.screenViews || 0} screen views · ${today.signups || 0} signups · ${data.totalUsers} total users · ${data.openFeedback} open feedback · ${data.clientErrors} error reports</p>
      <table><thead><tr><th>Day</th><th>Active</th><th>Views</th><th>Signups</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="muted">${esc(data.note)}</p>`;
  } catch (err) { box.textContent = '❌ ' + err.message; }
}
async function loadAdminFeedback() {
  const box = $('feedbackBox'); box.textContent = 'Loading feedback…';
  try {
    const { data } = await adminApi('/api/admin/feedback');
    box.innerHTML = data.feedback.length ? data.feedback.map(f =>
      `<div class="feedbackItem"><p><strong>${esc(f.category)}</strong> · ${esc(f.email || '')} · ${esc(String(f.createdAt).slice(0, 16).replace('T', ' '))}${f.resolvedAt ? ' · ✅ resolved' : ''}</p>
       <p>${esc(f.message)}</p>
       <button type="button" class="secondary" data-feedback-resolve="${esc(f.id)}">${f.resolvedAt ? 'Reopen' : 'Resolve'}</button>
       <button type="button" class="secondary" data-feedback-delete="${esc(f.id)}">Delete</button></div>`).join('')
      : '<p>No feedback yet.</p>';
  } catch (err) { box.textContent = '❌ ' + err.message; }
}
async function loadAdminErrors() {
  const box = $('clientErrorsBox'); box.textContent = 'Loading error reports…';
  try {
    const { data } = await adminApi('/api/admin/client-errors');
    box.innerHTML = data.errors.length ? data.errors.map(x =>
      `<div class="feedbackItem"><p><strong>${esc(x.screen)}</strong> · ${esc(String(x.createdAt).slice(0, 16).replace('T', ' '))}</p>
       <p>${esc(x.message)}</p>
       <button type="button" class="secondary" data-error-delete="${esc(x.id)}">Delete</button></div>`).join('')
      : '<p>No error reports. 🎉</p>';
  } catch (err) { box.textContent = '❌ ' + err.message; }
}
document.addEventListener('click', async e => {
  const t = e.target.closest && e.target.closest('#analyticsBtn,#feedbackListBtn,#clientErrorsBtn,[data-feedback-resolve],[data-feedback-delete],[data-error-delete]');
  if (!t) return;
  try {
    if (t.id === 'analyticsBtn') return loadAdminAnalytics();
    if (t.id === 'feedbackListBtn') return loadAdminFeedback();
    if (t.id === 'clientErrorsBtn') return loadAdminErrors();
    if (t.dataset.feedbackResolve) {
      const reopen = t.textContent.trim() === 'Reopen';
      await adminApi(`/api/admin/feedback/${encodeURIComponent(t.dataset.feedbackResolve)}/resolve`,
        { method: 'POST', body: JSON.stringify({ resolved: !reopen }) });
      return loadAdminFeedback();
    }
    if (t.dataset.feedbackDelete) {
      await adminApi(`/api/admin/feedback/${encodeURIComponent(t.dataset.feedbackDelete)}`, { method: 'DELETE' });
      return loadAdminFeedback();
    }
    if (t.dataset.errorDelete) {
      await adminApi(`/api/admin/client-errors/${encodeURIComponent(t.dataset.errorDelete)}`, { method: 'DELETE' });
      return loadAdminErrors();
    }
  } catch (err) { alert(err.message); }
});
