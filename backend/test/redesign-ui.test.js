'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const js = fs.readFileSync(path.join(root, 'frontend', 'redesign.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'frontend', 'redesign.css'), 'utf8');
const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'frontend', 'sw.js'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'frontend', 'app.js'), 'utf8');
const telegram = fs.readFileSync(path.join(root, 'backend', 'src', 'telegram.js'), 'utf8');

test('bottom nav Home/Signals/News/Tools, journal reachable via drawer', () => {
  for (const label of ['Home', 'Signals', 'News', 'Tools']) assert.ok(js.includes(label), label);
  assert.match(js, /data-drawer="\$\{k\}"/);
  assert.ok(js.includes("'journal', 'journal', 'Journal'"));
  assert.match(css, /\.tabNav\.nav4\{grid-template-columns:repeat\(4/);
});

test('home stats honest: win rate with sample n, confluence not possibility', () => {
  assert.match(js, /Win rate \(losses incl\.\)/);
  assert.match(js, /n=' \+ resolved\.length/);
  assert.match(js, /not a win probability/);
  assert.doesNotMatch(js, /Possibility/);
});

test('detail checklist has only the 2 real targets, share and favorite', () => {
  assert.match(js, /<h3>Targets<\/h3>/);
  assert.doesNotMatch(js, /TP 3|TP3/);
  assert.match(js, /aria-label="Share"/);
  assert.match(js, /signalsFavs/);
});

test('tools working calculators, sessions Kigali, strength derived labelled', () => {
  for (const t of ['Pip Calculator', 'Lot Size Calculator', 'Risk Calculator', 'Trading Sessions', 'Currency Strength'])
    assert.ok(js.includes(t), t);
  assert.match(js, /Africa\/Kigali/);
  assert.match(js, /Derived from our latest scan bias/);
  assert.match(js, /not a real-time strength feed/);
});

test('no fake news, ads, broker or paid VIP; premium payments off', () => {
  assert.match(js, /do not scrape or invent news/);
  assert.doesNotMatch(js, /Remove Ads|Watch Ad|Top Broker|Subscribe Now/);
  assert.match(js, /Premium — coming soon \(payments off\)/);
});

test('settings toggles, English only, loaded and cached by service worker v17', () => {
  assert.match(js, /Notification\.requestPermission/);
  assert.doesNotMatch(js + html + telegram, /Kinyarwanda|Ururimi|Ahabanza|Amakuru|Ibikoresho|Nta nyungu|Paper gusa/);
  assert.match(js, /English only/);
  assert.match(telegram, /Past performance does not guarantee/);
  assert.match(html, /redesign\.css/);
  assert.match(html, /redesign\.js/);
  assert.match(sw, /signals-app-v48/);
  assert.match(sw, /redesign\.js/);
});

test('auth respected everywhere with exact return destination', () => {
  // One bridge from app.js; redesign never bypasses it.
  assert.match(appJs, /window\.SignalsAuth/);
  assert.match(appJs, /GATED_TABS = \['signals', 'journal', 'calendar', 'more'\]/);
  assert.match(appJs, /signals:pending-intent/);
  assert.match(appJs, /pendingIntent \|\| lastDestination/); // session expiry
  assert.match(js, /gated\(\{ tab: 'more', tool: name \}\)/);
  assert.match(js, /gated\(\{ tab: 'markets', screen: 'notifications' \}\)/); // bell -> inbox, not Settings
  assert.match(js, /gated\(\{ tab: 'signals' \}\)/);
  assert.match(js, /signals:pending-intent/);
  assert.match(js, /openTool\(intent\.tool\)/);
});

test('each tool opens own full-screen view or sheet, Back returns to Tools', () => {
  assert.match(js, /toolView/);
  assert.match(js, /aria-modal/);
  assert.match(js, /name === 'sessionsTool' \|\| name === 'strengthTool'/);
  assert.match(js, /FWIcon\('back'\)/);
  assert.match(js, /closeTool/);
  assert.doesNotMatch(js, /id="toolBody"><\/div>`;\s*toolsPanel/);
  assert.doesNotMatch(js, /scrollIntoView\(\{ behavior: 'smooth', block: 'nearest' \}\)/);
  // Labeled inputs + result card like competitor.
  for (const label of ['Currency Pair', 'Lot Size', 'Number of Pips', 'Account Balance (USD)',
    'Risk (%)', 'Stop Loss (Pips)', 'Recommended Lot Size', 'Pip Value', 'Risk Amount'])
    assert.ok(js.includes(label), label);
  assert.match(css, /\.toolView\{position:fixed;inset:0/);
  assert.match(css, /\.toolView\.sheet/);
  assert.match(css, /\.resultCard/);
});

test('clean header/cards: no duplicate PAPER, round profile/bell icons, short words', () => {
  assert.doesNotMatch(html, /paperPill/);
  assert.doesNotMatch(js, /paperPill|Share signal|Paper win rate|H-1 · PAPER/);
  assert.match(html, /Risk disclosure/); // one login disclaimer
  assert.match(html, /past performance does not guarantee future results/); // footer
  assert.match(appJs, /roundIcon avatarBtn/);
  assert.doesNotMatch(appJs, />Profile<\/button>/);
  assert.match(appJs, /profileSettingsBtn/);
  assert.match(js, /roundIcon/);
  assert.match(js, /aria-label', 'Notifications'/);
  assert.match(js, /gated\(\{ tab: 'markets', screen: 'notifications' \}\)/); // bell -> inbox, not Settings
  assert.match(css, /\.roundIcon\{width:44px;height:44px/);
  assert.match(js, /'Win rate \(losses incl\.\)'/);
});

test('one screen per section: Tools grid only, drawer screens, Back, no mixed scroll page', () => {
  // Generic full-screen view + hidden stash; sections move, not copy.
  assert.match(js, /screenStash/);
  assert.match(js, /id = 'screenView'/);
  assert.match(js, /FWIcon\('back'\)/);
  assert.match(js, /screenStack/);
  assert.match(css, /#screenStash\{display:none/);
  assert.match(css, /body\.auth-locked #screenView/);
  // Every dumped section has its own screen.
  for (const name of ['position', 'guard', 'portfolio', 'scanner', 'calendar',
    'daily', 'weekly', 'education', 'insights', 'premium', 'research',
    'researchLab', 'howItWorks', 'admin', 'settings', 'about',
    'markets', 'overview', 'performance', 'history'])
    assert.ok(js.includes(name + ': {'), name);
  // Drawer reaches Insights/Research/Admin(owner)/Settings/About screens.
  for (const item of ["'insights', 'bulb', 'Insights & Education'", "'research', 'flask', 'Research'",
    "'admin', 'shield', 'Admin (owner only)'", "'settings', 'gear', 'Settings'", "'about', 'info', 'About'"])
    assert.ok(js.includes(item), item);
  // Tools grid gains the former below-the-grid sections as cards;
  // panel titles of the old mixed page are removed.
  for (const card of ['Position Size', 'Small Account Guard', 'Portfolio Risk', 'Market Scanner'])
    assert.ok(js.includes(card), card);
  assert.match(js, /#panel-more > \.panelTitle/);
  // News/Home/Signals tabs: menu entries, content on own screens.
  assert.match(js, /data-open-screen="\$\{screen\}"/);
  for (const entry of ["['calendar', 'calendar', 'Economic Calendar'", "['daily', 'sunrise', 'Daily Market Summary'",
    'data-open-screen="markets"', 'data-open-screen="performance"', 'data-open-screen="history"'])
    assert.ok(js.includes(entry), entry);
  // Auth + exact return: screen intent remembered, logout closes screen.
  assert.match(js, /gated\(\{ tab: def\.tab, screen: name \}\)/);
  assert.match(js, /intent\.screen/);
  assert.match(js, /signals:logout/);
  // Legacy jumps open screens instead of scrolling the mixed page.
  assert.match(js, /SECTION_SCREEN/);
  assert.match(js, /profileSettingsBtn/);
});

test('signal detail essentials only; Analysis/History separate; Privacy & Policies screen', () => {
  // Main detail: essentials + checklist slot + Analysis/History buttons.
  for (const t of ['detailMain', 'detailAnalysis', 'detailHistory', 'detailChecklistSlot',
    'data-detail-view="analysis"', 'data-detail-view="history"', 'data-detail-back',
    'Analysis', 'History', 'past performance does not guarantee future results.'])
    assert.ok(appJs.includes(t), t);
  // Verbose sections live in Analysis/History, not the main detail.
  const main = appJs.slice(appJs.indexOf('id="detailMain"'), appJs.indexOf('id="detailAnalysis"'));
  for (const verbose of ['Latest scan', 'Requirements', 'Why', 'News', 'Signal history',
    'PAPER / UNVALIDATED', 'lifecycleBanner(active)'])
    assert.ok(!main.includes(verbose), verbose);
  const analysis = appJs.slice(appJs.indexOf('id="detailAnalysis"'), appJs.indexOf('id="detailHistory"'));
  for (const t of ['Latest scan', 'Requirements', 'Why', 'News'])
    assert.ok(analysis.includes(t), t);
  // Active signal: Analysis leads with it staying open; latest scan is
  // "no NEW signal", never a bare NO TRADE badge confusing the user.
  assert.ok(analysis.includes('stays open')); assert.ok(analysis.includes('PAUSED — market closed')); assert.ok(!analysis.includes('Publishing restricted'));
  assert.ok(analysis.includes('Latest scan: no NEW signal'));
  assert.ok(analysis.indexOf('stays open') < analysis.indexOf('Latest scan: no NEW signal'));
  // Detail title not clipped under sticky header.
  const css = fs.readFileSync(path.join(__dirname, '../../frontend/styles.css'), 'utf8');
  assert.match(css, /scroll-padding-top:84px/);
  assert.match(css, /#marketDetail\{scroll-margin-top:84px/);
  // Checklist goes into the slot; no duplicate result/disclaimer there.
  assert.match(js, /detailChecklistSlot/);
  assert.doesNotMatch(js, /Result: \$\{s\.resultR/);
  // Privacy & Policies: drawer item + own screen, concise English.
  assert.ok(js.includes("'privacy', 'lock', 'Privacy & Policies'"));
  assert.ok(js.includes("privacy: { title: 'Privacy & Policies'"));
  assert.ok(js.includes("privacySection: 'privacy'"));
  for (const t of ['<h3>Privacy</h3>', '<h3>Data & keys</h3>', '<h3>Risk policy</h3>',
    '<h3>Terms</h3>', '<h3>Support</h3>', 'payments are off for now'])
    assert.ok(js.includes(t), t);
  // No Kinyarwanda fragment anywhere in app/backend source.
  const engine = fs.readFileSync(path.join(root, 'backend', 'src', 'engine.js'), 'utf8');
  assert.doesNotMatch(appJs + js + engine, /isoko riri/);
});

test('header logo+name is a Home button closing overlays, logged-out no-op', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '../../frontend/redesign.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../../frontend/redesign.css'), 'utf8');
  assert.match(html, /<button type="button" class="brand brandHome" id="brandHome" aria-label="ForexWise Signals — go to Home"/);
  const handler = js.slice(js.indexOf("const brandHome"), js.indexOf("bell.onclick"));
  assert.ok(handler.includes("auth-locked"), 'logged out stays on landing');
  assert.ok(handler.includes('toggleDrawer(false)'));
  assert.ok(handler.includes('SignalsScreens.closeAll'));
  assert.ok(handler.includes("$('toolView')"));
  assert.ok(handler.includes("$('marketDetail')"));
  assert.ok(handler.includes('data-tab="markets"'), 'goes Home');
  assert.ok(js.includes('closeAll:'));
  assert.match(css, /\.top\{z-index:70\}/, 'header above drawer/screen overlays');
  assert.match(css, /\.brandHome\{[^}]*min-height:44px/);
});

test('rebrand: ForexWise Signals everywhere user-facing, no Signals App', () => {
  const root = path.join(__dirname, '../..');
  const read = p => fs.readFileSync(path.join(root, p), 'utf8');
  for (const p of ['frontend/index.html','frontend/redesign.js','frontend/manifest.webmanifest','backend/src/app.js','backend/src/telegram.js','README.md'])
    assert.doesNotMatch(read(p), /Signals App/, p);
  assert.match(read('frontend/index.html'), /<title>ForexWise Signals/);
  assert.match(read('frontend/manifest.webmanifest'), /"name":"ForexWise Signals","short_name":"ForexWise"/);
  assert.match(read('backend/src/telegram.js'), /BRAND_LINE = '📈 <b>ForexWise Signals<\/b>'/);
});
