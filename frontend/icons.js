'use strict';
/* ForexWise original icon set: simple geometric paths drawn for this
   app (no copied assets). One stroke weight, 24px grid, currentColor. */
(function () {
  const P = {
    home: '<path d="M4 11l8-7 8 7"/><path d="M6 9.5V20h12V9.5"/><path d="M10 20v-5h4v5"/>',
    signals: '<path d="M4 19V5"/><path d="M4 19h16"/><polyline points="7 15 11 10 14 12.5 18 7"/><circle cx="18" cy="7" r="1.4"/>',
    chart: '<path d="M7 4v3M7 17v3"/><rect x="5" y="7" width="4" height="10" rx="1"/><path d="M16 3v4M16 15v6"/><rect x="14" y="7" width="4" height="8" rx="1"/>',
    news: '<rect x="4" y="5" width="14" height="15" rx="2"/><path d="M18 9h2v9a2 2 0 0 1-2 2"/><path d="M7.5 9h7M7.5 13h7M7.5 17h4.5"/>',
    tools: '<path d="M14.5 6.5a4 4 0 0 1 5.2-3.8l-3 3 1.8 1.8 3-3a4 4 0 0 1-5.3 4.6L8 17.4a2.1 2.1 0 0 1-3-3l8.3-8.3a4 4 0 0 1 1.2.4z"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 3h-15z"/><path d="M10 21a2.2 2.2 0 0 0 4 0"/>',
    profile: '<circle cx="12" cy="8" r="3.6"/><path d="M5 20c.8-3.6 3.6-5.4 7-5.4s6.2 1.8 7 5.4"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    journal: '<path d="M6 3h13v18H6z"/><path d="M6 3v18M9.5 8h6M9.5 12h6"/>',
    bulb: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 1 3.5 10.9c-.7.5-1 1.2-1 2.1h-5c0-.9-.3-1.6-1-2.1A6 6 0 0 1 12 3z"/>',
    flask: '<path d="M10 3h4M11 3v5.5L5.8 18a2 2 0 0 0 1.8 3h8.8a2 2 0 0 0 1.8-3L13 8.5V3"/><path d="M8 14h8"/>',
    gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
    book: '<path d="M5 4a2 2 0 0 1 2-2h13v18H7a2 2 0 0 0-2 2z"/><path d="M5 20a2 2 0 0 1 2-2h13"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.2A2.6 2.6 0 1 1 12 12v1.5"/><circle cx="12" cy="17" r=".6" fill="currentColor"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".6" fill="currentColor"/>',
    lock: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15" r="1.4"/>',
    shield: '<path d="M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4.5"/>',
    share: '<circle cx="6" cy="12" r="2.6"/><circle cx="17.5" cy="5.5" r="2.6"/><circle cx="17.5" cy="18.5" r="2.6"/><path d="M8.3 10.8l6.9-4M8.3 13.2l6.9 4"/>',
    star: '<path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.6 9.7l5.8-.8z"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    reset: '<path d="M4.5 9a8 8 0 1 1-.6 5"/><polyline points="4 4 4.5 9 9.5 8.5"/>',
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    pause: '<path d="M9 5v14M15 5v14"/>',
    calc: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8.5 7.5h7"/><path d="M8.5 12h.01M12 12h.01M15.5 12h.01M8.5 15.5h.01M12 15.5h.01M15.5 15.5h.01"/>',
    ruler: '<path d="M3 17L17 3l4 4L7 21z"/><path d="M8 16l1.8 1.8M11.5 12.5l1.8 1.8M15 9l1.8 1.8"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
    calendar: '<rect x="4" y="5" width="16" height="16" rx="2"/><path d="M4 10h16M8 3v4M16 3v4"/>',
    gauge: '<path d="M4 15a8 8 0 1 1 16 0"/><path d="M12 15l4.5-5"/><path d="M3 19h18"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.7 2.6 4 5.7 4 9s-1.3 6.4-4 9c-2.7-2.6-4-5.7-4-9s1.3-6.4 4-9z"/>',
    compass: '<circle cx="12" cy="12" r="9"/><polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5"/>',
    sunrise: '<path d="M6 18a6 6 0 0 1 12 0"/><path d="M12 6V3M5.6 8.6L3.8 6.8M18.4 8.6l1.8-1.8M3 21h18M3 18h2M19 18h2"/>',
    cap: '<path d="M2.5 9.5L12 5l9.5 4.5L12 14z"/><path d="M6.5 11.5V16c0 1.7 2.5 3 5.5 3s5.5-1.3 5.5-3v-4.5M21.5 9.5V15"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    trend: '<polyline points="3 17 9 11 13 14 21 5"/><polyline points="15 5 21 5 21 11"/>',
    check: '<path d="M4.5 12.5l5 5L19.5 7"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    warn: '<path d="M12 4L2.8 20h18.4z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.2" r=".6" fill="currentColor"/>',
    crown: '<path d="M4 18h16M4 18L3 8l5.5 4L12 5l3.5 7L21 8l-1 10z"/>',
    layers: '<polygon points="12 3 21 8 12 13 3 8"/><path d="M3 13l9 5 9-5"/>',
  };
  window.FWIcon = function (name, opts) {
    const o = opts || {};
    const size = o.size || 22;
    const filled = o.filled ? ' fill="currentColor"' : ' fill="none"';
    return '<svg class="fwIcon" viewBox="0 0 24 24" width="' + size + '" height="' + size + '"' + filled +
      ' stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
      (P[name] || P.info) + '</svg>';
  };
  window.FWIconNames = Object.keys(P);
})();
