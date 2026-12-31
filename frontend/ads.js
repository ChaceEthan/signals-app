'use strict';
/* AdSense slots: loaded ONLY for logged-in free users and ONLY when the
   server reports AdSense configured (ADSENSE_PUBLISHER_ID + slot ids in
   host env). No fake ads, no interstitials, nothing logged-out. */
(function () {
  let started = false;
  function slotEl(client, slot) {
    const wrap = document.createElement('section');
    wrap.className = 'card adSlot';
    wrap.setAttribute('aria-label', 'Advertisement');
    const label = document.createElement('small');
    label.className = 'muted'; label.textContent = 'Advertisement';
    const ins = document.createElement('ins');
    ins.className = 'adsbygoogle';
    ins.style.display = 'block';
    ins.setAttribute('data-ad-client', client);
    ins.setAttribute('data-ad-slot', slot);
    ins.setAttribute('data-ad-format', 'auto');
    ins.setAttribute('data-full-width-responsive', 'true');
    wrap.append(label, ins);
    return wrap;
  }
  async function init() {
    if (started || document.body.classList.contains('auth-locked')) return;
    started = true;
    try {
      const r = await fetch('/api/ads/config');
      if (!r.ok) { started = false; return; }
      const cfg = await r.json();
      if (!cfg.enabled || !cfg.client) return; // ads off: no script, no slots
      const placements = [];
      const chart = document.getElementById('homeChart');
      if (cfg.slots.home && chart) placements.push([chart, cfg.slots.home, 'afterend']);
      const news = document.getElementById('panel-calendar');
      if (cfg.slots.news && news) placements.push([news, cfg.slots.news, 'beforeend']);
      if (!placements.length) return;
      const script = document.createElement('script');
      script.async = true;
      script.src = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client='
        + encodeURIComponent(cfg.client);
      script.crossOrigin = 'anonymous';
      document.head.appendChild(script);
      for (const [anchor, slot, where] of placements) {
        anchor.insertAdjacentElement(where, slotEl(cfg.client, slot));
        (window.adsbygoogle = window.adsbygoogle || []).push({});
      }
    } catch { started = false; }
  }
  new MutationObserver(init).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('DOMContentLoaded', init);
  init();
})();
