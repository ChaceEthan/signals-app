'use strict';
/* Competitor-inspired UI layer (Isaac screenshots): Home/Signals/News/Tools,
   drawer, tools grid, settings, honest premium. Additive DOM layer over the
   existing app: Journal/Markets/More features stay reachable, frozen V2 and
   paper/unvalidated labelling untouched. No fake news, ads, broker or VIP. */
(function () {
  // Capture Chrome's install prompt early (Android + laptop) so the
  // Install App buttons can trigger it later; cleared after use.
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    window.__fwInstallPrompt = e;
  });
  window.addEventListener('appinstalled', () => { window.__fwInstallPrompt = null; });
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const prefs = JSON.parse(localStorage.getItem('signalsPrefs') || '{}');
  const savePrefs = () => localStorage.setItem('signalsPrefs', JSON.stringify(prefs));
  const favs = new Set(JSON.parse(localStorage.getItem('signalsFavs') || '[]'));
  const FLAGS = { EUR: '🇪🇺', GBP: '🇬🇧', USD: '🇺🇸', JPY: '🇯🇵', CHF: '🇨🇭', CAD: '🇨🇦', AUD: '🇦🇺', NZD: '🇳🇿', XAU: '🥇', BTC: '₿', ETH: 'Ξ', SOL: '◎' };
  const flagsOf = sym => String(sym || '').replace('USDT', '/USD').split('/').map(c => FLAGS[c] || '').join('');
  const kigali = iso => iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Africa/Kigali', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' CAT' : '—';
  const price = (sym, n) => {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
    const s = String(sym || '').toUpperCase(), v = Number(n);
    const d = s.includes('JPY') ? 3 : s.includes('XAU') || /BTC|ETH|SOL/.test(s) ? 2 : s.includes('/') ? 5 : 4;
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  };
  const riskLabel = s => {
    const e = Number(s.entry), sl = Number(s.initialStopLoss ?? s.stopLoss);
    if (!e || !Number.isFinite(sl)) return '—';
    const pct = Math.abs(e - sl) / e * 100;
    return (pct < 0.4 ? 'Low' : pct < 1 ? 'Medium' : 'High') + ' · ' + pct.toFixed(2) + '%';
  };
  const shareText = s => `${s.symbol} ${s.direction} — ForexWise Signals\nEntry ${price(s.symbol, s.entry)} · TP1 ${price(s.symbol, s.takeProfit1)} · TP2 ${price(s.symbol, s.takeProfit2)} · SL ${price(s.symbol, s.trailingStop ?? s.stopLoss)}\nTrading involves risk; past performance does not guarantee future results.`;
  async function shareSignal(s) {
    const text = shareText(s);
    if (navigator.share) { try { await navigator.share({ title: 'Paper signal', text }); return; } catch {} }
    if (navigator.clipboard) await navigator.clipboard.writeText(text).catch(() => {});
    alert('Copied.');
  }

  // One auth system (app.js): every gated control goes to login first
  // and returns to the exact tab/section/tool/card after login.
  const gated = intent => !window.SignalsAuth || window.SignalsAuth.requireAuth(intent);
  const remember = intent => { if (window.SignalsAuth) window.SignalsAuth.rememberDestination(intent); };
  // Screen system is built at the end of this file (it needs every
  // section to exist first); call it lazily at click time.
  const openScreenLater = name => { if (window.SignalsScreens) window.SignalsScreens.open(name); };

  // ---- Bottom nav: Home / Signals / News / Tools (Journal via drawer) ----
  const NAV = { markets: ['home', 'Home'], signals: ['signals', 'Signals'], calendar: ['news', 'News'], more: ['tools', 'Tools'] };
  document.querySelectorAll('.tabBtn').forEach(b => {
    if (b.dataset.tab === 'journal') { b.style.display = 'none'; return; }
    if (NAV[b.dataset.tab]) b.innerHTML = window.FWIcon(NAV[b.dataset.tab][0]) + '<span>' + NAV[b.dataset.tab][1] + '</span>';
  });
  const nav = document.querySelector('.tabNav'); if (nav) nav.classList.add('nav4');

  // ---- Drawer + header buttons ----
  const top = document.querySelector('.top');
  const drawer = document.createElement('div');
  drawer.innerHTML = `<div id="drawerOverlay" class="drawerOverlay hidden"></div>
  <aside id="drawer" class="drawer hidden" aria-label="Menu">
    <div class="drawerHead"><strong>ForexWise Signals</strong><small>Live Buy/Sell</small></div>
    <button type="button" class="drawerVip" data-drawer="premium">${window.FWIcon('crown')} Premium — coming soon (payments off)</button>
    ${[['markets', 'home', 'Home'], ['signals', 'signals', 'Signals'], ['journal', 'journal', 'Journal'], ['calendar', 'news', 'News & Calendar'], ['more', 'tools', 'Tools'], ['insights', 'bulb', 'Insights & Education'], ['research', 'flask', 'Research'], ['settings', 'gear', 'Settings'], ['manual', 'book', 'User Manual'], ['support', 'help', 'Help & Support'], ['feedback', 'help', 'Send Feedback'], ['about', 'info', 'About'], ['privacy', 'lock', 'Privacy & Policies'], ['admin', 'shield', 'Admin (owner only)'], ['install', 'home', 'Install App'], ['share', 'share', 'Share App']]
      .map(([k, icon, label]) => `<button type="button" class="drawerItem" data-drawer="${k}"${(k==='admin'||k==='research')?' data-admin-only hidden':''}>${window.FWIcon(icon)}<span>${label}</span></button>`).join('')}
    <small class="muted">Market analysis for education. Trading involves risk; past performance does not guarantee future results.</small>
  </aside>`;
  document.body.appendChild(drawer);
  const burger = document.createElement('button');
  burger.type = 'button'; burger.className = 'secondary iconBtn'; burger.innerHTML = window.FWIcon('menu'); burger.setAttribute('aria-label', 'Open menu');
  const bell = document.createElement('button');
  bell.type = 'button'; bell.className = 'secondary iconBtn bellBtn'; bell.innerHTML = window.FWIcon('bell') + '<span id="bellBadge" class="bellBadge hidden">0</span>'; bell.classList.add('roundIcon'); bell.setAttribute('aria-label', 'Notifications'); bell.title = 'Notifications';
  if (top) { top.prepend(burger); top.appendChild(bell); }
  const toggleDrawer = open => { $('drawer').classList.toggle('hidden', !open); $('drawerOverlay').classList.toggle('hidden', !open); };
  burger.onclick = () => toggleDrawer(true);
  $('drawerOverlay').onclick = () => toggleDrawer(false);

  // Header logo + name: tap anywhere -> Home, closing every overlay.
  const brandHome = $('brandHome');
  if (brandHome) brandHome.onclick = () => {
    if (document.body.classList.contains('auth-locked')) return; // logged out: landing stays
    if (window.SignalsAuth && window.SignalsAuth.isLoggedIn && !window.SignalsAuth.isLoggedIn()) return;
    toggleDrawer(false);
    const menu = $('profileMenu'); if (menu) menu.classList.add('hidden');
    const tv = $('toolView'); if (tv) tv.classList.add('hidden');
    if (window.SignalsScreens && window.SignalsScreens.closeAll) window.SignalsScreens.closeAll();
    const detail = $('marketDetail'); if (detail) detail.classList.add('hidden');
    document.body.classList.remove('tool-open', 'detail-open');
    const btn = document.querySelector('.tabBtn[data-tab="markets"]');
    if (btn) btn.click();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  bell.onclick = () => { if (gated({ tab: 'markets', screen: 'notifications' })) { openScreenLater('notifications'); if (window.FWNotifications) window.FWNotifications.load(); } };
  // Feedback notification deep link (/#admin): after login, admin lands
  // on the Admin screen where Load feedback shows the message.
  document.addEventListener('signals:login', () => {
    if (location.hash === '#admin' && window.SignalsAuth && window.SignalsAuth.isAdmin && window.SignalsAuth.isAdmin()) {
      setTimeout(() => openScreenLater('admin'), 50);
    }
  });
  function gotoSection(tab, section) {
    // Sections live on their own screens now — never scroll-hunt a
    // long mixed page to find one.
    if (section && window.SignalsScreens && window.SignalsScreens.openSection(section)) return;
    if (section && !gated({ tab, section })) return;
    remember({ tab, section });
    const btn = document.querySelector(`.tabBtn[data-tab="${tab}"]`);
    if (btn) btn.click();
    if (section) setTimeout(() => { const el = $(section); if (el) el.scrollIntoView({ behavior: 'smooth' }); }, 80);
  }
  drawer.addEventListener('click', async e => {
    const b = e.target.closest('[data-drawer]'); if (!b) return;
    toggleDrawer(false);
    const k = b.dataset.drawer;
    if (['markets', 'signals', 'journal', 'calendar', 'more'].includes(k)) gotoSection(k);
    else if (k === 'settings') gotoSection('more', 'settingsSection');
    else if (k === 'premium') gotoSection('more', 'premiumSection');
    else if (k === 'insights' || k === 'research' || k === 'admin' || k === 'privacy' || k === 'feedback') openScreenLater(k);
    else if (k === 'manual' || k === 'about' || k === 'support') gotoSection('more', 'aboutSection');
    else if (k === 'install') { if (window.FWInstallApp) window.FWInstallApp(); }
    else if (k === 'share') {
      const text = 'ForexWise Signals — market analysis, transparent history including losses: ' + location.origin;
      if (navigator.share) { try { await navigator.share({ title: 'ForexWise Signals', text, url: location.origin }); } catch {} }
      else if (navigator.clipboard) { await navigator.clipboard.writeText(text).catch(() => {}); alert('App link copied.'); }
    }
  });

  // ---- Home: greeting, honest stats, latest signal cards ----
  const marketsPanel = $('panel-markets');
  const home = document.createElement('section');
  home.className = 'card homeCard'; home.id = 'homeCard';
  const hourKigali = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Kigali', hour: 'numeric', hour12: false }).format(new Date()));
  const greet = hourKigali < 12 ? 'Good Morning' : hourKigali < 18 ? 'Good Afternoon' : 'Good Night';
  home.innerHTML = `<small class="muted">${greet}</small><h2>ForexWise Signals</h2>
    <p class="muted" id="marketHoursBanner" hidden></p>
    <div class="homeStats" id="homeStats"><div class="stat"><b>…</b><span>Today</span></div>
    <div class="stat"><b>…</b><span>Win rate</span></div><div class="stat"><b>…</b><span>Open</span></div></div>
    <div class="chartCard" id="homeChart">
      <div class="sectionHead"><h3>Market Chart</h3>
        <div class="tfToggle" role="group" aria-label="Timeframe">
          <button type="button" class="tfBtn" data-tf="M5">M5</button>
          <button type="button" class="tfBtn" data-tf="M15">M15</button>
          <button type="button" class="tfBtn" data-tf="M30">M30</button>
          <button type="button" class="tfBtn" data-tf="H1">H1</button>
          <button type="button" class="tfBtn" data-tf="H4">H4</button>
          <button type="button" class="tfBtn" data-tf="D1">D1</button>
        </div></div>
      <div class="pairChips" id="pairChips" aria-label="Choose pair"></div>
      <div class="chartHead"><strong id="chartPair">—</strong>
        <span id="chartPrice"></span><span id="chartChange"></span>
        <span id="chartLive" class="chartLive marketPill" hidden></span></div>
      <div class="chartTools" role="group" aria-label="Chart controls">
        <button type="button" class="chartToolBtn" id="chartZoomOut" aria-label="Zoom out">${window.FWIcon('minus')}</button>
        <button type="button" class="chartToolBtn" id="chartZoomIn" aria-label="Zoom in">${window.FWIcon('plus')}</button>
        <button type="button" class="chartToolBtn" id="chartReset" aria-label="Reset chart view">${window.FWIcon('reset')}</button>
        <button type="button" class="chartToolBtn chartEmaBtn" id="chartEma" aria-label="Toggle EMA 20 line" aria-pressed="true">${window.FWIcon('trend')}<span>EMA</span></button>
        <button type="button" class="chartToolBtn" id="chartExpand" aria-label="Expand chart full screen">${window.FWIcon('expand')}</button>
      </div>
      <p class="chartReadout" id="chartReadout" aria-live="polite"></p>
      <canvas id="chartCanvas" height="220" aria-label="Candlestick chart. Drag to pan, pinch or use plus and minus to zoom, long-press for crosshair, double-tap to reset."></canvas>
      <p class="muted chartHint">Drag to pan · Pinch / + − to zoom · Drag price scale ↕ to stretch candles · Double-tap scale = auto</p>
      <p class="muted chartMeta" id="chartMeta">Loading chart…</p>
    </div>
    <div class="sectionHead"><h3>Latest Signals</h3><button type="button" class="secondary" id="homeAllSignals">All ›</button></div>
    <div id="homeLatest" class="grid"><p class="muted">Loading…</p></div>
    <p class="muted">Confluence x/7 · not a win probability.</p>`;
  if (marketsPanel) marketsPanel.prepend(home);
  const allBtn = $('homeAllSignals'); if (allBtn) allBtn.onclick = () => { if (gated({ tab: 'signals' })) gotoSection('signals'); };

  let historyCache = [];
  async function loadHome() {
    try {
      // Market-hours banner: forex/gold paused on weekend/holiday,
      // crypto still 24/7 — shown before any signal card.
      fetch('/api/status').then(r => r.json()).then(st => {
        const b = $('marketHoursBanner'); if (!b || !st.marketHours) return;
        b.hidden = false;
        b.textContent = st.marketHours.label
          + (!st.marketHours.forexGoldOpen && st.marketHours.nextOpenAt
            ? ' Next forex open: ' + kigali(st.marketHours.nextOpenAt) + '.' : '');
      }).catch(() => {});
      const r = await fetch('/api/history'); const d = await r.json();
      historyCache = d.signals || [];
      const todayKigali = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Kigali' }).format(new Date());
      const dayOf = iso => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Kigali' }).format(new Date(iso));
      const today = historyCache.filter(s => s.createdAt && dayOf(s.createdAt) === todayKigali).length;
      const resolved = historyCache.filter(s => s.resultR !== null && s.resultR !== undefined);
      const wins = resolved.filter(s => s.resultR > 0).length;
      const open = historyCache.filter(s => s.status === 'active').length;
      $('homeStats').innerHTML = [
        [today, "Today"],
        [resolved.length ? Math.round(wins / resolved.length * 100) + '% (n=' + resolved.length + ')' : 'N/A (n=0)', 'Win rate (losses incl.)'],
        [open, 'Open'],
      ].map(([v, l]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
      $('homeLatest').innerHTML = historyCache.slice(0, 5).map(s => `
        <article class="signal signalCard latestCard" data-open-symbol="${esc(s.symbol)}" role="button" tabindex="0">
          <h3>${flagsOf(s.symbol)} ${esc(s.symbol)} <span class="badge ${s.direction === 'BUY' ? 'buy' : 'sell'}">${esc(s.direction)}</span>
          <span class="badge notrade">${esc(s.status === 'active' ? (s.marketPaused ? 'PAUSED — market closed' : 'ACTIVE') : ((s.lifecycle && s.lifecycle.label && s.lifecycle.label !== 'CLOSED') ? s.lifecycle.label : (String(s.outcome||'').includes('timeout')||String(s.outcome||'').includes('expir') ? 'EXPIRED ⏱' : s.tp2HitAt && !(s.resultR<0) ? 'TP2 DONE ✅' : s.resultR>0 ? 'CLOSED IN PROFIT ✅' : 'SL HIT ❌')))}</span>
          <button type="button" class="favBtn" data-fav="${esc(s.id || s.symbol)}" aria-label="Favorite">${window.FWIcon('star', { filled: favs.has(s.id || s.symbol) })}</button></h3>
          <small class="muted">${kigali(s.createdAt)} · H1</small>
          <div class="kvTiles">
            <div class="tile"><span class="tileLabel">Entry</span><b class="tileValue">${price(s.symbol, s.entry)}</b></div>
            <div class="tile"><span class="tileLabel">Risk</span><b class="tileValue">${esc(riskLabel(s))}</b></div>
            <div class="tile"><span class="tileLabel">Confluence</span><b class="tileValue">${s.confluence ? esc(String(s.confluence.label || s.confluence).replace(/Confluence:\s*/i,'').replace(/\s*indicators/i,'')) : (s.score !== undefined && s.score !== null ? Math.abs(s.score) + '/7' : '—')}</b></div>
            ${s.status === 'active' && (s.unrealizedR === null || s.unrealizedR === undefined) ? '' :
              `<div class="tile"><span class="tileLabel">${s.status === 'active' ? 'Live R' : 'Result'}</span><b class="tileValue">${s.status === 'active' ? Number(s.unrealizedR).toFixed(2) + 'R' : (s.resultR !== null && s.resultR !== undefined ? Number(s.resultR).toFixed(2) + 'R' : '—')}</b></div>`}
          </div>
          <button type="button" class="secondary shareBtn iconShare" data-share="${esc(s.id || s.symbol)}" aria-label="Share" title="Share">${window.FWIcon('share')}</button>
        </article>`).join('') || '<p class="muted">No signals yet — NO TRADE is honest.</p>';
    } catch { const el = $('homeLatest'); if (el) el.textContent = 'Signals unavailable right now.'; }
  }
  // ---- Home candlestick chart: real completed candles only ----
  // MT5-style interaction: drag pan, pinch / + − / wheel zoom,
  // long-press (or mouse hover) crosshair with OHLC readout,
  // double-tap reset, fullscreen. touch-action:none is scoped to
  // the canvas only, so the page still scrolls everywhere else.
  let chartPair = prefs.chartPair || 'GBP/USD';
  let chartTf = ['M5','M15','M30','H1','H4','D1'].includes(prefs.chartTf) ? prefs.chartTf : 'H1';
  let chartData = null;
  const CHART_MIN_VISIBLE = 8, CHART_DEFAULT_VISIBLE = 56;
  let chartView = { visible: CHART_DEFAULT_VISIBLE, offset: 0, cross: null, yScale: 1 };
  let chartGeom = null; // last drawn geometry, for gesture math
  let chartRaf = 0;
  let chartEmaOn = prefs.chartEma !== false;
  let chartRefreshTimer = null, chartCountdownTimer = null, chartLoading = false;
  function chartResetView() {
    chartView = { visible: CHART_DEFAULT_VISIBLE, offset: 0, cross: null, yScale: 1 };
    const ro = $('chartReadout'); if (ro) ro.textContent = '';
  }
  function clampChartView() {
    const n = chartData && chartData.candles ? chartData.candles.length : 0;
    chartView.visible = Math.max(CHART_MIN_VISIBLE, Math.min(Math.max(CHART_MIN_VISIBLE, n), Math.round(chartView.visible)));
    chartView.offset = Math.max(0, Math.min(Math.max(0, n - CHART_MIN_VISIBLE), Math.round(chartView.offset)));
    if (chartView.cross !== null) chartView.cross = Math.max(0, Math.min(n - 1, chartView.cross));
  }
  function scheduleDrawChart() {
    if (chartRaf) return;
    chartRaf = requestAnimationFrame(() => { chartRaf = 0; drawChart(); });
  }
  function fmtChartTime(t, withDay) {
    return new Date(t).toLocaleString('en-GB', { timeZone: 'Africa/Kigali',
      ...(withDay ? { day: '2-digit', month: 'short' } : {}),
      hour: '2-digit', minute: '2-digit' });
  }
  function updateChartReadout() {
    const ro = $('chartReadout'); if (!ro) return;
    if (!chartData || chartView.cross === null || !chartData.candles[chartView.cross]) { ro.textContent = ''; return; }
    const c = chartData.candles[chartView.cross];
    const chg = c.open ? ((c.close - c.open) / c.open * 100) : 0;
    const f = v => price(chartData.symbol, v);
    ro.textContent = `${fmtChartTime(c.openTime, true)} CAT · O ${f(c.open)} H ${f(c.high)} L ${f(c.low)} C ${f(c.close)} (${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%)` + (c.forming ? ' · forming…' : '') + (c.spike ? ' · data spike — wick clamped' : '');
    ro.style.color = c.close >= c.open ? 'var(--green)' : 'var(--red, #f87171)';
  }
  function drawChart() {
    const canvas = $('chartCanvas');
    if (!canvas || !chartData || !chartData.candles || !chartData.candles.length) return;
    clampChartView();
    const all = chartData.candles;
    const end = all.length - chartView.offset;
    const start = Math.max(0, end - chartView.visible);
    const candles = all.slice(start, end);
    if (!candles.length) return;
    const dpr = window.devicePixelRatio || 1;
    const full = document.getElementById('homeChart')?.classList.contains('chartFullscreen');
    const w = canvas.clientWidth || 320;
    const h = full ? Math.max(260, canvas.clientHeight || 420) : 220;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const levels = [];
    const a = chartData.activeSignal;
    if (a) {
      if (Number.isFinite(a.entry)) levels.push(['Entry', a.entry, '#e2e8f0']);
      const sl = a.trailingStop ?? a.stopLoss;
      if (Number.isFinite(sl)) levels.push(['SL', sl, '#f87171']);
      if (Number.isFinite(a.takeProfit1)) levels.push(['TP1', a.takeProfit1, '#10c98d']);
      if (Number.isFinite(a.takeProfit2)) levels.push(['TP2', a.takeProfit2, '#10c98d']);
    }
    // Price scale from the VISIBLE candles (MT5 behaviour) so zooming
    // actually magnifies; signal levels outside the range get an edge
    // tag with an arrow instead of crushing the candles.
    let min = Math.min(...candles.map(c => c.displayLow ?? c.low));
    let max = Math.max(...candles.map(c => c.displayHigh ?? c.high));
    const pad = (max - min) * 0.09 || max * 0.001 || 1;
    min -= pad; max += pad;
    // MT5 price-axis stretch: yScale>1 candles taller, <1 shorter.
    const yScale = Math.max(0.25, Math.min(6, chartView.yScale || 1));
    if (yScale !== 1) { const mid = (min + max) / 2, half = (max - min) / 2 / yScale; min = mid - half; max = mid + half; }
    const axisW = 66, plotW = Math.max(40, w - axisW - 6), plotH = h - 26;
    const y = v => 6 + (max - v) / (max - min) * plotH;
    const step = plotW / candles.length;
    const xAt = i => i * step + step / 2; // i relative to visible slice
    chartGeom = { start, end, step, plotW, plotH, min, max, w, h };
    ctx.font = '11px system-ui, sans-serif';
    ctx.strokeStyle = 'rgba(71,85,105,.4)'; ctx.fillStyle = '#94a3b8'; ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]); // MT5-style dashed grid
    for (let i = 0; i <= 5; i++) {
      const v = min + (max - min) * i / 5, yy = y(v);
      ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(plotW, yy); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillText(price(chartData.symbol, v), plotW + 5, yy + 4);
      ctx.setLineDash([4, 4]);
    }
    const vLines = Math.max(2, Math.min(6, Math.floor(plotW / 64)));
    for (let i = 0; i <= vLines; i++) {
      const xx = plotW * i / vLines;
      ctx.beginPath(); ctx.moveTo(xx, 0); ctx.lineTo(xx, plotH + 6); ctx.stroke();
    }
    ctx.setLineDash([]);
    const bodyW = Math.max(1, Math.min(16, step * 0.62));
    candles.forEach((c, i) => {
      const x = xAt(i);
      const up = c.close >= c.open;
      ctx.strokeStyle = up ? '#10c98d' : '#f87171';
      ctx.fillStyle = up ? '#10c98d' : '#f87171';
      ctx.beginPath(); ctx.moveTo(x, y(c.displayHigh ?? c.high)); ctx.lineTo(x, y(c.displayLow ?? c.low)); ctx.stroke();
      const top = y(Math.max(c.open, c.close));
      const height = Math.max(1, Math.abs(y(c.open) - y(c.close)));
      if (c.forming) { // live candle: translucent body + dashed outline
        ctx.globalAlpha = 0.55; ctx.fillRect(x - bodyW / 2, top, bodyW, height); ctx.globalAlpha = 1;
        ctx.setLineDash([3, 2]); ctx.strokeRect(x - bodyW / 2, top, bodyW, height); ctx.setLineDash([]);
      } else ctx.fillRect(x - bodyW / 2, top, bodyW, height);
      if (c.spike) { ctx.fillStyle = '#fbbf24'; ctx.fillText('⚠', x - 5, Math.max(10, y(c.displayHigh ?? c.high) - 3)); ctx.fillStyle = up ? '#10c98d' : '#f87171'; }
    });
    // EMA 20 (toggleable, MT5-style overlay) over all loaded candles.
    if (chartEmaOn && all.length > 5) {
      const k = 2 / 21; let ema = all[0].close; const pts = [];
      all.forEach((c, i) => { ema = i === 0 ? c.close : c.close * k + ema * (1 - k); pts.push(ema); });
      ctx.strokeStyle = '#f43f5e'; ctx.lineWidth = 1.6; ctx.beginPath();
      let started = false;
      for (let i = start; i < end; i++) {
        const yy = y(pts[i]);
        if (yy < -20 || yy > plotH + 26) { started = false; continue; }
        if (!started) { ctx.moveTo(xAt(i - start), yy); started = true; } else ctx.lineTo(xAt(i - start), yy);
      }
      ctx.stroke(); ctx.lineWidth = 1;
    }
    // Bid/last price line across the plot at the live/last price.
    const lastPx = chartData.lastPrice;
    if (Number.isFinite(lastPx) && lastPx >= min && lastPx <= max) {
      const upPx = !candles.length || lastPx >= candles[candles.length-1].open;
      ctx.strokeStyle = upPx ? 'rgba(16,201,141,.75)' : 'rgba(248,113,113,.75)';
      ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(0, y(lastPx)); ctx.lineTo(plotW, y(lastPx)); ctx.stroke();
      ctx.setLineDash([]);
    }
    // Last-price tag on the axis (visible window's last candle when
    // panned back, real last price at the right edge).
    const lastC = candles[candles.length - 1];
    if (lastC) {
      const yy = Math.max(10, Math.min(plotH + 2, y(lastC.close)));
      ctx.fillStyle = lastC.close >= lastC.open ? '#10c98d' : '#f87171';
      ctx.fillRect(plotW + 2, yy - 8, axisW - 2, 16);
      ctx.fillStyle = '#04120a'; ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.fillText(price(chartData.symbol, lastC.close), plotW + 5, yy + 4);
      ctx.font = '11px system-ui, sans-serif';
    }
    // Signal levels: dashed lines + pill tags, vertically de-overlapped
    // so TP1/TP2 (or Entry/SL) tags never sit on top of each other.
    const distLabel = v => {
      const d = a && a.levelDistances; if (!d || !Number.isFinite(a.entry)) return '';
      const dist = Math.abs(v - a.entry);
      const pips = d.pipSize ? ` ${(dist / d.pipSize).toFixed(0)}p` : ` ${(dist / a.entry * 100).toFixed(2)}%`;
      const usd = d.conversionRateApprox ? ` ≈$${(dist * d.contractSize * 0.01 * d.conversionRateApprox).toFixed(2)}` : '';
      return pips + usd;
    };
    const levelTags = levels.map(([label, v, color]) => {
      const inRange = v >= min && v <= max;
      return { label, v, color, inRange, ty: inRange ? y(v) - 10 : (v > max ? 8 : plotH - 8) };
    }).sort((a,b) => a.ty - b.ty);
    for (let i = 1; i < levelTags.length; i++) {
      if (levelTags[i].ty < levelTags[i-1].ty + 17) levelTags[i].ty = levelTags[i-1].ty + 17;
    }
    for (let i = levelTags.length - 2; i >= 0; i--) {
      const maxTy = plotH - 4 - (levelTags.length - 1 - i) * 17;
      if (levelTags[i].ty > maxTy) levelTags[i].ty = maxTy;
    }
    ctx.setLineDash([5, 4]);
    for (const t of levelTags) {
      ctx.strokeStyle = t.color;
      if (t.inRange) { ctx.beginPath(); ctx.moveTo(0, y(t.v)); ctx.lineTo(plotW, y(t.v)); ctx.stroke(); }
    }
    ctx.setLineDash([]);
    ctx.font = 'bold 10px system-ui, sans-serif';
    for (const t of levelTags) {
      const text = (t.inRange ? t.label : `${t.label} ${t.v > max ? '▲' : '▼'} ${price(chartData.symbol, t.v)}`) + (t.label === 'Entry' ? '' : distLabel(t.v));
      const tw = ctx.measureText(text).width + 10;
      ctx.fillStyle = 'rgba(4,18,10,.88)';
      ctx.beginPath(); ctx.roundRect?.(3, t.ty - 1, tw, 15, 4); ctx.fill();
      ctx.strokeStyle = t.color; ctx.stroke();
      ctx.fillStyle = t.color;
      ctx.fillText(text, 8, t.ty + 10);
    }
    ctx.font = '11px system-ui, sans-serif';
    // Crosshair on the selected candle.
    if (chartView.cross !== null && chartView.cross >= start && chartView.cross < end) {
      const c = all[chartView.cross];
      const x = xAt(chartView.cross - start);
      ctx.strokeStyle = 'rgba(226,232,240,.65)'; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, plotH + 6); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, y(c.close)); ctx.lineTo(plotW, y(c.close)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#e2e8f0';
      ctx.beginPath(); ctx.arc(x, y(c.close), 3, 0, Math.PI * 2); ctx.fill();
    }
    // Time axis: as many ticks as fit without overlapping (measured
    // label width + gap), short labels, day shown on first/date change.
    ctx.fillStyle = '#94a3b8';
    const fmtTick = (t, withDay) => new Date(t).toLocaleString('en-GB', { timeZone: 'Africa/Kigali',
      ...(withDay ? { day: '2-digit', month: 'short' } : {}), hour: '2-digit', minute: '2-digit' });
    const sampleW = ctx.measureText('31 Dec, 23:59').width + 14;
    const maxTicks = Math.max(2, Math.min(6, Math.floor(plotW / sampleW)));
    const tickIdx = [];
    for (let i = 0; i < maxTicks; i++) tickIdx.push(Math.round(i * (candles.length - 1) / (maxTicks - 1)));
    let lastRight = -Infinity, prevDay = '';
    tickIdx.forEach((idx, i) => {
      const t = candles[idx].openTime;
      const day = new Date(t).toLocaleDateString('en-GB', { timeZone: 'Africa/Kigali', day: '2-digit', month: 'short' });
      const label = fmtTick(t, i === 0 || day !== prevDay) + (i === tickIdx.length - 1 ? ' CAT' : '');
      prevDay = day;
      const tw = ctx.measureText(label).width;
      const tx = Math.max(0, Math.min(plotW - tw, xAt(idx) - tw / 2));
      if (tx < lastRight + 8 && i !== tickIdx.length - 1) return; // skip, never overlap
      ctx.fillText(label, tx, h - 6);
      lastRight = tx + tw;
    });
    updateChartReadout();
  }
  function chartIndexAt(clientX) {
    const canvas = $('chartCanvas'); if (!canvas || !chartGeom) return null;
    const rect = canvas.getBoundingClientRect();
    const rel = Math.floor((clientX - rect.left) / chartGeom.step);
    return Math.max(chartGeom.start, Math.min(chartGeom.end - 1, chartGeom.start + rel));
  }
  function zoomChart(factor, anchorIndex) {
    if (!chartData) return;
    const n = chartData.candles.length;
    const oldVisible = chartView.visible;
    const end = n - chartView.offset;
    const anchor = anchorIndex !== null && anchorIndex !== undefined
      ? anchorIndex : end - Math.floor(oldVisible / 2);
    const frac = oldVisible ? (anchor - (end - oldVisible)) / oldVisible : 0.5;
    chartView.visible = oldVisible * factor;
    clampChartView();
    const newStart = Math.round(anchor - frac * chartView.visible);
    chartView.offset = n - (newStart + chartView.visible);
    clampChartView();
    scheduleDrawChart();
  }
  function bindChartGestures() {
    const canvas = $('chartCanvas');
    if (!canvas || canvas.dataset.gesturesBound) return;
    canvas.dataset.gesturesBound = '1';
    const pointers = new Map();
    let mode = null; // 'pan' | 'pinch' | 'cross' | 'axis'
    let startYScale = 1, axisTap = false;
    const onAxis = e => { const r = canvas.getBoundingClientRect(); return chartGeom && (e.clientX - r.left) > chartGeom.plotW; };
    let startX = 0, startY = 0, startOffset = 0, startVisible = 0, startDist = 0, pinchAnchor = null;
    let longPressTimer = null, lastTapAt = 0, moved = false;
    const clearLong = () => { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } };
    canvas.addEventListener('pointerdown', e => {
      if (!chartData) return;
      canvas.setPointerCapture?.(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = false;
      if (pointers.size === 2) {
        clearLong(); mode = 'pinch';
        const [p1, p2] = [...pointers.values()];
        startDist = Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1;
        startVisible = chartView.visible;
        pinchAnchor = chartIndexAt((p1.x + p2.x) / 2);
      } else if (pointers.size === 1) {
        axisTap = onAxis(e);
        mode = axisTap ? 'axis' : 'pan'; startX = e.clientX; startY = e.clientY; startOffset = chartView.offset; startYScale = chartView.yScale || 1;
        clearLong();
        longPressTimer = setTimeout(() => {
          if (mode === 'pan' && !moved) {
            mode = 'cross';
            chartView.cross = chartIndexAt(startX);
            if (navigator.vibrate) navigator.vibrate(10);
            scheduleDrawChart();
          }
        }, 350);
      }
      e.preventDefault();
    });
    canvas.addEventListener('pointermove', e => {
      if (!chartData) return;
      if (e.pointerType === 'mouse' && pointers.size === 0) {
        canvas.style.cursor = onAxis(e) ? 'ns-resize' : '';
        // Desktop hover crosshair, MT5-style.
        chartView.cross = chartIndexAt(e.clientX);
        scheduleDrawChart();
        return;
      }
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (mode === 'pinch' && pointers.size === 2) {
        const [p1, p2] = [...pointers.values()];
        const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1;
        chartView.visible = startVisible * (startDist / dist);
        clampChartView();
        if (pinchAnchor !== null) {
          const n = chartData.candles.length;
          const rect = canvas.getBoundingClientRect();
          const frac = chartGeom && chartGeom.plotW
            ? Math.max(0, Math.min(1, ((p1.x + p2.x) / 2 - rect.left) / chartGeom.plotW)) : 0.5;
          const newStart = Math.round(pinchAnchor - frac * chartView.visible);
          chartView.offset = n - (newStart + chartView.visible);
          clampChartView();
        }
        moved = true; scheduleDrawChart();
      } else if (mode === 'axis') {
        const dy = e.clientY - startY;
        if (Math.abs(dy) > 4) { moved = true; clearLong(); }
        // Drag up = candles stretch taller, drag down = compress (MT5).
        chartView.yScale = Math.max(0.25, Math.min(6, startYScale * Math.exp(-dy / 140)));
        scheduleDrawChart();
      } else if (mode === 'cross') {
        chartView.cross = chartIndexAt(e.clientX);
        moved = true; scheduleDrawChart();
      } else if (mode === 'pan') {
        const dx = e.clientX - startX;
        if (Math.abs(dx) > 6 || Math.abs(e.clientY - startY) > 6) { moved = true; clearLong(); }
        if (moved && chartGeom && chartGeom.step > 0) {
          // Drag right = older history (offset grows), drag left = newer.
          chartView.offset = startOffset + Math.round(dx / chartGeom.step);
          clampChartView(); scheduleDrawChart();
        }
      }
      e.preventDefault();
    });
    const endPointer = e => {
      clearLong();
      const wasMode = mode;
      pointers.delete(e.pointerId);
      if (pointers.size === 0) {
        mode = null;
        if ((wasMode === 'pan' || wasMode === 'axis') && !moved && e.pointerType !== 'mouse') {
          const now = Date.now();
          if (now - lastTapAt < 320) {
            if (axisTap) chartView.yScale = 1; else chartResetView();
            scheduleDrawChart(); lastTapAt = 0;
          }
          else {
            lastTapAt = now;
            chartView.cross = chartIndexAt(e.clientX);
            scheduleDrawChart();
          }
        }
      } else if (pointers.size === 1) {
        mode = 'pan';
        const [p] = [...pointers.values()];
        startX = p.x; startY = p.y; startOffset = chartView.offset;
      }
    };
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);
    canvas.addEventListener('dblclick', e => { e.preventDefault(); if (onAxis(e)) chartView.yScale = 1; else chartResetView(); scheduleDrawChart(); });
    canvas.addEventListener('wheel', e => {
      if (!chartData) return;
      e.preventDefault();
      zoomChart(e.deltaY > 0 ? 1.18 : 1 / 1.18, chartIndexAt(e.clientX));
    }, { passive: false });
    canvas.addEventListener('mouseleave', () => {
      if (pointers.size === 0 && chartView.cross !== null) { chartView.cross = null; scheduleDrawChart(); }
    });
  }
  function setChartFullscreen(on) {
    const card = $('homeChart'); if (!card) return;
    card.classList.toggle('chartFullscreen', on);
    document.body.classList.toggle('chart-fullscreen-open', on);
    const btn = $('chartExpand');
    if (btn) { btn.innerHTML = window.FWIcon(on ? 'close' : 'expand'); btn.setAttribute('aria-label', on ? 'Close full screen chart' : 'Expand chart full screen'); }
    if (on && card.requestFullscreen) card.requestFullscreen().catch(() => {});
    if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    requestAnimationFrame(() => drawChart());
  }
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) {
      const card = $('homeChart');
      if (card && card.classList.contains('chartFullscreen')) setChartFullscreen(false);
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') setChartFullscreen(false);
  });
  function stopChartLive() {
    if (chartRefreshTimer) { clearInterval(chartRefreshTimer); chartRefreshTimer = null; }
    if (chartCountdownTimer) { clearInterval(chartCountdownTimer); chartCountdownTimer = null; }
    const live = $('chartLive'); if (live) { live.hidden = true; live.innerHTML = ''; }
  }
  // Market status pill: green pulsing LIVE only when the market is
  // really open with a forming candle; grey/red pause + next open
  // when closed. A 30s recheck flips it automatically at the open
  // (and at the close) with no reload.
  function renderMarketPill() {
    const pill = $('chartLive'); if (!pill || !chartData) return;
    pill.hidden = false;
    if (chartData.live) {
      pill.className = 'chartLive marketPill isLive';
      pill.innerHTML = '<span class="liveDot"></span>LIVE <span id="chartCountdown"></span>';
    } else if (!chartData.marketOpen) {
      pill.className = 'chartLive marketPill isClosed';
      const next = chartData.marketState && chartData.marketState.nextOpenAt;
      pill.innerHTML = window.FWIcon('pause', { size: 14 }) + '<span>Market Closed'
        + (next ? ' · opens ' + kigali(next) : '') + '</span>';
    } else {
      pill.className = 'chartLive marketPill isStale';
      pill.innerHTML = window.FWIcon('clock', { size: 14 }) + '<span>Delayed data</span>';
    }
  }
  function startChartLive() {
    if (chartRefreshTimer) { clearInterval(chartRefreshTimer); chartRefreshTimer = null; }
    if (chartCountdownTimer) { clearInterval(chartCountdownTimer); chartCountdownTimer = null; }
    if (!chartData) { stopChartLive(); return; }
    renderMarketPill();
    const tickCountdown = () => {
      const el = $('chartCountdown'); if (!el || !chartData) return;
      const left = chartData.candleCloseAt ? Math.max(0, chartData.candleCloseAt - Date.now()) : 0;
      const sec = Math.ceil(left / 1000);
      el.textContent = '· closes ' + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
    };
    if (chartData.live) { tickCountdown(); chartCountdownTimer = setInterval(tickCountdown, 1000); }
    // Open: live refresh. Closed: quiet 30s recheck so the pill (and
    // chart) flips to LIVE by itself when the market reopens.
    const every = chartData.live && chartData.refreshMs ? chartData.refreshMs : 30000;
    chartRefreshTimer = setInterval(() => {
      if (document.hidden || chartLoading) return; // no quota burn in background
      loadChart(true);
    }, every);
  }
  async function loadChart(silent) {
    const meta = $('chartMeta');
    document.querySelectorAll('.tfBtn').forEach(b => b.classList.toggle('active', b.dataset.tf === chartTf));
    const emaBtn = $('chartEma');
    if (emaBtn) { emaBtn.classList.toggle('active', chartEmaOn); emaBtn.setAttribute('aria-pressed', String(chartEmaOn)); }
    if (meta && !silent) meta.textContent = 'Loading chart…';
    chartLoading = true;
    try {
      const r = await fetch('/api/chart?symbol=' + encodeURIComponent(chartPair) + '&timeframe=' + chartTf);
      const d = await r.json().catch(() => null);
      if (d && Array.isArray(d.pairs) && d.pairs.length) {
        $('pairChips').innerHTML = d.pairs.map(p =>
          `<button type="button" class="pairChip${p === chartPair ? ' active' : ''}" data-pair="${esc(p)}">${flagsOf(p)} ${esc(p)}</button>`).join('');
      }
      if (!r.ok || !d || !d.available || !d.candles || !d.candles.length) {
        chartData = null; stopChartLive();
        const canvas = $('chartCanvas');
        if (canvas) { const ctx = canvas.getContext('2d'); ctx && ctx.clearRect(0, 0, canvas.width, canvas.height); }
        $('chartPair').textContent = chartPair + ' · ' + chartTf;
        $('chartPrice').textContent = ''; $('chartChange').textContent = '';
        if (meta) meta.textContent = 'Chart unavailable right now — no data is invented. Try another pair or later.';
        return;
      }
      const prevLen = chartData && chartData.candles ? chartData.candles.length : 0;
      const prevView = { ...chartView };
      chartData = d;
      if (silent && prevLen) {
        // Keep the user's zoom/pan; shift offset if a new candle landed
        // so a panned-back window stays on the same history.
        chartView = prevView;
        if (chartView.offset > 0) chartView.offset += Math.max(0, d.candles.length - prevLen);
        clampChartView();
      } else chartResetView();
      $('chartPair').textContent = d.symbol + ' · ' + d.timeframe;
      $('chartPrice').textContent = price(d.symbol, d.lastPrice);
      const ch = d.changePct;
      $('chartChange').textContent = ch === null || ch === undefined ? '' : (ch >= 0 ? '▲ +' : '▼ ') + ch.toFixed(2) + '%';
      $('chartChange').style.color = ch >= 0 ? 'var(--green)' : 'var(--red, #f87171)';
      const last = d.candles[d.candles.length - 1];
      const when = new Date(last.closeTime).toLocaleString('en-GB', { timeZone: 'Africa/Kigali', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' CAT';
      const stale = d.live
        ? 'LIVE — forming candle updates ' + (d.refreshMs <= 10000 ? 'every ~10s' : 'every ~60s') + '.'
        : !d.marketOpen
        ? ((d.marketState && d.marketState.label) || 'Market closed')
          + ' — last real candle ' + when + ' (before the close; holiday ticks are not shown).'
          + (d.marketState && d.marketState.nextOpenAt ? ' Next open ' + kigali(d.marketState.nextOpenAt) + '.' : '')
        : d.freshness && d.freshness.stale ? 'Stale — last completed candle ' + when + '.' : 'Last completed candle ' + when + '.';
      const sig = d.activeSignal ? ` Active ${d.activeSignal.direction} levels shown.` : '';
      if (meta) meta.textContent = stale + sig + ' Signals use H1/H4 (completed candles) — chart timeframe/live candle does not change them.';
      bindChartGestures();
      drawChart();
      startChartLive();
    } catch {
      if (meta && !silent) meta.textContent = 'Chart unavailable right now — no data is invented.';
    } finally { chartLoading = false; }
  }
  document.addEventListener('click', e => {
    if (e.target.closest('#chartEma')) {
      chartEmaOn = !chartEmaOn; prefs.chartEma = chartEmaOn; savePrefs();
      const b = $('chartEma'); if (b) { b.classList.toggle('active', chartEmaOn); b.setAttribute('aria-pressed', String(chartEmaOn)); }
      scheduleDrawChart(); return;
    }
    if (e.target.closest('#chartZoomIn')) { zoomChart(1 / 1.4); return; }
    if (e.target.closest('#chartZoomOut')) { zoomChart(1.4); return; }
    if (e.target.closest('#chartReset')) { chartResetView(); scheduleDrawChart(); return; }
    if (e.target.closest('#chartExpand')) {
      const card = $('homeChart');
      setChartFullscreen(!(card && card.classList.contains('chartFullscreen')));
      return;
    }
    const chip = e.target.closest('[data-pair]');
    if (chip) {
      if (!gated({ tab: 'markets' })) return;
      chartPair = chip.dataset.pair; prefs.chartPair = chartPair; savePrefs(); loadChart(); return;
    }
    const tf = e.target.closest('.tfBtn');
    if (tf) {
      if (!gated({ tab: 'markets' })) return;
      chartTf = tf.dataset.tf; prefs.chartTf = chartTf; savePrefs(); loadChart();
    }
  });
  let chartResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(chartResizeTimer);
    chartResizeTimer = setTimeout(drawChart, 120);
  });
  document.addEventListener('signals:login', loadChart);
  document.addEventListener('signals:logout', () => {
    chartData = null; stopChartLive();
    setChartFullscreen(false);
    const chips = $('pairChips'); if (chips) chips.innerHTML = '';
    const meta = $('chartMeta'); if (meta) meta.textContent = '';
    const ro = $('chartReadout'); if (ro) ro.textContent = '';
    const canvas = $('chartCanvas');
    if (canvas) { const ctx = canvas.getContext('2d'); ctx && ctx.clearRect(0, 0, canvas.width, canvas.height); }
  });

  // Auth wall: home signal cards load only after login; logout clears
  // the cache and rendered cards so nothing leaks on the landing.
  document.addEventListener('signals:login', loadHome);
  document.addEventListener('signals:logout', () => {
    historyCache = [];
    favs.clear();
    const latest = $('homeLatest'); if (latest) latest.innerHTML = '';
    const stats = $('homeStats'); if (stats) stats.innerHTML = '';
    toggleDrawer(false);
    const tv = $('toolView'); if (tv) tv.classList.add('hidden');
    document.body.classList.remove('tool-open');
  });
  document.addEventListener('click', e => {
    const fav = e.target.closest('[data-fav]');
    if (fav) { e.stopPropagation(); if (!gated({ tab: 'markets' })) return; const id = fav.dataset.fav;
      favs.has(id) ? favs.delete(id) : favs.add(id);
      localStorage.setItem('signalsFavs', JSON.stringify([...favs])); fav.innerHTML = window.FWIcon('star', { filled: favs.has(id) }); return; }
    const sh = e.target.closest('[data-share]');
    if (sh) { e.stopPropagation(); if (!gated({ tab: 'markets' })) return; const s = historyCache.find(x => (x.id || x.symbol) === sh.dataset.share); if (s) shareSignal(s); }
  });

  // ---- Signal detail: TP checklist (2 real targets), share, favorite ----
  const detail = $('marketDetail');
  if (detail) new MutationObserver(() => {
    if (detail.classList.contains('hidden') || detail.querySelector('.tpChecklist')) return;
    const title = $('detailTitle'); if (!title) return;
    const sym = title.textContent.trim();
    const s = historyCache.find(x => x.symbol === sym && x.status === 'active')
      || historyCache.find(x => x.symbol === sym);
    if (!s) return;
    const row = (label, val, hit, at) => `<div class="tpRow"><span class="tpDot ${hit ? 'hit' : ''}">${hit ? '✓' : '○'}</span>
      <span><strong>${label}</strong><br><small class="muted">${hit ? 'Hit ' + kigali(at) : 'Remaining target'}</small></span>
      <b>${price(sym, val)}</b></div>`;
    const trail = Number(s.trailingStop ?? s.stopLoss), entry = Number(s.entry);
    const breakeven = Number.isFinite(trail) && Number.isFinite(entry)
      && (s.direction === 'BUY' ? trail >= entry : trail <= entry) && s.status === 'active';
    const ld = s.levelDistances || {};
    const distTxt = d => !d ? '' : (d.pips !== null && d.pips !== undefined
      ? `${d.pips} pips` : `${d.pct}%`) + (d.usdAt001Lot !== null && d.usdAt001Lot !== undefined
      ? ` · ≈$${Number(d.usdAt001Lot).toFixed(2)} at ${ld.unitLabel || '0.01 lot'}` : '');
    const box = document.createElement('div');
    box.className = 'tpChecklist';
    box.innerHTML = `<h3>Targets</h3>
      ${row('TP 1 — 1st Target' + (distTxt(ld.takeProfit1) ? ' · ' + distTxt(ld.takeProfit1) : ''), s.takeProfit1, !!s.tp1HitAt, s.tp1HitAt)}
      ${row('TP 2 — Final Target' + (distTxt(ld.takeProfit2) ? ' · ' + distTxt(ld.takeProfit2) : ''), s.takeProfit2, !!s.tp2HitAt, s.tp2HitAt)}
      ${row('Stop Loss' + (distTxt(ld.stopLoss) ? ' · ' + distTxt(ld.stopLoss) : ''), s.initialStopLoss ?? s.stopLoss, false)}
      <div class="acctSizer"><h3>Your account size (risk 1%)</h3>
      <p class="muted">SL/TP distance follows volatility — your account changes the <strong>lot size</strong>, not the SL. A tighter SL is hit more often.</p>
      <div class="acctBtns">${[5,10,100,1000].map(v => `<button type="button" class="secondary acctBtn" data-acct="${v}">$${v}</button>`).join('')}
      <input type="number" min="1" inputmode="decimal" placeholder="Custom $" id="acctCustom" aria-label="Custom account size in dollars">
      <button type="button" class="secondary" id="acctCustomGo">Check</button></div>
      <p class="acctOut" id="acctOut" aria-live="polite">Tap your account size to see the suggested lot — or SKIP if 0.01 lot already risks too much.</p></div>
      ${breakeven ? row('Move SL to entry (trailing)', trail, true, s.lastMonitoredAt) : ''}
      <div class="row"><button type="button" id="detailShare" aria-label="Share" title="Share">${window.FWIcon('share')} Share</button>
      <button type="button" class="secondary" id="detailFav">${window.FWIcon('star', { filled: favs.has(s.id || s.symbol) })} ${favs.has(s.id || s.symbol) ? 'Saved' : 'Save'}</button></div>`;
    const slot = detail.querySelector('#detailChecklistSlot');
    if (slot) slot.appendChild(box); else detail.appendChild(box);
    const runAcct = async balance => {
      const out = box.querySelector('#acctOut'); if (!out) return;
      if (!(balance > 0)) { out.textContent = 'Enter an account size above $0.'; return; }
      out.textContent = 'Checking…';
      try {
        const r = await fetch('/api/tools/small-account-guard', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ balance, riskPct: 1, signalId: s.id,
            conversionRate: ld.conversionRateApprox || undefined }) });
        const d = await r.json(); const row0 = d.rows && d.rows[0];
        if (!r.ok || !row0) { out.textContent = d.error || 'Could not check — try again.'; return; }
        out.innerHTML = row0.verdict === 'OK'
          ? (row0.suggestedLots !== undefined
            ? `<strong>$${balance}: use ${row0.suggestedLots} lot</strong> — risks ≈$${row0.riskUsd} (${row0.riskPctOfBalance}%) if SL hits. TP1 ≈$${ld.takeProfit1 && ld.takeProfit1.usdAt001Lot !== null ? (ld.takeProfit1.usdAt001Lot * row0.suggestedLots / 0.01).toFixed(2) : '—'}.`
            : `<strong>$${balance}: buy ≈$${row0.notionalUsd} worth</strong> (fractional, no leverage) — risks ≈$${row0.riskUsd} if SL hits.`)
          : `<strong>$${balance}: SKIP this signal.</strong> ${esc(row0.reason || '')} A cent account or demo keeps the same SL with a smaller lot.`;
      } catch { out.textContent = 'Could not check — try again.'; }
    };
    box.querySelectorAll('.acctBtn').forEach(b => { b.onclick = () => runAcct(Number(b.dataset.acct)); });
    const cg = box.querySelector('#acctCustomGo');
    if (cg) cg.onclick = () => runAcct(Number(box.querySelector('#acctCustom')?.value));
    box.querySelector('#detailShare').onclick = () => { if (gated({ symbol: sym, tab: 'markets' })) shareSignal(s); };
    box.querySelector('#detailFav').onclick = ev => {
      const id = s.id || s.symbol; favs.has(id) ? favs.delete(id) : favs.add(id);
      localStorage.setItem('signalsFavs', JSON.stringify([...favs]));
      ev.target.innerHTML = window.FWIcon('star', { filled: favs.has(id) }) + ' ' + (favs.has(id) ? 'Saved' : 'Save');
    };
  }).observe(detail, { childList: true });

  // ---- News: calendar + insights, honest about no news feed ----
  const newsPanel = $('panel-calendar');
  if (newsPanel) {
    const note = document.createElement('section');
    note.className = 'card';
    note.innerHTML = `<h2>${window.FWIcon('news')} News & Calendar</h2><p class="muted">Official economic calendar + market summary generated from our own scans.
      We do not scrape or invent news headlines; forecast/actual values are licensed data and are never fabricated.</p>`;
    newsPanel.prepend(note);
    for (const id of ['dailySummarySection', 'weeklyOutlookSection', 'educationSection']) {
      const el = $(id); if (el) newsPanel.appendChild(el);
    }
  }

  // ---- Tools grid + calculators + sessions + currency strength ----
  const toolsPanel = $('panel-more');
  if (toolsPanel) {
    const grid = document.createElement('section');
    grid.className = 'card'; grid.id = 'toolsGridSection';
    const TOOL_DEFS = [['pipCalc', 'calc', 'Pip Calculator', 'Calculate pips in seconds'], ['lotCalc', 'ruler', 'Lot Size Calculator', 'Lot size based on risk'],
      ['riskCalc', 'shield', 'Risk Calculator', 'Calculate your risk amount'], ['sessionsTool', 'clock', 'Trading Sessions', 'Session times (Kigali)'],
      ['calendarTool', 'calendar', 'Economic Calendar', 'Track important events'], ['strengthTool', 'gauge', 'Currency Strength', 'Derived from scan bias']];
    grid.innerHTML = `<h2>${window.FWIcon('tools')} Tools</h2><div class="toolsGrid">
      ${TOOL_DEFS.map(([id, icon, t, d]) => `<button type="button" class="toolCard" data-tool="${id}"><span class="toolIcon">${window.FWIcon(icon, { size: 26 })}</span><strong>${t}</strong><small>${d}</small></button>`).join('')}
      </div>`;
    toolsPanel.prepend(grid);

    // Each tool opens its OWN full-screen view (sessions/strength as a
    // bottom sheet) replacing the grid — never appended below it, so
    // there is no scroll-hunting. Back returns to Tools.
    const toolView = document.createElement('div');
    toolView.id = 'toolView'; toolView.className = 'toolView hidden';
    toolView.setAttribute('role', 'dialog'); toolView.setAttribute('aria-modal', 'true');
    toolView.innerHTML = `<div class="toolSheet">
      <div class="toolHead"><button type="button" class="secondary backBtn" id="toolBack">${window.FWIcon('back')}<span>Back</span></button>
      <h2 id="toolTitle" tabindex="-1">Tool</h2></div>
      <div id="toolBody"></div></div>`;
    document.body.appendChild(toolView);
    const body = toolView.querySelector('#toolBody');
    const num = id => Number($(id) && $(id).value);
    const field = (label, control) => `<label class="field"><span>${label}</span>${control}</label>`;
    const resultCard = (label, id) => `<div class="resultCard"><span>${label}</span><p id="${id}" class="toolOut">—</p></div>`;
    let openToolName = null;
    function closeTool() {
      toolView.classList.add('hidden');
      document.body.classList.remove('tool-open');
      const card = grid.querySelector(`[data-tool="${openToolName}"]`);
      openToolName = null;
      const btn = document.querySelector('.tabBtn[data-tab="more"]');
      if (btn) btn.click();
      if (card) card.focus({ preventScroll: true });
    }
    toolView.querySelector('#toolBack').onclick = closeTool;
    toolView.addEventListener('click', e => { if (e.target === toolView) closeTool(); });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !toolView.classList.contains('hidden')) closeTool();
    });
    function openTool(name) {
      if (!gated({ tab: 'more', tool: name })) return;
      if (name === 'calendarTool') { openScreenLater('calendar'); return; }
      remember({ tab: 'more', tool: name });
      openToolName = name;
      const def = TOOL_DEFS.find(d => d[0] === name);
      toolView.querySelector('#toolTitle').textContent = def ? def[2] : 'Tool';
      toolView.classList.toggle('sheet', name === 'sessionsTool' || name === 'strengthTool');
      toolView.classList.remove('hidden');
      document.body.classList.add('tool-open');
      body.innerHTML = '';
      tools[name]();
      toolView.querySelector('#toolTitle').focus({ preventScroll: true });
      toolView.scrollTop = 0;
    }
    // After login (or session-expiry re-login), reopen the exact tool.
    document.addEventListener('signals:pending-intent', e => {
      const intent = e.detail || {};
      if (intent.tool) openTool(intent.tool);
      else if (intent.screen) openScreenLater(intent.screen);
      else if (intent.section && !(window.SignalsScreens && window.SignalsScreens.openSection(intent.section))) {
        const el = $(intent.section);
        if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
      }
    });
    const tools = {
      pipCalc() {
        body.innerHTML = `<div class="toolForm">
          ${field('Currency Pair', '<select id="pPair"><option>EUR/USD</option><option>GBP/USD</option><option>USD/JPY</option><option>XAU/USD</option><option>BTC/USD</option></select>')}
          ${field('Lot Size', '<input id="pLots" type="number" step="any" value="0.10">')}
          ${field('Number of Pips', '<input id="pPips" type="number" step="any" value="12">')}
          <button type="button" class="toolGo" id="pGo">Calculate</button>
          ${resultCard('Pip Value', 'pOut')}
          <p class="muted">Estimate for USD-quoted pairs / gold (1 lot = 100,000 units, gold 100 oz). Your broker contract may differ.</p></div>`;
        $('pGo').onclick = () => {
          const pair = $('pPair').value, lots = num('pLots'), pips = num('pPips');
          const pipSize = pair.includes('JPY') ? 0.01 : pair.includes('XAU') ? 0.1 : pair.includes('BTC') ? 1 : 0.0001;
          const units = pair.includes('XAU') ? 100 : pair.includes('BTC') ? 1 : 100000;
          const perPip = pipSize * units * lots;
          $('pOut').textContent = `$${perPip.toFixed(2)} per pip · ${pips} pips ≈ $${(perPip * pips).toFixed(2)}`;
        };
      },
      lotCalc() {
        body.innerHTML = `<div class="toolForm">
          ${field('Account Balance (USD)', '<input id="lBal" type="number" step="any" value="5000">')}
          ${field('Risk (%)', '<input id="lRisk" type="number" step="any" value="1">')}
          ${field('Stop Loss (Pips)', '<input id="lSl" type="number" step="any" value="20">')}
          ${field('Pip Value per Lot (USD)', '<input id="lPipVal" type="number" step="any" value="10">')}
          <button type="button" class="toolGo" id="lGo">Calculate</button>
          ${resultCard('Recommended Lot Size', 'lOut')}
          <p class="muted">Arithmetic, not advice. If the result is below your broker minimum lot, SKIP the trade.</p></div>`;
        $('lGo').onclick = () => {
          const riskUsd = num('lBal') * num('lRisk') / 100;
          const lots = riskUsd / (num('lSl') * num('lPipVal'));
          $('lOut').textContent = Number.isFinite(lots) && lots > 0
            ? `${lots.toFixed(2)} Lots (risk $${riskUsd.toFixed(2)})` : 'Check your numbers.';
        };
      },
      riskCalc() {
        body.innerHTML = `<div class="toolForm">
          ${field('Account Balance (USD)', '<input id="rBal" type="number" step="any" value="100">')}
          ${field('Risk (%)', '<input id="rPct" type="number" step="any" value="1" max="2">')}
          <button type="button" class="toolGo" id="rGo">Calculate</button>
          ${resultCard('Risk Amount', 'rOut')}
          <p class="muted">Keep risk ≤1–2% per trade. No sizing rule makes a signal unable to lose.</p></div>`;
        $('rGo').onclick = () => {
          const pct = Math.min(num('rPct'), 2), amt = num('rBal') * pct / 100;
          $('rOut').textContent = `$${amt.toFixed(2)} (${pct}% of $${num('rBal')}) · daily stop (3%) $${(num('rBal') * 0.03).toFixed(2)}`;
        };
      },
      async sessionsTool() {
        body.innerHTML = '<p class="muted">Loading…</p>';
        try {
          const ses = await (await fetch('/api/sessions')).json();
          body.innerHTML = `<p class="muted">Kigali time, DST-correct</p>` +
            ses.sessions.map(s => `<div class="tpRow"><span class="tpDot ${s.active ? 'hit' : ''}"></span>
              <span><strong>${esc(s.name)}</strong></span>
              <span>${new Date(s.openUtc).toLocaleTimeString('en-GB', { timeZone: 'Africa/Kigali', hour: '2-digit', minute: '2-digit' })} – ${new Date(s.closeUtc).toLocaleTimeString('en-GB', { timeZone: 'Africa/Kigali', hour: '2-digit', minute: '2-digit' })} CAT</span>
              ${s.active ? '<span class="badge buy">OPEN</span>' : ''}</div>`).join('');
        } catch { body.innerHTML = '<p class="muted">Sessions unavailable right now.</p>'; }
      },
      async strengthTool() {
        body.innerHTML = '<p class="muted">Loading…</p>';
        try {
          const d = await (await fetch('/api/insights')).json();
          const score = {};
          const add = (sym, v) => { const [a, b] = String(sym).replace('USDT', '/USD').split('/');
            if (a) score[a] = (score[a] || 0) + v; if (b) score[b] = (score[b] || 0) - v; };
          (d.weeklyOutlook.bullish || []).forEach(r => add(r.symbol, 1));
          (d.weeklyOutlook.bearish || []).forEach(r => add(r.symbol, -1));
          const rows = Object.entries(score).sort((x, y) => y[1] - x[1]);
          body.innerHTML = (rows.length ? rows.map(([c, v]) => {
            const pct = Math.max(5, Math.min(95, 50 + v * 12));
            const col = pct >= 60 ? 'var(--green)' : pct <= 40 ? 'var(--red)' : 'var(--amber)';
            return `<div class="strengthRow"><strong>${esc(c)}</strong><span class="meter"><i style="width:${pct}%;background:${col}"></i></span><b style="color:${col}">${Math.round(pct)}</b></div>`;
          }).join('') : '<p class="muted">No scan bias yet.</p>')
            + '<p class="muted">Derived from our latest scan bias (bullish/bearish counts) — an observation, not a real-time strength feed and not a signal.</p>';
        } catch { body.innerHTML = '<p class="muted">Unavailable right now.</p>'; }
      },
    };
    grid.addEventListener('click', e => {
      const b = e.target.closest('[data-tool]'); if (!b) return;
      openTool(b.dataset.tool);
    });

    // ---- Settings + About (honest premium stays in premiumSection) ----
    const settings = document.createElement('section');
    settings.className = 'card'; settings.id = 'settingsSection';
    settings.innerHTML = `<h2>${window.FWIcon('gear')} Settings</h2>
      <p class="muted">NOTIFICATIONS</p>
      <label class="settingRow"><span><strong>Push Notifications</strong><br><small class="muted">Signal alerts on this device, even when the app is closed</small></span>
        <input type="checkbox" id="pushToggle"></label>
      <p class="muted" id="pushState">Checking push status…</p>
      ${[['pushNewSignals', 'New signals', 'When a new BUY/SELL signal opens'],
         ['pushTpUpdates', 'TP1 / TP2 updates', 'When a target is reached'],
         ['pushSlExpired', 'SL / expired updates', 'When a signal closes by stop or time']]
        .map(([k, t, d]) => `<label class="settingRow"><span><strong>${t}</strong><br><small class="muted">${d}</small></span>
          <input type="checkbox" data-push-cat="${k}" checked></label>`).join('')}
      <button type="button" class="secondary" id="pushTestBtn">Send test notification</button>
      ${[['sound', 'Notification Sound', 'Play sound for new signals'],
         ['vibration', 'Vibration', 'Vibrate on new alerts']]
        .map(([k, t, d]) => `<label class="settingRow"><span><strong>${t}</strong><br><small class="muted">${d}</small></span>
          <input type="checkbox" data-pref="${k}" ${prefs[k] ? 'checked' : ''}></label>`).join('')}
      <p class="muted">PREFERENCES</p>
      <label class="settingRow"><span><strong>Language</strong><br><small class="muted">English only</small></span>
        <select id="langSel" aria-label="Language"><option value="en" selected>English</option></select></label>
      <p class="muted">ACCOUNT</p>
      <button type="button" class="secondary" data-drawer-link="privacySection">Privacy & Policies</button>
      <p class="muted">APP</p>
      <button type="button" class="secondary" id="installAppBtn">Install app (phone / laptop)</button>
      <p class="muted" id="installState">Install ForexWise on this device for full-screen use and signal notifications.</p>`;
    toolsPanel.appendChild(settings);
    const langSel = settings.querySelector('#langSel');
    // English only: clear any saved non-English preference and restore
    // English labels everywhere.
    prefs.lang = 'en'; savePrefs();
    document.documentElement.lang = 'en';
    document.querySelectorAll('.tabBtn').forEach(b => {
      if (NAV[b.dataset.tab]) b.innerHTML = window.FWIcon(NAV[b.dataset.tab][0]) + '<span>' + NAV[b.dataset.tab][1] + '</span>';
    });
    langSel.onchange = () => { langSel.value = 'en'; prefs.lang = 'en'; savePrefs(); };
    // Real Web Push: server VAPID config + this device's subscription are
    // the truth (not a local checkbox). Unconfigured server = honest note.
    const pushToggle = settings.querySelector('#pushToggle');
    const pushState = settings.querySelector('#pushState');
    const urlB64ToUint8 = b64 => {
      const pad = '='.repeat((4 - b64.length % 4) % 4);
      const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
      return Uint8Array.from(raw, c => c.charCodeAt(0));
    };
    const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    async function refreshPushState() {
      if (!pushSupported) {
        pushToggle.checked = false; pushToggle.disabled = true;
        pushState.textContent = 'Push not supported in this browser — Telegram alerts still work.';
        return null;
      }
      try {
        const cfg = await (await fetch('/api/push/config')).json();
        if (!cfg.configured) {
          pushToggle.checked = false; pushToggle.disabled = true;
          pushState.textContent = cfg.note || 'Push is not configured on the server yet.';
          return cfg;
        }
        pushToggle.disabled = false;
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        pushToggle.checked = Boolean(sub) && Notification.permission === 'granted';
        pushState.textContent = pushToggle.checked
          ? 'Push is ON for this device (' + cfg.subscriptionCount + ' device(s) on your account).'
          : 'Push is OFF for this device. Turn it on to get signal alerts here.';
        return cfg;
      } catch {
        pushState.textContent = 'Could not check push status (offline or logged out).';
        return null;
      }
    }
    refreshPushState();
    // Category preferences live on the server (respected when sending).
    fetch('/api/tools/preferences').then(r => r.ok ? r.json() : null).then(data => {
      if (!data || !data.preferences) return;
      settings.querySelectorAll('[data-push-cat]').forEach(box => {
        box.checked = data.preferences[box.dataset.pushCat] !== false;
      });
    }).catch(() => {});
    pushToggle.addEventListener('change', async () => {
      pushToggle.disabled = true;
      try {
        const reg = await navigator.serviceWorker.ready;
        if (pushToggle.checked) {
          const cfg = await (await fetch('/api/push/config')).json();
          if (!cfg.configured) { pushState.textContent = cfg.note; pushToggle.checked = false; return; }
          const perm = await Notification.requestPermission().catch(() => 'denied');
          if (perm !== 'granted') {
            pushState.textContent = 'Push permission: ' + perm + ' — enable notifications for this site in browser settings.';
            pushToggle.checked = false; return;
          }
          const sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlB64ToUint8(cfg.publicKey),
          });
          const res = await fetch('/api/push/subscribe', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ subscription: sub.toJSON() }),
          });
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Subscribe failed.');
          pushState.textContent = 'Push is ON for this device. Tap “Send test notification” to verify.';
        } else {
          const sub = await reg.pushManager.getSubscription();
          if (sub) {
            await fetch('/api/push/unsubscribe', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ endpoint: sub.endpoint }),
            }).catch(() => {});
            await sub.unsubscribe().catch(() => {});
          }
          pushState.textContent = 'Push is OFF for this device.';
        }
      } catch (err) {
        pushState.textContent = 'Push change failed: ' + err.message;
      } finally {
        pushToggle.disabled = false;
        refreshPushState();
      }
    });
    settings.querySelector('#pushTestBtn').onclick = async () => {
      try {
        const res = await fetch('/api/push/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { pushState.textContent = data.error || 'Test failed.'; return; }
        pushState.textContent = 'Test sent to ' + data.sent + ' device(s) — check your notifications.';
        // Local copy right away so the user sees feedback even if the
        // push service is slow; same tag as the real push, so the
        // service worker dedupes instead of alerting twice.
        try {
          if ('serviceWorker' in navigator && 'Notification' in window && Notification.permission === 'granted') {
            const reg = await navigator.serviceWorker.ready;
            await reg.showNotification(data.title || 'ForexWise Signals — test', {
              body: data.body || 'SYSTEM TEST — NOT A TRADING SIGNAL. Push notifications work on this device.',
              icon: '/icon-192.png', badge: '/badge-96.png',
              tag: data.tag || ('forexwise-test-' + Date.now()),
              renotify: true, silent: false, vibrate: [200, 100, 200],
              data: { url: '/', kind: 'test-local-copy' },
            });
          }
        } catch { /* local copy is feedback only */ }
      } catch { pushState.textContent = 'Test failed (offline?).'; }
    };
    settings.addEventListener('change', async e => {
      const cat = e.target.closest('[data-push-cat]');
      if (cat) {
        await fetch('/api/tools/preferences', {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ [cat.dataset.pushCat]: cat.checked }),
        }).catch(() => {});
        return;
      }
      const box = e.target.closest('[data-pref]'); if (!box) return;
      prefs[box.dataset.pref] = box.checked; savePrefs();
      if (box.dataset.pref === 'vibration' && box.checked && navigator.vibrate) navigator.vibrate(80);
    });
    settings.querySelector('[data-drawer-link]').onclick = () => gotoSection('more', 'privacySection');
    // PWA install: capture Chrome's prompt (Android + laptop), fall back
    // to exact manual steps per platform. Already-installed = say so.
    const installBtn = settings.querySelector('#installAppBtn');
    const installState = settings.querySelector('#installState');
    const standalone = window.matchMedia('(display-mode: standalone)').matches
      || window.navigator.standalone === true;
    if (standalone) {
      installBtn.disabled = true;
      installBtn.textContent = 'App installed on this device';
      installState.textContent = 'ForexWise is running as an installed app here. Enable Push Notifications above for signal alerts.';
    }
    window.FWInstallApp = async () => {
      if (standalone) { alert('ForexWise is already installed on this device.'); return; }
      const promptEvent = window.__fwInstallPrompt;
      if (promptEvent) {
        promptEvent.prompt();
        const choice = await promptEvent.userChoice.catch(() => null);
        window.__fwInstallPrompt = null;
        if (choice && choice.outcome === 'accepted') {
          installState.textContent = 'Installing… open ForexWise from your home screen / desktop.';
        } else {
          installState.textContent = 'Install dismissed. You can install later from the menu: Install App.';
        }
        return;
      }
      const ua = navigator.userAgent || '';
      const ios = /iphone|ipad|ipod/i.test(ua);
      const msg = ios
        ? 'On iPhone/iPad: tap Share, then "Add to Home Screen", then Add. Open ForexWise from the new icon and enable Push Notifications in Settings.'
        : 'On laptop Chrome/Edge: click the install icon at the right end of the address bar (or menu ⋮ → "Install ForexWise Signals"), then Install. On Android Chrome: menu ⋮ → "Install app". Then enable Push Notifications in Settings.';
      installState.textContent = msg;
      alert(msg);
    };
    if (installBtn) installBtn.onclick = () => window.FWInstallApp();

    const about = document.createElement('section');
    about.className = 'card'; about.id = 'aboutSection';
    about.innerHTML = `<h2>${window.FWIcon('info')} About ForexWise Signals</h2>
      <p><strong>How it works:</strong> completed 1h candles + 4h trend, BUY/SELL only at confluence ≥5/7 and ADX ≥30, else NO TRADE.
      TP1 ≈1.5R, TP2 ≈2.5R, initial SL 2×ATR then trailing. Results history is transparent, including losses.</p>
      <p><strong>Privacy:</strong> your journal and account are yours; API keys/tokens stay in server env, never in the browser.
      Favorites and settings above are stored only on this device.</p>
      <p><strong>Support:</strong> message the owner on Telegram channel @KIGALIFOREXSIGNALS. Premium is coming soon — payments are off, nothing is for sale.</p>`;
    toolsPanel.appendChild(about);

    const privacy = document.createElement('section');
    privacy.className = 'card'; privacy.id = 'privacySection';
    privacy.innerHTML = `<h2>${window.FWIcon('lock')} Privacy & Policies</h2>
      <p><strong>ForexWise Signals</strong></p>
      <h3>Privacy</h3>
      <p>Your account and journal are yours. We do not sell your data. Favorites and settings are stored only on this device. We count app usage in aggregate only (daily active users via a daily-rotating hash, screen views, signups) — no IP address, email or device fingerprint is stored for analytics. Feedback you send is stored with your account email so the owner can reply. Automatic error reports contain a sanitized message only, with emails and tokens removed.</p>
      <h3>Data & keys</h3>
      <p>API keys and tokens stay in server environment settings, never in the browser or in code. Some instruments are shown in the app only and are not sent to Telegram.</p>
      <h3>Risk policy</h3>
      <p>ForexWise Signals provides market analysis for education; it is not personal financial advice. Trading involves risk and you can lose money. Past performance does not guarantee future results, and no profit is guaranteed. Our history is shown transparently, including losses. You make your own trading decisions — always use risk management, sensible position sizing and a stop loss.</p>
      <h3>Terms</h3>
      <p>Premium is coming soon, focused on advanced analysis, tools and alerts — payments are off for now. Confluence (x/7) is an indicator count, not a win probability. NO TRADE is a normal result.</p>
      <h3>Support</h3>
      <p>Use Send Feedback in the menu, or message the owner on Telegram: @KIGALIFOREXSIGNALS.</p>`;
    toolsPanel.appendChild(privacy);
    const feedback = document.createElement('section');
    feedback.className = 'card'; feedback.id = 'feedbackSection';
    feedback.innerHTML = `<h2>${window.FWIcon('help')} Send Feedback</h2>
      <p class="muted">Tell us what is broken, confusing or missing. Your message goes to the owner only.</p>
      <div class="row"><select id="feedbackCategory" aria-label="Feedback category">
        <option value="bug">Bug / problem</option><option value="idea">Idea</option>
        <option value="question">Question</option><option value="other">Other</option></select></div>
      <div class="row"><textarea id="feedbackMessage" maxlength="1000" rows="5" placeholder="Your message (max 1000 characters)" aria-label="Feedback message"></textarea></div>
      <div class="row"><button type="button" id="feedbackSendBtn">Send feedback</button></div>
      <p id="feedbackMsg" class="msg" role="status" aria-live="polite"></p>`;
    toolsPanel.appendChild(feedback);
  }

  // ---- Notifications inbox: bell opens this, not Settings ----
  const notifSection = document.createElement('section');
  notifSection.className = 'card'; notifSection.id = 'notificationsSection';
  notifSection.innerHTML = `<div class="notifHead"><h2>${window.FWIcon('bell')} Notifications</h2>
    <span class="notifHeadActions"><button type="button" class="secondary" id="notifMarkAll">Mark all read</button>
    <span class="notifMenuWrap"><button type="button" class="notifDots" id="notifHeadDots" aria-label="Notification options" aria-haspopup="true">⋮</button>
    <span class="notifMenu hidden" id="notifHeadMenu"><button type="button" id="notifDeleteAll">Delete all notifications</button></span></span></span></div>
    <div id="notifList"><p class="muted">Loading…</p></div>`;
  document.body.appendChild(notifSection);
  // Detail: one message on its own full screen, scrollable if long.
  const notifDetail = document.createElement('section');
  notifDetail.className = 'card notifDetail'; notifDetail.id = 'notificationDetailSection';
  notifDetail.innerHTML = `<div class="notifHead"><h2 id="notifDetailTitle"></h2>
    <span class="notifMenuWrap"><button type="button" class="notifDots" id="notifDetailDots" aria-label="Notification options" aria-haspopup="true">⋮</button>
    <span class="notifMenu hidden" id="notifDetailMenu"><button type="button" id="notifDetailDelete">Delete</button></span></span></div>
    <p class="muted" id="notifDetailTime"></p>
    <div class="notifDetailBody" id="notifDetailBody"></div>
    <button type="button" id="notifDetailOpen" class="hidden">Open</button>`;
  document.body.appendChild(notifDetail);
  let notifCache = []; let notifDetailId = null;
  const setBellBadge = n => {
    const badge = $('bellBadge'); if (!badge) return;
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.toggle('hidden', !n);
    bell.setAttribute('aria-label', n ? `Notifications, ${n} unread` : 'Notifications');
  };
  async function loadNotifications() {
    const list = $('notifList');
    try {
      const res = await fetch('/api/notifications');
      if (!res.ok) { setBellBadge(0); if (list) list.innerHTML = '<p class="muted">Log in to see notifications.</p>'; return; }
      const data = await res.json();
      notifCache = data.notifications || [];
      setBellBadge(data.unread || 0);
      if (!list) return;
      list.innerHTML = data.notifications.length ? data.notifications.map(n =>
        `<div class="notifRow"><button type="button" class="notifItem${n.readAt ? '' : ' unread'}" data-notif-id="${esc(n.id)}" data-notif-link="${esc(n.link || '/')}">
          <strong class="notifPreviewTitle">${esc(n.title)}</strong><span class="notifPreviewBody">${esc(n.body)}</span>
          <small class="muted">${kigali(n.createdAt)}${n.readAt ? '' : ' · New'}</small></button>
          <span class="notifMenuWrap"><button type="button" class="notifDots" data-notif-dots="${esc(n.id)}" aria-label="Notification options" aria-haspopup="true">⋮</button>
          <span class="notifMenu hidden"><button type="button" data-notif-delete="${esc(n.id)}">Delete</button></span></span></div>`).join('')
        : '<p class="muted">No notifications yet. Announcements and signal updates will appear here.</p>';
    } catch { if (list) list.innerHTML = '<p class="muted">Could not load notifications. Check connection and reopen.</p>'; }
  }
  async function refreshBellBadge() {
    try {
      const res = await fetch('/api/notifications/unread-count');
      if (res.ok) setBellBadge((await res.json()).unread || 0); else setBellBadge(0);
    } catch {}
  }
  async function deleteNotification(id) {
    const res = await fetch(`/api/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
    if (res && res.ok) { const d = await res.json().catch(() => ({})); if (typeof d.unread === 'number') setBellBadge(d.unread); }
    notifCache = notifCache.filter(x => String(x.id) !== String(id));
    loadNotifications();
  }
  notifDetail.addEventListener('click', async e => {
    if (e.target.closest('#notifDetailDots')) { $('notifDetailMenu').classList.toggle('hidden'); return; }
    if (e.target.closest('#notifDetailDelete') && notifDetailId) {
      $('notifDetailMenu').classList.add('hidden');
      await deleteNotification(notifDetailId);
      if (window.SignalsScreens) window.SignalsScreens.back();
    }
  });
  notifSection.addEventListener('click', async e => {
    if (e.target.closest('#notifHeadDots')) { $('notifHeadMenu').classList.toggle('hidden'); return; }
    if (e.target.closest('#notifDeleteAll')) {
      $('notifHeadMenu').classList.add('hidden');
      await fetch('/api/notifications', { method: 'DELETE' }).catch(() => null);
      setBellBadge(0); notifCache = []; loadNotifications(); return;
    }
    const dots = e.target.closest('[data-notif-dots]');
    if (dots) {
      const menu = dots.parentElement.querySelector('.notifMenu');
      const wasHidden = menu.classList.contains('hidden');
      notifSection.querySelectorAll('.notifMenu').forEach(m => m.classList.add('hidden'));
      if (wasHidden) menu.classList.remove('hidden');
      return;
    }
    const del = e.target.closest('[data-notif-delete]');
    if (del) { await deleteNotification(del.dataset.notifDelete); return; }
    if (e.target.closest('#notifMarkAll')) {
      await fetch('/api/notifications/read-all', { method: 'POST' }).catch(() => null);
      loadNotifications(); return;
    }
    const item = e.target.closest('[data-notif-id]'); if (!item) return;
    const n = notifCache.find(x => String(x.id) === item.dataset.notifId);
    if (n) {
      notifDetailId = n.id;
      $('notifDetailTitle').textContent = n.title || 'Notification';
      $('notifDetailTime').textContent = kigali(n.createdAt);
      $('notifDetailBody').textContent = n.body || '';
      const openBtn = $('notifDetailOpen');
      const link = n.link || '/';
      openBtn.classList.toggle('hidden', !link || link === '/');
      openBtn.onclick = () => { location.href = link; };
      if (window.SignalsScreens) window.SignalsScreens.open('notificationDetail');
    }
    await fetch(`/api/notifications/${encodeURIComponent(item.dataset.notifId)}/read`, { method: 'POST' }).catch(() => null);
    if (n) n.readAt = n.readAt || new Date().toISOString();
    item.classList.remove('unread');
    const meta = item.querySelector('small');
    if (meta) meta.textContent = meta.textContent.replace(/ · New$/, '');
    refreshBellBadge();
  });
  window.FWNotifications = { load: loadNotifications, refreshBadge: refreshBellBadge };
  refreshBellBadge();
  setInterval(refreshBellBadge, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshBellBadge(); });
  document.addEventListener('signals:logout', () => setBellBadge(0));

  // ---- Screen restructure: one thing per screen, Back to return ----
  // Isaac: everything was dumped in one long scroll (Tools grid +
  // Insights/Premium + calculators + guard + portfolio + scanner +
  // research/admin + Settings + About). Now every section lives in a
  // hidden stash and opens on its OWN full screen; tabs show only
  // their own menu/content. Nothing is appended below anything.
  const stash = document.createElement('div');
  stash.id = 'screenStash'; stash.className = 'hidden'; stash.setAttribute('aria-hidden', 'true');
  document.body.appendChild(stash);
  const sectionOf = id => { const el = $(id); return el ? el.closest('section') : null; };
  const byHeading = (panelId, text) => {
    const panel = $(panelId); if (!panel) return null;
    return [...panel.querySelectorAll(':scope > section')]
      .find(s => { const h = s.querySelector('h2'); return h && h.textContent.trim() === text; }) || null;
  };
  const menuNode = items => {
    const sec = document.createElement('section');
    sec.className = 'card';
    sec.innerHTML = `<div class="toolsGrid">${items.map(([screen, icon, t, d]) =>
      `<button type="button" class="toolCard" data-open-screen="${screen}"><span class="toolIcon">${window.FWIcon(icon, { size: 26 })}</span><strong>${t}</strong><small>${d}</small></button>`).join('')}</div>`;
    return sec;
  };
  const signalsSections = [...document.querySelectorAll('#panel-signals > section')];
  const SCREENS = {
    // Tools (grid cards)
    position: { title: 'Position Size Calculator', tab: 'more', nodes: [sectionOf('calcForm')] },
    guard: { title: 'Small Account Guard', tab: 'more', nodes: [$('guardSection')] },
    portfolio: { title: 'Portfolio Risk', tab: 'more', nodes: [$('riskSection')] },
    scanner: { title: 'Market Scanner', tab: 'more', nodes: [$('scannerSection')] },
    calendar: { title: 'Economic Calendar', tab: 'calendar', nodes: [byHeading('panel-calendar', 'Economic calendar & sessions')] },
    // News / Insights
    daily: { title: 'Daily Market Summary', tab: 'calendar', nodes: [$('dailySummarySection')] },
    weekly: { title: 'Weekly Outlook', tab: 'calendar', nodes: [$('weeklyOutlookSection')] },
    education: { title: 'Education', tab: 'calendar', nodes: [$('educationSection')] },
    insights: { title: 'Insights & Education', tab: 'more', nodes: [menuNode([
      ['daily', 'sunrise', 'Daily Market Summary', 'Today from our scans'],
      ['weekly', 'calendar', 'Weekly Outlook', 'Bias for the week'],
      ['education', 'cap', 'Education Lessons', 'Learn the basics'],
      ['premium', 'crown', 'Free vs Premium', 'Coming soon — payments off']])] },
    premium: { title: 'Free vs Premium', tab: 'more', nodes: [$('premiumSection')] },
    // Drawer screens
    research: { title: 'Research', tab: 'more', nodes: [menuNode([
      ['researchLab', 'flask', 'Research Laboratory', 'Honest record, incl. failures'],
      ['howItWorks', 'gear', 'How It Works', 'Strategy rules and limits']])] },
    researchLab: { title: 'Research Laboratory', tab: 'more', nodes: [sectionOf('researchBtn')] },
    howItWorks: { title: 'How It Works', tab: 'more',
      nodes: [byHeading('panel-more', 'How it works'), document.querySelector('#panel-markets .hero')] },
    admin: { title: 'Admin (owner only)', tab: 'more', nodes: [$('adminSection')] },
    settings: { title: 'Settings', tab: 'more', nodes: [$('settingsSection')] },
    notifications: { title: 'Notifications', tab: 'markets', nodes: [$('notificationsSection')] },
    notificationDetail: { title: 'Notification', tab: 'markets', nodes: [$('notificationDetailSection')] },
    about: { title: 'About / Manual / Support', tab: 'more', nodes: [$('aboutSection')] },
    privacy: { title: 'Privacy & Policies', tab: 'more', nodes: [$('privacySection')] },
    feedback: { title: 'Send Feedback', tab: 'more', nodes: [$('feedbackSection')] },
    // Home extras
    markets: { title: 'Markets', tab: 'markets', nodes: [$('signalsSection')] },
    overview: { title: 'Market Overview', tab: 'markets', nodes: [byHeading('panel-markets', 'Market overview')] },
    dashboard: { title: 'Dashboard', tab: 'markets', nodes: [byHeading('panel-markets', 'Dashboard')] },
    // Signals extras
    performance: { title: 'Performance', tab: 'signals', nodes: [signalsSections[1]] },
    history: { title: 'History', tab: 'signals', nodes: [signalsSections[2]] },
  };
  for (const def of Object.values(SCREENS)) {
    def.nodes = def.nodes.filter(Boolean);
    def.nodes.forEach(n => stash.appendChild(n));
  }
  const SECTION_SCREEN = {
    dailySummarySection: 'daily', weeklyOutlookSection: 'weekly',
    educationSection: 'education', premiumSection: 'premium',
    settingsSection: 'settings', aboutSection: 'about', privacySection: 'privacy', feedbackSection: 'feedback',
    guardSection: 'guard', riskSection: 'portfolio',
    scannerSection: 'scanner', adminSection: 'admin',
  };

  const screenView = document.createElement('div');
  screenView.id = 'screenView'; screenView.className = 'toolView hidden';
  screenView.setAttribute('role', 'dialog'); screenView.setAttribute('aria-modal', 'true');
  screenView.innerHTML = `<div class="toolSheet">
    <div class="toolHead"><button type="button" class="secondary backBtn" id="screenBack">${window.FWIcon('back')}<span>Back</span></button>
    <h2 id="screenTitle" tabindex="-1">Screen</h2></div>
    <div id="screenBody"></div></div>`;
  document.body.appendChild(screenView);
  const screenBody = screenView.querySelector('#screenBody');
  let currentScreen = null;
  let screenReturnTab = null;
  const screenStack = [];
  function stashCurrent() {
    if (!currentScreen) return;
    SCREENS[currentScreen].nodes.forEach(n => stash.appendChild(n));
    currentScreen = null;
  }
  function renderScreen(name) {
    stashCurrent();
    currentScreen = name;
    screenView.querySelector('#screenTitle').textContent = SCREENS[name].title;
    SCREENS[name].nodes.forEach(n => screenBody.appendChild(n));
    screenView.classList.remove('hidden');
    document.body.classList.add('tool-open');
    screenView.scrollTop = 0;
    screenView.querySelector('#screenTitle').focus({ preventScroll: true });
    if (window.FWTrackScreen) window.FWTrackScreen(name === 'markets' ? 'home' : name);
  }
  function closeScreen() {
    const tab = screenReturnTab || (currentScreen ? SCREENS[currentScreen].tab : 'markets');
    screenReturnTab = null;
    stashCurrent();
    screenStack.length = 0;
    screenView.classList.add('hidden');
    document.body.classList.remove('tool-open');
    const btn = document.querySelector(`.tabBtn[data-tab="${tab}"]`);
    if (btn) btn.click();
  }
  function openScreen(name) {
    if ((name==='admin'||name==='research'||name==='researchLab') && !(window.SignalsAuth && window.SignalsAuth.isAdmin && window.SignalsAuth.isAdmin())) return;
    if (name==='admin' && window.FWRestoreAdminToken) window.FWRestoreAdminToken();
    const def = SCREENS[name];
    if (!def || !def.nodes.length) return false;
    if (!gated({ tab: def.tab, screen: name })) return true;
    remember({ tab: def.tab, screen: name });
    if (!currentScreen) screenReturnTab = window.SignalsAuth ? window.SignalsAuth.currentTab() : def.tab;
    if (currentScreen && currentScreen !== name) screenStack.push(currentScreen);
    renderScreen(name);
    return true;
  }
  screenView.querySelector('#screenBack').onclick = () => {
    if (screenStack.length) renderScreen(screenStack.pop());
    else closeScreen();
  };
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !screenView.classList.contains('hidden')) {
      if (screenStack.length) renderScreen(screenStack.pop()); else closeScreen();
    }
  });
  document.addEventListener('signals:logout', () => {
    stashCurrent(); screenStack.length = 0;
    screenView.classList.add('hidden');
    document.body.classList.remove('tool-open');
  });
  window.SignalsScreens = {
    open: openScreen,
    back: () => { if (screenStack.length) renderScreen(screenStack.pop()); else closeScreen(); },
    closeAll: () => { stashCurrent(); screenStack.length = 0; screenReturnTab = null; screenView.classList.add('hidden'); document.body.classList.remove('tool-open'); },
    openSection: id => SECTION_SCREEN[id] ? openScreen(SECTION_SCREEN[id]) : false,
  };
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-open-screen]');
    if (b) openScreen(b.dataset.openScreen);
  });
  // Legacy jumps (dashboard cards, empty-state button, profile menu)
  // open the right screen instead of scrolling a mixed page.
  document.addEventListener('click', e => {
    const gotoBtn = e.target.closest('[data-goto]');
    if (gotoBtn) {
      const target = gotoBtn.dataset.goto;
      if (SECTION_SCREEN[target] || target === 'markets') {
        e.preventDefault(); e.stopPropagation();
        if (target === 'markets') openScreen('markets');
        else openScreen(SECTION_SCREEN[target]);
      }
      return;
    }
    if (e.target.closest('#profileSettingsBtn')) {
      e.preventDefault(); e.stopPropagation();
      const menu = $('profileMenu'); if (menu) menu.classList.add('hidden');
      openScreen('settings');
    }
  }, true);

  // Tools tab: ONLY the grid. Extra tool cards for the sections that
  // used to sit below it.
  const toolsGridEl = document.querySelector('#toolsGridSection .toolsGrid');
  if (toolsGridEl) {
    toolsGridEl.insertAdjacentHTML('beforeend', [
      ['position', 'calc', 'Position Size', 'Exact lots from entry + SL'],
      ['guard', 'shield', 'Small Account Guard', '$5 / $10 / $100 check'],
      ['portfolio', 'chart', 'Portfolio Risk', 'Open risk + correlation'],
      ['scanner', 'search', 'Market Scanner', 'Latest scan observations'],
    ].map(([screen, icon, t, d]) =>
      `<button type="button" class="toolCard" data-open-screen="${screen}"><span class="toolIcon">${window.FWIcon(icon, { size: 26 })}</span><strong>${t}</strong><small>${d}</small></button>`).join(''));
  }
  document.querySelectorAll('#panel-more > .panelTitle').forEach(el => el.remove());

  // News tab: menu only — calendar/summary/outlook/education each
  // open on their own screen.
  const newsNote = document.querySelector('#panel-calendar > section');
  if (newsNote) {
    newsNote.insertAdjacentHTML('beforeend', `<div class="toolsGrid">${[
      ['calendar', 'calendar', 'Economic Calendar', 'Official schedules + sessions'],
      ['daily', 'sunrise', 'Daily Market Summary', 'Today from our scans'],
      ['weekly', 'calendar', 'Weekly Outlook', 'Bias for the week'],
      ['education', 'cap', 'Education Lessons', 'Learn the basics'],
    ].map(([screen, icon, t, d]) =>
      `<button type="button" class="toolCard" data-open-screen="${screen}"><span class="toolIcon">${window.FWIcon(icon, { size: 26 })}</span><strong>${t}</strong><small>${d}</small></button>`).join('')}</div>`);
  }

  // Home: greeting/stats/latest only, plus entries to Markets and
  // Market Overview screens. Signal detail stays as its own view.
  const homeCard = $('homeCard');
  if (homeCard) {
    homeCard.insertAdjacentHTML('beforeend', `<div class="toolsGrid">
      <button type="button" class="toolCard" data-open-screen="markets"><span class="toolIcon">${window.FWIcon('globe', { size: 26 })}</span><strong>Markets</strong><small>All instruments, latest scan</small></button>
      <button type="button" class="toolCard" data-open-screen="overview"><span class="toolIcon">${window.FWIcon('compass', { size: 26 })}</span><strong>Market Overview</strong><small>Bias counts from latest scan</small></button>
    </div>`);
  }

  // Signals tab: signal list only; Performance and History are
  // their own screens.
  const signalsPanel = $('panel-signals');
  if (signalsPanel) {
    const navRow = document.createElement('section');
    navRow.className = 'card';
    navRow.innerHTML = `<div class="toolsGrid">
      <button type="button" class="toolCard" data-open-screen="performance"><span class="toolIcon">${window.FWIcon('chart', { size: 26 })}</span><strong>Performance</strong><small>Losses included</small></button>
      <button type="button" class="toolCard" data-open-screen="history"><span class="toolIcon">${window.FWIcon('folder', { size: 26 })}</span><strong>History</strong><small>Wins and losses</small></button>
    </div>`;
    signalsPanel.prepend(navRow);
  }
})();
