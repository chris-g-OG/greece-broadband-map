// Anonymous usage stats for the map's /stats page.
// Records which features people use, on what kind of device, and for how long.
// Never records search text, map positions, pins, speed-test locations, or anything typed.
// No cookies; a random per-tab session id lives in sessionStorage. Skipped entirely
// when the browser sends Do Not Track or Global Privacy Control.
(() => {
  if (!location.protocol.startsWith('http')) return;
  if (navigator.globalPrivacyControl || navigator.doNotTrack === '1' || window.doNotTrack === '1') return;
  const BB = window.BB;
  if (!BB) return;

  let sid = sessionStorage.getItem('bb_sid');
  if (!sid) { sid = Math.random().toString(36).slice(2, 12); sessionStorage.setItem('bb_sid', sid); }
  const t0 = performance.now();
  const at = () => Math.round((performance.now() - t0) / 1000);
  let queue = [], meta = null, sentEvents = 0;

  const send = (beacon) => {
    if (!queue.length && !meta) return;
    const body = JSON.stringify({ s: sid, m: meta || undefined, e: queue.splice(0, 60) });
    meta = null;
    if (beacon && navigator.sendBeacon) navigator.sendBeacon('usage', new Blob([body], { type: 'text/plain' }));
    else fetch('usage', { method: 'POST', body, keepalive: true }).catch(() => {});
  };
  const ev = (name, value) => {
    if (sentEvents++ > 400) return;   // hard stop for runaway loops
    queue.push([name, value ?? null, at()]);
    if (queue.length >= 40) send();
  };
  setInterval(() => queue.length && send(), 10000);

  // ---- first view: device + how they arrived ----
  const nav = performance.getEntriesByType?.('navigation')?.[0];
  const hash = new URLSearchParams(location.hash.slice(1));
  let ref = ''; try { ref = document.referrer ? new URL(document.referrer).hostname : ''; } catch {}
  const returning = localStorage.getItem('bb_seen') === '1';
  try { localStorage.setItem('bb_seen', '1'); } catch {}
  const metaNow = () => ({
    sw: screen.width, sh: screen.height, vw: innerWidth, vh: innerHeight, dpr: Math.round(devicePixelRatio * 10) / 10,
    touch: navigator.maxTouchPoints > 0, pwa: matchMedia('(display-mode: standalone)').matches,
    lang: (navigator.language || '').slice(0, 10), net: navigator.connection?.effectiveType || '',
    dark: matchMedia('(prefers-color-scheme: dark)').matches, ref: ref.slice(0, 60),
    link: hash.has('pin'), view: hash.has('map'), ret: returning,
  });
  meta = metaNow();
  ev('view');
  addEventListener('load', () => setTimeout(() => {
    const n = performance.getEntriesByType?.('navigation')?.[0] || nav;
    if (n) ev('load_ms', Math.round(n.loadEventEnd || n.domContentLoadedEventEnd || 0));
  }, 0));
  BB.whenReady?.().then(() => ev('map_ready', Math.round(performance.now())));
  setTimeout(() => send(), 3000);   // report the visit early, so quick bounces still count

  // ---- where the last "check this spot" came from ----
  let src = hash.has('pin') ? 'link' : null;
  const from = s => () => { src = s; };
  BB.on('report', () => { ev('report', src || 'other'); src = null; });

  // ---- clicks, matched by selector (first match wins) ----
  const CLICKS = [
    ['.tabs button', b => ['tab', b.dataset.tab]],
    ['#locBtn', () => (src = 'locate', ['locate'])],
    ['#hArea', () => ['hud_area']],
    ['#sugg button', () => (src = 'search', ['search_pick'])],
    ['#saveBtn', () => ['save_place']],
    ['#copyLink', () => ['copy_link']],
    ['#stRun', () => ['speedtest_start']],
    ['#stConn button', b => ['speedtest_conn', b.dataset.c]],
    ['#playBtn', () => ['timeline_play']],
    ['#basemaps button', b => ['basemap', b.dataset.b]],
    ['#themeBtn', () => ['theme']],
    ['#fiberFilter button', b => ['fiber_filter', b.dataset.v]],
    ['#areas .rrow, #muniBtn', () => ['area_open']],
    ['#areas .seg button', b => ['area_sort', b.dataset.o]],
    ['#showAll', () => ['area_show_all']],
    ['#saved [data-open]', () => (src = 'saved', ['saved_open'])],
    ['#saved [data-del]', () => ['saved_delete']],
    ['#checkAll', () => ['saved_check_all']],
    ['#notifBtn', () => ['notif_enable']],
    ['#cabCheck, #report .chipbtn, #cabEx', () => (src = 'cabinet', ['cabinet'])],
    ['#openBtn, #grab', () => ['panel_open']],
    ['#closeBtn', () => ['panel_close']],
    ['#clearPin', () => ['pin_clear']],
  ];
  document.addEventListener('click', e => {
    for (const [sel, f] of CLICKS) {
      const el = e.target.closest?.(sel);
      if (el) { const [n, v] = f(el); return ev(n, v); }
    }
  }, true);
  document.addEventListener('change', e => {
    const l = e.target.closest?.('input[data-layer]');
    if (l) ev('layer', `${l.dataset.layer}:${l.checked ? 'on' : 'off'}`);
    if (e.target.matches?.('input[data-op]')) ev('opacity', e.target.dataset.op);
    if (e.target.matches?.('input[data-min]')) ev('min_speed', e.target.dataset.min);
    if (e.target.id === 'areasToggle') ev('areas_layer', e.target.checked ? 'on' : 'off');
  }, true);

  // ---- search: that it was used, never what was typed ----
  const q = document.querySelector('#q');
  let typed = false;
  q?.addEventListener('input', () => { if (!typed) { typed = true; ev('search_type'); } });
  q?.addEventListener('keydown', e => { if (e.key === 'Enter') { src = 'search'; ev('search_enter'); typed = false; } });

  // ---- map gestures ----
  let maxZoom = 0, moves = 0;
  BB.map?.on('click', () => { if (!src) src = 'map'; ev('map_tap'); });
  BB.map?.on('moveend', () => { moves++; maxZoom = Math.max(maxZoom, BB.map.getZoom()); });

  // ---- speed test outcome (speed bucket only) and server/API failures ----
  const bucket = d => d < 10 ? '<10' : d < 30 ? '10-30' : d < 100 ? '30-100' : d < 300 ? '100-300' : d < 1000 ? '300-1000' : '1000+';
  const origFetch = window.fetch;
  let apiFails = 0;
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    const res = await origFetch(input, init);
    try {
      if (/(^|\/)speedtests$/.test(url) && init?.method === 'POST') {
        const d = JSON.parse(init.body || '{}');
        ev(res.ok ? 'speedtest_done' : 'speedtest_rejected', res.ok ? `${d.conn || 'other'}:${bucket(+d.down || 0)}` : String(res.status));
      } else if (/(^|\/)api\//.test(url) && !res.ok && apiFails++ < 5) ev('api_fail', String(res.status));
    } catch {}
    return res;
  };

  // ---- JS errors (message only) ----
  let errs = 0;
  addEventListener('error', e => { if (errs++ < 5) ev('js_error', String(e.message || 'error').slice(0, 80)); });
  addEventListener('unhandledrejection', e => { if (errs++ < 5) ev('js_error', String(e.reason?.message || e.reason || 'rejection').slice(0, 80)); });

  // ---- time actually spent looking at the page ----
  let visibleSince = document.hidden ? null : performance.now(), active = 0;
  const activeSecs = () => Math.round((active + (visibleSince != null ? performance.now() - visibleSince : 0)) / 1000);
  let ended = false;
  const finish = () => { if (ended) return; ended = true; ev('end', `${activeSecs()}|${Math.round(maxZoom * 10) / 10}|${moves}`); send(true); };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (visibleSince != null) active += performance.now() - visibleSince; visibleSince = null; finish(); }
    else { visibleSince = performance.now(); ended = false; }
  });
  addEventListener('pagehide', finish);
})();
