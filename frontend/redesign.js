'use strict';
/* Competitor-inspired UI layer (Isaac screenshots): Home/Signals/News/Tools,
   drawer, tools grid, settings, honest premium. Additive DOM layer over the
   existing app: Journal/Markets/More features stay reachable, frozen V2 and
   paper/unvalidated labelling untouched. No fake news, ads, broker or VIP. */
(function () {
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
  const shareText = s => `${s.symbol} ${s.direction} (PAPER/unvalidated)\nEntry ${price(s.symbol, s.entry)} · TP1 ${price(s.symbol, s.takeProfit1)} · TP2 ${price(s.symbol, s.takeProfit2)} · SL ${price(s.symbol, s.trailingStop ?? s.stopLoss)}\nNo profit guarantee.`;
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

  // ---- Bottom nav: Home / Signals / News / Tools (Journal via drawer) ----
  const NAV = { markets: '🏠 Home', signals: '📈 Signals', calendar: '📰 News', more: '🧰 Tools' };
  document.querySelectorAll('.tabBtn').forEach(b => {
    if (b.dataset.tab === 'journal') { b.style.display = 'none'; return; }
    if (NAV[b.dataset.tab]) b.innerHTML = '<span aria-hidden="true">' + NAV[b.dataset.tab].split(' ')[0] + '</span>' + NAV[b.dataset.tab].split(' ')[1];
  });
  const nav = document.querySelector('.tabNav'); if (nav) nav.classList.add('nav4');

  // ---- Drawer + header buttons ----
  const top = document.querySelector('.top');
  const drawer = document.createElement('div');
  drawer.innerHTML = `<div id="drawerOverlay" class="drawerOverlay hidden"></div>
  <aside id="drawer" class="drawer hidden" aria-label="Menu">
    <div class="drawerHead"><strong>Signals App</strong><small>Live Buy/Sell</small></div>
    <button type="button" class="drawerVip" data-drawer="premium">⭐ Premium — coming soon (payments off)</button>
    ${[['markets', '🏠 Home / Markets'], ['signals', '📈 Signals'], ['journal', '📓 Journal'], ['calendar', '📰 News & Calendar'], ['more', '🧰 Tools'], ['settings', '⚙️ Settings'], ['manual', '📖 User Manual'], ['support', '❓ Help & Support'], ['about', 'ℹ️ About'], ['share', '↗️ Share App']]
      .map(([k, label]) => `<button type="button" class="drawerItem" data-drawer="${k}">${label}</button>`).join('')}
    <small class="muted">Paper/unvalidated · no profit guarantee</small>
  </aside>`;
  document.body.appendChild(drawer);
  const burger = document.createElement('button');
  burger.type = 'button'; burger.className = 'secondary iconBtn'; burger.textContent = '☰'; burger.setAttribute('aria-label', 'Open menu');
  const bell = document.createElement('button');
  bell.type = 'button'; bell.className = 'secondary iconBtn'; bell.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>'; bell.classList.add('roundIcon'); bell.setAttribute('aria-label', 'Notifications'); bell.title = 'Notifications';
  if (top) { top.prepend(burger); top.appendChild(bell); }
  const toggleDrawer = open => { $('drawer').classList.toggle('hidden', !open); $('drawerOverlay').classList.toggle('hidden', !open); };
  burger.onclick = () => toggleDrawer(true);
  $('drawerOverlay').onclick = () => toggleDrawer(false);
  bell.onclick = () => { if (gated({ tab: 'more', section: 'settingsSection' })) gotoSection('more', 'settingsSection'); };
  function gotoSection(tab, section) {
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
    else if (k === 'manual' || k === 'about' || k === 'support') gotoSection('more', 'aboutSection');
    else if (k === 'share') {
      const text = 'Signals App — honest paper signals, losses public: ' + location.origin;
      if (navigator.share) { try { await navigator.share({ title: 'Signals App', text, url: location.origin }); } catch {} }
      else if (navigator.clipboard) { await navigator.clipboard.writeText(text).catch(() => {}); alert('App link copied.'); }
    }
  });

  // ---- Home: greeting, honest stats, latest signal cards ----
  const marketsPanel = $('panel-markets');
  const home = document.createElement('section');
  home.className = 'card homeCard'; home.id = 'homeCard';
  const hourKigali = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Kigali', hour: 'numeric', hour12: false }).format(new Date()));
  const greet = hourKigali < 12 ? 'Good Morning' : hourKigali < 18 ? 'Good Afternoon' : 'Good Night';
  home.innerHTML = `<small class="muted">${greet}</small><h2>Signals App</h2>
    <div class="homeStats" id="homeStats"><div class="stat"><b>…</b><span>Today</span></div>
    <div class="stat"><b>…</b><span>Win rate</span></div><div class="stat"><b>…</b><span>Open</span></div></div>
    <div class="sectionHead"><h3>Latest Signals</h3><button type="button" class="secondary" id="homeAllSignals">All ›</button></div>
    <div id="homeLatest" class="grid"><p class="muted">Loading…</p></div>
    <p class="muted">Confluence x/7 · not a win probability.</p>`;
  if (marketsPanel) marketsPanel.prepend(home);
  const allBtn = $('homeAllSignals'); if (allBtn) allBtn.onclick = () => { if (gated({ tab: 'signals' })) gotoSection('signals'); };

  let historyCache = [];
  async function loadHome() {
    try {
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
          <span class="badge notrade">${esc(s.status === 'active' ? 'ACTIVE' : 'CLOSED')}</span>
          <button type="button" class="favBtn" data-fav="${esc(s.id || s.symbol)}" aria-label="Favorite">${favs.has(s.id || s.symbol) ? '★' : '☆'}</button></h3>
          <small class="muted">${kigali(s.createdAt)} · H1</small>
          <div class="kvTiles">
            <div class="tile"><span class="tileLabel">Entry</span><b class="tileValue">${price(s.symbol, s.entry)}</b></div>
            <div class="tile"><span class="tileLabel">Risk</span><b class="tileValue">${esc(riskLabel(s))}</b></div>
            <div class="tile"><span class="tileLabel">Confluence</span><b class="tileValue">${s.confluence ? esc(String(s.confluence.label || s.confluence).replace(/Confluence:\s*/i,'').replace(/\s*indicators/i,'')) : (s.score !== undefined && s.score !== null ? Math.abs(s.score) + '/7' : '—')}</b></div>
            ${s.status === 'active' && (s.unrealizedR === null || s.unrealizedR === undefined) ? '' :
              `<div class="tile"><span class="tileLabel">${s.status === 'active' ? 'Live R' : 'Result'}</span><b class="tileValue">${s.status === 'active' ? Number(s.unrealizedR).toFixed(2) + 'R' : (s.resultR !== null && s.resultR !== undefined ? Number(s.resultR).toFixed(2) + 'R' : '—')}</b></div>`}
          </div>
          <button type="button" class="secondary shareBtn iconShare" data-share="${esc(s.id || s.symbol)}" aria-label="Share" title="Share">↗</button>
        </article>`).join('') || '<p class="muted">No signals yet — NO TRADE is honest.</p>';
    } catch { const el = $('homeLatest'); if (el) el.textContent = 'Signals unavailable right now.'; }
  }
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
      localStorage.setItem('signalsFavs', JSON.stringify([...favs])); fav.textContent = favs.has(id) ? '★' : '☆'; return; }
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
    const box = document.createElement('div');
    box.className = 'tpChecklist';
    box.innerHTML = `<h3>Take Profit Targets <span class="badge notrade">2 targets</span></h3>
      ${row('TP 1 — 1st Target', s.takeProfit1, !!s.tp1HitAt, s.tp1HitAt)}
      ${row('TP 2 — Final Target', s.takeProfit2, !!s.tp2HitAt, s.tp2HitAt)}
      ${row('Stop Loss', s.initialStopLoss ?? s.stopLoss, false)}
      ${breakeven ? row('Move SL to entry (trailing)', trail, true, s.lastMonitoredAt) : ''}
      <p class="muted">Result: ${s.resultR !== null && s.resultR !== undefined ? Number(s.resultR).toFixed(2) + 'R' : 'Waiting'} ·
      ${kigali(s.createdAt)}${s.resolvedAt ? ' → ' + kigali(s.resolvedAt) : ''} · H1</p><p class="muted">Paper/unvalidated · no profit guarantee.</p>
      <div class="row"><button type="button" id="detailShare" aria-label="Share" title="Share">↗ Share</button>
      <button type="button" class="secondary" id="detailFav">${favs.has(s.id || s.symbol) ? '★ Saved' : '☆ Save'}</button></div>`;
    detail.appendChild(box);
    box.querySelector('#detailShare').onclick = () => { if (gated({ symbol: sym, tab: 'markets' })) shareSignal(s); };
    box.querySelector('#detailFav').onclick = ev => {
      const id = s.id || s.symbol; favs.has(id) ? favs.delete(id) : favs.add(id);
      localStorage.setItem('signalsFavs', JSON.stringify([...favs]));
      ev.target.textContent = favs.has(id) ? '★ Saved' : '☆ Save';
    };
  }).observe(detail, { childList: true });

  // ---- News: calendar + insights, honest about no news feed ----
  const newsPanel = $('panel-calendar');
  if (newsPanel) {
    const note = document.createElement('section');
    note.className = 'card';
    note.innerHTML = `<h2>📰 News & Calendar</h2><p class="muted">Official economic calendar + market summary generated from our own scans.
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
    const TOOL_DEFS = [['pipCalc', '🧮', 'Pip Calculator', 'Calculate pips in seconds'], ['lotCalc', '📐', 'Lot Size Calculator', 'Lot size based on risk'],
      ['riskCalc', '🛡️', 'Risk Calculator', 'Calculate your risk amount'], ['sessionsTool', '🕐', 'Trading Sessions', 'Session times (Kigali)'],
      ['calendarTool', '📅', 'Economic Calendar', 'Track important events'], ['strengthTool', '💪', 'Currency Strength', 'Derived from scan bias']];
    grid.innerHTML = `<h2>🧰 Tools</h2><div class="toolsGrid">
      ${TOOL_DEFS.map(([id, icon, t, d]) => `<button type="button" class="toolCard" data-tool="${id}"><span class="toolIcon">${icon}</span><strong>${t}</strong><small>${d}</small></button>`).join('')}
      </div>`;
    toolsPanel.prepend(grid);

    // Each tool opens its OWN full-screen view (sessions/strength as a
    // bottom sheet) replacing the grid — never appended below it, so
    // there is no scroll-hunting. Back returns to Tools.
    const toolView = document.createElement('div');
    toolView.id = 'toolView'; toolView.className = 'toolView hidden';
    toolView.setAttribute('role', 'dialog'); toolView.setAttribute('aria-modal', 'true');
    toolView.innerHTML = `<div class="toolSheet">
      <div class="toolHead"><button type="button" class="secondary backBtn" id="toolBack">← Back</button>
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
      if (name === 'calendarTool') { gotoSection('calendar'); return; }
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
      else if (intent.section) {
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
    settings.innerHTML = `<h2>⚙️ Settings</h2>
      <p class="muted">NOTIFICATIONS</p>
      ${[['push', 'Push Notifications', 'Browser permission for signal alerts (PWA)'],
         ['sound', 'Notification Sound', 'Play sound for new signals'],
         ['vibration', 'Vibration', 'Vibrate on new alerts']]
        .map(([k, t, d]) => `<label class="settingRow"><span><strong>${t}</strong><br><small class="muted">${d}</small></span>
          <input type="checkbox" data-pref="${k}" ${prefs[k] ? 'checked' : ''}></label>`).join('')}
      <p class="muted" id="pushState"></p>
      <p class="muted">PREFERENCES</p>
      <label class="settingRow"><span><strong>Language</strong><br><small class="muted">English only</small></span>
        <select id="langSel" aria-label="Language"><option value="en" selected>English</option></select></label>
      <p class="muted">ACCOUNT</p>
      <button type="button" class="secondary" data-drawer-link="aboutSection">Privacy / Manual / Support / About</button>`;
    toolsPanel.appendChild(settings);
    const langSel = settings.querySelector('#langSel');
    // English only: clear any saved non-English preference and restore
    // English labels everywhere.
    prefs.lang = 'en'; savePrefs();
    document.documentElement.lang = 'en';
    document.querySelectorAll('.tabBtn').forEach(b => {
      if (NAV[b.dataset.tab]) b.innerHTML = '<span aria-hidden="true">' + NAV[b.dataset.tab].split(' ')[0] + '</span>' + NAV[b.dataset.tab].split(' ')[1];
    });
    langSel.onchange = () => { langSel.value = 'en'; prefs.lang = 'en'; savePrefs(); };
    settings.addEventListener('change', async e => {
      const box = e.target.closest('[data-pref]'); if (!box) return;
      prefs[box.dataset.pref] = box.checked; savePrefs();
      if (box.dataset.pref === 'push' && box.checked) {
        if (!('Notification' in window)) { $('pushState').textContent = 'Push not supported in this browser — Telegram alerts still work.'; box.checked = false; prefs.push = false; savePrefs(); return; }
        const perm = await Notification.requestPermission().catch(() => 'denied');
        $('pushState').textContent = perm === 'granted'
          ? 'Push allowed. Alerts show while the app/PWA is open; background push needs a push server (not built yet).'
          : 'Push permission: ' + perm + ' — enable it in browser settings to use this.';
        if (perm !== 'granted') { box.checked = false; prefs.push = false; savePrefs(); }
      }
      if (box.dataset.pref === 'vibration' && box.checked && navigator.vibrate) navigator.vibrate(80);
    });
    settings.querySelector('[data-drawer-link]').onclick = () => gotoSection('more', 'aboutSection');

    const about = document.createElement('section');
    about.className = 'card'; about.id = 'aboutSection';
    about.innerHTML = `<h2>ℹ️ About / Manual / Support</h2>
      <p><strong>How it works:</strong> completed 1h candles + 4h trend, BUY/SELL only at confluence ≥5/7 and ADX ≥30, else NO TRADE.
      TP1 ≈1.5R, TP2 ≈2.5R, initial SL 2×ATR then trailing. Paper/unvalidated — demo only, no profit guarantee, losses public.</p>
      <p><strong>Privacy:</strong> your journal and account are yours; API keys/tokens stay in server env, never in the browser.
      Favorites and settings above are stored only on this device.</p>
      <p><strong>Support:</strong> message the owner on Telegram channel @KIGALIFOREXSIGNALS. Premium is coming soon — payments are off, nothing is for sale.</p>`;
    toolsPanel.appendChild(about);
  }
})();
