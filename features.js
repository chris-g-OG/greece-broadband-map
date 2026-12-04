// Extra features for the Greece Broadband Map:
//   1. cabinet / BEP search      2. saved addresses with change alerts
//   3. municipality stats         4. timeline (snapshots + quarterly records)
//   5. real speed tests vs claimed speeds
// Hooks into index.html through window.BB (see the "hook bus" there).
(() => {
const { map, state, $, $$, esc, SPEED, api } = BB;
const EMPTY = { type: 'FeatureCollection', features: [] };
const LS = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const fmtN = n => n == null ? '—' : Math.round(n).toLocaleString('en-US');
const pct = n => n == null ? '—' : `${(+n).toFixed(n >= 10 || n === 0 ? 0 : 1)}%`;
const mbps = n => n >= 1000 ? `${(n / 1000).toFixed(2)} Gbps` : n >= 100 ? `${Math.round(n)} Mbps` : `${(+n).toFixed(1)} Mbps`;
const classOf = v => v >= 1000 ? 8 : v >= 300 ? 7 : v >= 100 ? 6 : v >= 30 ? 5 : v >= 10 ? 4 : v >= 2 ? 3 : v >= 0.2 ? 2 : 1;
const CLASS_LO = [0, 0, 0.2, 2, 10, 30, 100, 300, 1000], CLASS_HI = [0, 0.2, 2, 10, 30, 100, 300, 1000, 10000];
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const distM = (a, b) => { const R = 6371000, r = Math.PI / 180, dLat = (b[1] - a[1]) * r, dLng = (b[0] - a[0]) * r * Math.cos((a[1] + b[1]) / 2 * r); return R * Math.hypot(dLat, dLng); };
const lazy = url => { let p; return () => p ||= fetch(url, { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }).catch(e => { p = null; throw e; }); };
const loadMunis = lazy('data/municipalities.geojson'), loadCabs = lazy('data/cabinets.json'),
      loadHist = lazy('data/history.json'), loadQuarters = lazy('data/fiber_quarters.json');
const noServer = !location.protocol.startsWith('http');
const NEED_SERVER = `<div class="note">This needs the local server. Run <code>python3 serve.py</code> and open <code>http://localhost:8765</code>.</div>`;
const NEED_BUILD = `<div class="note">No stats yet. Run <code>python3 build_stats.py</code> once (about 15 minutes), then reload.</div>`;

// small toast for alerts
const toast = (() => {
  const el = document.createElement('div'); el.className = 'toast glass'; document.body.appendChild(el);
  let t; return (html, ms = 6000) => { el.innerHTML = html; el.classList.add('show'); clearTimeout(t); t = setTimeout(() => el.classList.remove('show'), ms); el.onclick = () => el.classList.remove('show'); };
})();

// =====================================================================
// map sources & layers (rebuilt on every basemap change)
// =====================================================================
let muniFC = null, muniView = null, testsFC = EMPTY;
const VIRIDIS = ['#440154', '#414487', '#2a788e', '#22a884', '#7ad151', '#fde725'];
const visible = on => ({ visibility: on ? 'visible' : 'none' });

BB.use('sources', () => ({
  munis: { type: 'geojson', data: muniView || EMPTY },
  tests: { type: 'geojson', data: testsFC },
}));
BB.use('layersMid', () => [
  { id: 'muni-fill', type: 'fill', source: 'munis', layout: visible(state.areas), maxzoom: 12,
    paint: { 'fill-color': muniColor(), 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 6, 0.78, 9, 0.6, 11.5, 0] } },
]);
BB.use('layersTop', (font) => {
  const dark = BB.isDark() || state.base === 'satellite';
  return [
    { id: 'muni-line', type: 'line', source: 'munis', layout: visible(state.areas), maxzoom: 12,
      paint: { 'line-color': dark ? 'rgba(255,255,255,.35)' : 'rgba(15,23,42,.35)', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.4, 10, 1] } },
    { id: 'muni-hl', type: 'line', source: 'munis', filter: ['==', ['get', 'gid'], -1],
      paint: { 'line-color': BB.css('--accent'), 'line-width': 3 } },
    { id: 'cab-hl-fill', type: 'fill', source: 'copper', 'source-layer': 'a3a_wiredcoverareacopper', filter: cabFilter(),
      paint: { 'fill-color': BB.css('--accent'), 'fill-opacity': 0.18 } },
    { id: 'cab-hl-line', type: 'line', source: 'copper', 'source-layer': 'a3a_wiredcoverareacopper', filter: cabFilter(),
      paint: { 'line-color': BB.css('--accent'), 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.5, 15, 3.5] } },
    { id: 'cab-hl-label', type: 'symbol', source: 'copper', 'source-layer': 'a3a_wiredcoverareacopper', filter: cabFilter(), minzoom: 11,
      layout: { 'text-field': ['concat', 'KV ', ['get', 'coverid']], 'text-font': font, 'text-size': 13 },
      paint: { 'text-color': dark ? '#fff' : '#0f172a', 'text-halo-color': dark ? 'rgba(0,0,0,.85)' : 'rgba(255,255,255,.95)', 'text-halo-width': 2 } },
    { id: 'tests-pts', type: 'circle', source: 'tests', layout: visible(state.tests),
      paint: { 'circle-color': testColor(), 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 4, 12, 7, 16, 11],
               'circle-stroke-color': '#fff', 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 6, 1, 14, 2.5] } },
  ];
});
const testColor = () => ['step', ['get', 'down'], ...BB.ramp().flatMap((c, i) => i === 0 ? [c] : [CLASS_LO[i + 1], c])];

BB.on('apply', () => {
  if (!map.getLayer('muni-fill')) return;
  ['muni-fill', 'muni-line'].forEach(id => map.setLayoutProperty(id, 'visibility', state.areas ? 'visible' : 'none'));
  map.setLayoutProperty('tests-pts', 'visibility', state.tests ? 'visible' : 'none');
  if (state.tests) loadTests();
  if (state.areas && !muniFC) ensureMunis();
});
BB.on('styleReady', () => {
  if (muniView) map.getSource('munis').setData(muniView);
  if (selMuni) map.setFilter('muni-hl', ['==', ['get', 'gid'], selMuni]);
  if (state.tests) loadTests();
  if (state.areas) ensureMunis();
});

// =====================================================================
// 1. cabinet + BEP search
// =====================================================================
let cabs = null, cabSel = null;   // cabSel = {kind:'kv'|'exch', id}
function cabFilter() {
  if (!cabSel) return ['==', ['get', 'coverid'], '__none__'];
  if (cabSel.kind === 'kv') return ['==', ['to-string', ['get', 'coverid']], cabSel.id];
  const ex = cabSel.id;
  return ['any', ['==', ['to-string', ['get', 'coverid']], ex], ['==', ['slice', ['to-string', ['get', 'coverid']], 0, ex.length + 1], ex + '-']];
}
function setCabHighlight(sel) {
  cabSel = sel;
  ['cab-hl-fill', 'cab-hl-line', 'cab-hl-label'].forEach(id => map.getLayer(id) && map.setFilter(id, cabFilter()));
}
async function ensureCabs() {
  if (cabs || noServer) return cabs;
  try { const j = await loadCabs(); cabs = j.cabinets; } catch { cabs = null; }
  return cabs;
}
$('#q').addEventListener('focus', () => { ensureCabs(); ensureMunis(); }, { once: true });

const muniName = gid => muniFC?.features.find(f => f.properties.gid === gid)?.properties.name;
function cabSub(id, c) {
  const [ex, kv] = id.split('-');
  return [kv ? `Street cabinet ${kv} · exchange ${ex}` : `Exchange ${ex} direct lines`, c?.[7] != null && muniName(c[7]), c?.[6] ? `up to ${SPEED[c[6]]}` : null].filter(Boolean).join(' · ');
}
BB.use('search', v => {
  const m1 = v.match(/^\s*(?:kv|καφαο|καφάο|cab(?:inet)?)?\s*(\d{1,4})\s*[-/]\s*(\d{0,4})\s*$/i);
  const m2 = v.match(/^\s*(?:kv|καφαο|καφάο|cab(?:inet)?|exch(?:ange)?|αστικο|αστικό|κέντρο|κεντρο)\s*(\d{1,4})\s*$/i);
  if (!m1 && !m2) return [];
  if (!cabs) { ensureCabs().then(c => c && $('#q').dispatchEvent(new Event('input'))); return [{ label: 'Loading cabinet list…', sub: noServer ? 'Needs serve.py' : '', ll: null }]; }
  const out = [];
  if (m2) {
    const ex = m2[1]; const kids = Object.keys(cabs).filter(k => k.startsWith(ex + '-'));
    if (kids.length || cabs[ex]) out.push({ label: `Exchange ${ex}`, sub: `${kids.length} street cabinets${cabs[ex] ? ' + direct lines' : ''}`, action: () => showExchange(ex) });
    kids.sort((a, b) => +a.split('-')[1] - +b.split('-')[1]).slice(0, 6).forEach(k => out.push({ label: `KV ${k}`, sub: cabSub(k, cabs[k]), action: () => showCabinet(k) }));
  } else {
    const pre = `${m1[1]}-${m1[2]}`;
    const exact = cabs[pre] ? [pre] : [];
    const more = Object.keys(cabs).filter(k => k !== pre && k.startsWith(pre)).sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 7 - exact.length);
    [...exact, ...more].forEach(k => out.push({ label: `KV ${k}`, sub: cabSub(k, cabs[k]), action: () => showCabinet(k) }));
    if (!out.length) out.push({ label: `No cabinet ${pre}`, sub: 'Check the number, e.g. KV 442-206', ll: null });
  }
  return out;
});

// fiber BEP ids look like WPTS1_R16_BEP00212, B04420419, FEVM1_0301081, 633393123.
// People usually know only the tail ("BEP00212"), which many exchanges share, so match
// partial ids too and list the closest ones first.
const normGr = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/^Δ\.\s*/, '').trim();
function muniCentre(name) {
  const n = normGr(name); if (!n || !muniFC) return null;
  const f = muniFC.features.find(f => normGr(f.properties.name) === n); if (!f) return null;
  let w = 180, s = 90, e = -180, no = -90;
  const walk = c => typeof c[0] === 'number' ? (w = Math.min(w, c[0]), e = Math.max(e, c[0]), s = Math.min(s, c[1]), no = Math.max(no, c[1])) : c.forEach(walk);
  walk(f.geometry.coordinates); return [(w + e) / 2, (s + no) / 2];
}
BB.use('searchAsync', async raw => {
  const toks = raw.trim().toUpperCase().split(/[\s_\-]+/).filter(Boolean);
  const v = toks.join('_');
  if (!/^(?=.*\d)[A-Z0-9_]{5,30}$/.test(v) || /^\d{1,6}$/.test(v) || toks.length > 4) return [];
  if (/^[A-Z]{3,}$/.test(toks[0]) && /^\d{1,4}[A-Z]?$/.test(toks[toks.length - 1]) && !/BEP/.test(v)) return [];  // "ermou 28" is an address
  const sel = '&select=coverid,address';
  let r = await api(`a3b_coverpointftthcoax?coverid=eq.${encodeURIComponent(v)}${sel}`);
  if (toks.length > 1 && (!Array.isArray(r) || !r.length)) r = await api(`a3b_coverpointftthcoax?coverid=like.*${toks.map(encodeURIComponent).join('*')}${sel}&limit=200`);
  if (!Array.isArray(r) || !r.length) {  // the API returns at most 200 rows per call
    r = [];
    for (let off = 0; off < 1000; off += 200) {
      const page = await api(`a3b_coverpointftthcoax?coverid=like.*${encodeURIComponent(v)}${sel}&order=coverid&limit=200&offset=${off}`);
      if (!Array.isArray(page)) break; r.push(...page); if (page.length < 200) break;
    }
  }
  if ((!Array.isArray(r) || !r.length) && v.length >= 6) r = await api(`a3b_coverpointftthcoax?coverid=like.*${encodeURIComponent(v)}*${sel}&limit=200`);
  if (!Array.isArray(r) || !r.length) return [];
  await ensureMunis();
  const c = map.getCenter(), here = [c.lng, c.lat];
  const rows = r.map(x => {
    const parts = String(x.address || '').split(',');
    const muni = parts[parts.length - 1] || '';
    const mc = muniCentre(muni);
    return { ...x, muni, d: mc ? distM(here, mc) : 1e9 };
  }).sort((a, b) => a.d - b.d || a.coverid.localeCompare(b.coverid));
  const shown = rows.slice(0, 8);
  const out = shown.map(x => {
    const addr = BB.fmtAddr(x.address).split(' · ')[0];
    return { label: `Box ${x.coverid}`, sub: addr, action: () => goToBox(x.coverid, x.address) };
  });
  if (rows.length > shown.length) out.push({ label: `${rows.length.toLocaleString()}${rows.length >= 1000 ? '+' : ''} boxes match ${v}`, sub: 'Closest to the map shown first. Type the full ID (e.g. ' + rows[0].coverid + ') to narrow it down.', ll: null });
  return out;
});
// put the pin on the box itself: geocode the address (several candidates), then confirm by
// finding that exact box in the official fiber tiles around each candidate
async function nominatim(q) {
  try {
    const j = await (await fetch(`https://nominatim.openstreetmap.org/search?format=json&countrycodes=gr&limit=6&q=${encodeURIComponent(q)}`)).json();
    return Array.isArray(j) ? j.map(x => [+x.lon, +x.lat]) : [];
  } catch { return []; }
}
const pause = ms => new Promise(r => setTimeout(r, ms));
async function postcodeCentre(pc) {
  if (!/^\d{5}$/.test(pc)) return null;
  try {
    const j = await (await fetch(`https://nominatim.openstreetmap.org/search?format=json&countrycodes=gr&limit=1&postalcode=${pc}`)).json();
    return j?.[0] ? [+j[0].lon, +j[0].lat] : null;
  } catch { return null; }
}
async function goToBox(id, address) {
  toast(`Finding box <b>${esc(id)}</b>…`, 30000);
  const parts = String(address || '').split(',').map(x => x.trim());
  const pc = parts[0], muni = normGr(parts[parts.length - 1]);
  const street = (parts[1] || '').replace(/\s*\(.*?\)\s*/g, ' ').trim(), no = (parts[2] || '').trim();
  const sa = [street, no].filter(Boolean).join(' ');
  const centre = await postcodeCentre(pc) || muniCentre(muni);
  const cands = [];
  for (const q of [...new Set([sa && `${sa}, ${pc}`, sa && muni && `${sa}, ${muni}`].filter(Boolean))]) {
    await pause(1100);  // Nominatim usage policy: max 1 request per second
    for (const c of await nominatim(q)) if ((!centre || distM(centre, c) < 6000) && !cands.some(o => distM(o, c) < 500)) cands.push(c);
    if (cands.length) break;
  }
  if (centre) cands.sort((x, y) => distM(centre, x) - distM(centre, y));
  // look around the street match first, then widen around the postcode
  const spots = [...cands.slice(0, 3).map(c => [c, 1]), ...(centre ? [[centre, 3]] : [])];
  for (const [c, r] of spots) {
    const exact = await findBoxNear(id, c, r);
    if (exact) { toast(`Box <b>${esc(id)}</b> found.`, 4000); return BB.inspect(exact, { fly: true, label: `Box ${id}, ${BB.fmtAddr(address).split(' · ')[0]}` }); }
  }
  const ll = cands[0] || centre;
  if (!ll) return toast(`Box ${esc(id)} is at <b>${esc(BB.fmtAddr(address))}</b>, but that address couldn't be placed on the map.`);
  toast(`Box <b>${esc(id)}</b>: couldn't pinpoint the box itself, showing its street address instead.`, 7000);
  BB.inspect(ll, { fly: true, label: `Box ${id}, ${BB.fmtAddr(address).split(' · ')[0]}` });
}
// search z15 fiber tiles in growing square rings (radius in tiles, ~1 km each) around a point
const tileCache = new Map();
async function findBoxNear(id, [lng, lat], maxR = 1) {
  const z = 15, [fx, fy] = tileXY(lng, lat, z), tx = Math.floor(fx), ty = Math.floor(fy);
  for (let r = 0; r <= maxR; r++) {
    const ring = [];
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) if (Math.max(Math.abs(dx), Math.abs(dy)) === r) ring.push([tx + dx, ty + dy]);
    const tiles = await Promise.all(ring.map(([x, y]) => {
      const k = `${x}/${y}`;
      if (!tileCache.has(k)) tileCache.set(k, fetchTile('a3b_coverpointftthcoax3', z, x, y));
      return tileCache.get(k).catch(() => { tileCache.delete(k); return null; }).then(L => [L, x, y]);
    }));
    for (const [L, x, y] of tiles) if (L) for (const f of L.features) if (String(f.props.coverid) === id && f.rings[0]?.[0])
      return toLL(z, x, y, L.extent, ...f.rings[0][0]);
  }
  return null;
}

// near: [lng,lat] to bias towards; results further than maxKm from it are rejected
async function geocode(q, near = null, maxKm = 25) {
  try {
    const bias = near ? `&lat=${near[1]}&lon=${near[0]}&zoom=12&location_bias_scale=0.1` : '';
    const j = await (await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5&bbox=19.3,34.7,29.7,41.8${bias}`)).json();
    const fs = (j.features || []).map(f => f.geometry.coordinates);
    return (near ? fs.find(c => distM(near, c) <= maxKm * 1000) : fs[0]) || null;
  } catch { return null; }
}

async function showCabinet(id) {
  await ensureCabs(); ensureMunis();
  const c = cabs?.[id];
  if (!c) return toast(`Cabinet ${esc(id)} not found.`);
  setCabHighlight({ kind: 'kv', id });
  map.fitBounds([[c[2], c[3]], [c[4], c[5]]], { padding: 70, maxZoom: 16, duration: 1200 });
  BB.showTab('report'); if (BB.mobileView()) BB.setCollapsed(false);
  const [ex, kv] = id.split('-');
  const siblings = Object.keys(cabs).filter(k => k.startsWith(ex + '-') && k !== id).sort((a, b) => +a.split('-')[1] - +b.split('-')[1]);
  $('#report').innerHTML = `<div class="rep-h"><div><div class="addr">${kv ? `Street cabinet KV ${esc(kv)}` : `Exchange ${esc(ex)} direct lines`}</div>
      <div class="coords">${c[7] != null ? esc(muniName(c[7]) || '') + ' · ' : ''}${c[1].toFixed(5)}, ${c[0].toFixed(5)}</div></div>
      <button class="iconbtn" id="cabClose" title="Clear"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg></button></div>
    <div class="summary"><div class="tile"><span>Exchange</span><b>${esc(ex)}</b></div><div class="tile"><span>Cabinet</span><b>${esc(kv || '—')}</b></div>
      <div class="tile ${c[6] >= 6 ? 'good' : c[6] >= 4 ? 'mid' : 'bad'}"><span>Best copper</span><b>${esc(SPEED_SHORT(c[6]))}</b></div></div>
    <div class="sec"><div class="sec-h">Providers on this cabinet</div><div class="sec-b" id="cabOps"><div class="skel"></div><div class="skel" style="width:70%"></div></div></div>
    <dl class="kv" style="margin:4px 0 10px"><dt>Area served</dt><dd>${c[8] < 1 ? Math.round(c[8] * 100) + ' ha' : c[8].toFixed(1) + ' km²'}</dd>
      <dt>Same exchange</dt><dd>${siblings.length} other cabinets · <a href="#" id="cabEx" style="color:var(--accent)">show all on map</a></dd></dl>
    <div class="chips">${siblings.slice(0, 40).map(k => `<button class="chipbtn" data-k="${esc(k)}">${esc(k.split('-')[1])}</button>`).join('')}${siblings.length > 40 ? `<span class="note">+${siblings.length - 40} more</span>` : ''}</div>
    <div class="row-actions"><button class="btn primary" id="cabCheck">Full report for a spot here</button></div>
    <div class="note" style="margin-top:8px">The exchange/cabinet reading of the area ID (e.g. 442-206) is inferred from its format; the official site doesn't label it.</div>`;
  $('#cabClose').onclick = () => { setCabHighlight(null); $('#report').innerHTML = ''; BB.showTab('layers'); };
  $('#cabEx').onclick = e => { e.preventDefault(); showExchange(ex); };
  $('#cabCheck').onclick = () => { setCabHighlight({ kind: 'kv', id }); BB.inspect([c[0], c[1]], { fly: true }); };
  $$('#report .chipbtn').forEach(b => b.onclick = () => showCabinet(b.dataset.k));
  const ops = await api(`a4a_wiredservice_distinct?coverid=eq.${encodeURIComponent(id)}&select=servprov(name:short_name),infrprov(name:short_name),maxdown(description),maxup(description)`);
  const el = $('#cabOps'); if (!el) return;
  if (!Array.isArray(ops)) { el.innerHTML = noServer ? NEED_SERVER : '<div class="note">Couldn\'t load providers right now.</div>'; return; }
  const rows = BB.groupBest(ops, r => r.maxdown?.description);
  el.innerHTML = rows.length ? `<table><tr><th>Provider</th><th>Network</th><th>Max speed</th></tr>${rows.map(r =>
    `<tr><td><b>${esc(r.servprov?.name)}</b></td><td>${esc(r.infrprov?.name)}</td><td class="num"><b>↓ ${esc(BB.prettySpeed(r.maxdown?.description))}</b><div class="note">↑ ${esc(BB.prettySpeed(r.maxup?.description))}</div></td></tr>`).join('')}</table>`
    : '<div class="note">No provider details published for this cabinet.</div>';
}
const SPEED_SHORT = c => c ? BB.SPEED_HUD[c] + ' Mbps' : '—';
async function showExchange(ex) {
  await ensureCabs();
  const ids = Object.keys(cabs).filter(k => k === ex || k.startsWith(ex + '-'));
  if (!ids.length) return toast(`Exchange ${esc(ex)} not found.`);
  let w = 180, s = 90, e = -180, n = -90;
  for (const k of ids) { const c = cabs[k]; w = Math.min(w, c[2]); s = Math.min(s, c[3]); e = Math.max(e, c[4]); n = Math.max(n, c[5]); }
  setCabHighlight({ kind: 'exch', id: ex });
  map.fitBounds([[w, s], [e, n]], { padding: 60, maxZoom: 15, duration: 1200 });
  BB.showTab('report');
  const dist = Array(9).fill(0); ids.forEach(k => dist[cabs[k][6]]++);
  $('#report').innerHTML = `<div class="rep-h"><div><div class="addr">Exchange ${esc(ex)}</div><div class="coords">${ids.length} copper areas${cabs[ids[0]][7] != null ? ' · ' + esc(muniName(cabs[ids[0]][7]) || '') : ''}</div></div>
      <button class="iconbtn" id="cabClose" title="Clear"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg></button></div>
    <h3>Cabinets by best speed</h3>${distBar(dist.slice(1).map(v => v / ids.length * 100))}
    <h3>Street cabinets</h3><div class="chips">${ids.filter(k => k.includes('-')).sort((a, b) => +a.split('-')[1] - +b.split('-')[1]).map(k =>
      `<button class="chipbtn" data-k="${esc(k)}" style="border-color:var(--s${cabs[k][6]})">${esc(k.split('-')[1])}</button>`).join('')}</div>
    <div class="note" style="margin-top:8px">Chip outline colour = best copper speed on that cabinet.</div>`;
  $('#cabClose').onclick = () => { setCabHighlight(null); $('#report').innerHTML = ''; BB.showTab('layers'); };
  $$('#report .chipbtn').forEach(b => b.onclick = () => showCabinet(b.dataset.k));
}
// Clear the cabinet highlight once the user inspects a spot outside it
BB.on('report', () => { if (cabSel?.kind === 'exch') setCabHighlight(null); });

// =====================================================================
// 3 + 4. municipality stats & timeline
// =====================================================================
const METRICS = {
  fiber:     { label: 'Fiber buildings', short: 'Fiber bldgs', fmt: fmtN, hi: true },
  fiberDens: { label: 'Fiber buildings per km²', short: 'Fiber / km²', fmt: v => v == null ? '—' : (+v).toFixed(v < 10 ? 1 : 0), hi: true },
  connPct:   { label: 'Fiber take-up (% connected)', short: '% connected', fmt: pct, hi: true },
  cu100:     { label: 'Copper ≥100 Mbps (share of served area)', short: 'Copper ≥100', fmt: pct, hi: true },
  mob100:    { label: 'Mobile ≥100 Mbps (share of 1 km cells)', short: 'Mobile ≥100', fmt: pct, hi: true },
  mobNone:   { label: 'No mobile coverage (share of cells)', short: 'No mobile', fmt: pct, hi: false },
  growth:    { label: 'New fiber buildings since first snapshot', short: 'Fiber growth', fmt: v => v == null ? '—' : (v >= 0 ? '+' : '') + fmtN(v), hi: true, needsHistory: true },
};
const A = { metric: LS.get('bbmap-metric', 'fiber'), order: 'top', filter: '', snap: null, showAll: false };
if (!METRICS[A.metric]) A.metric = 'fiber';
let hist = null, quarters = null, selMuni = null, breaks = null, rankCache = {};

async function ensureMunis() {
  if (muniFC) return muniFC;
  if (noServer) return null;
  try {
    muniFC = await loadMunis();
    [hist, quarters] = await Promise.all([loadHist().catch(() => null), loadQuarters().catch(() => null)]);
    A.snap = hist ? hist.snapshots.length - 1 : null;
    buildView();
    attachTestsToMunis();
    return muniFC;
  } catch (e) { muniFC = null; return null; }
}
function buildView() {
  const snaps = hist?.snapshots || [];
  const cur = snaps[A.snap], first = snaps[0];
  const feats = muniFC.features.map(f => {
    const p = { ...f.properties };
    if (cur && A.snap !== snaps.length - 1) {
      const v = cur.m[p.gid];
      if (v) { [p.fiber, p.conn, p.cu100, p.mob100] = v; p.connPct = p.fiber ? +(100 * p.conn / p.fiber).toFixed(1) : null; p.fiberDens = p.area ? +(p.fiber / p.area).toFixed(1) : 0; }
    }
    p.growth = snaps.length > 1 && first?.m[p.gid] ? p.fiber - first.m[p.gid][0] : null;
    return { ...f, properties: p };
  });
  muniView = { type: 'FeatureCollection', features: feats };
  rankCache = {};
  computeBreaks();
  if (map.getSource('munis')) { map.getSource('munis').setData(muniView); map.setPaintProperty('muni-fill', 'fill-color', muniColor()); }
}
function computeBreaks() {
  const vals = muniView.features.map(f => f.properties[A.metric]).filter(v => v != null && isFinite(v)).sort((a, b) => a - b);
  if (!vals.length) { breaks = null; return; }
  const q = i => vals[Math.min(vals.length - 1, Math.floor(vals.length * i / 6))];
  breaks = [1, 2, 3, 4, 5].map(q);
  for (let i = 1; i < breaks.length; i++) if (breaks[i] <= breaks[i - 1]) breaks[i] = breaks[i - 1] + 1e-6;
}
function muniColor() {
  if (!breaks) return 'rgba(0,0,0,0)';
  const pal = METRICS[A.metric].hi ? VIRIDIS : [...VIRIDIS].reverse();
  return ['case', ['==', ['typeof', ['get', A.metric]], 'number'],
    ['step', ['get', A.metric], pal[0], ...breaks.flatMap((b, i) => [b, pal[i + 1]])], 'rgba(128,128,128,.25)'];
}
function ranking(metric) {
  if (rankCache[metric]) return rankCache[metric];
  const hi = METRICS[metric].hi;
  const list = muniView.features.map(f => f.properties).filter(p => p[metric] != null).sort((a, b) => hi ? b[metric] - a[metric] : a[metric] - b[metric]);
  const pos = new Map(list.map((p, i) => [p.gid, i + 1]));
  return rankCache[metric] = { list, pos };
}
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const GL = { α: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', ζ: 'z', η: 'i', θ: 'th', ι: 'i', κ: 'k', λ: 'l', μ: 'm', ν: 'n', ξ: 'x', ο: 'o', π: 'p', ρ: 'r', σ: 's', ς: 's', τ: 't', υ: 'y', φ: 'f', χ: 'ch', ψ: 'ps', ω: 'o' };
const latin = s => norm(s).replace(/[α-ω]/g, c => GL[c] || c);
const EN = { athens: 'αθηναιων', thessaloniki: 'θεσσαλονικης', salonica: 'θεσσαλονικης', patras: 'πατρεων', piraeus: 'πειραιως', heraklion: 'ηρακλειου', iraklio: 'ηρακλειου', larissa: 'λαρισαιων', volos: 'βολου', ioannina: 'ιωαννιτων', chania: 'χανιων', rhodes: 'ροδου', corfu: 'κερκυρας', kalamata: 'καλαματας', kavala: 'καβαλας', serres: 'σερρων', alexandroupoli: 'αλεξανδρουπολης', mykonos: 'μυκονου', santorini: 'θηρας' };
const simp = s => s.replace(/y/g, 'i').replace(/(.{3,}?)[aeiou]+$/, '$1');
const matches = (name, q) => {
  if (!q) return true;
  const n = norm(name), l = latin(name), qq = norm(q).trim(), ql = latin(q).trim();
  const en = Object.entries(EN).find(([k]) => k.startsWith(qq) && qq.length >= 3);
  if (en && n.startsWith(en[1])) return true;
  return n.includes(qq) || l.includes(ql) || l.replace(/y/g, 'i').includes(simp(ql)) || simp(l).includes(simp(ql));
};

const legendHtml = () => {
  if (!breaks) return '';
  const pal = METRICS[A.metric].hi ? VIRIDIS : [...VIRIDIS].reverse(), f = METRICS[A.metric].fmt;
  return `<div class="mlegend"><div class="bar">${pal.map(c => `<i style="background:${c}"></i>`).join('')}</div>
    <div class="lbl"><span>low</span>${breaks.map(b => `<span>${esc(f(b))}</span>`).join('')}<span>high</span></div></div>`;
};
function distBar(dist, none) {
  const segs = dist.map((v, i) => v > 0 ? `<i style="width:${v}%;background:var(--s${i + 1})" title="${SPEED[i + 1]}: ${v.toFixed(1)}%"></i>` : '').join('');
  return `<div class="dist">${none ? `<i style="width:${none}%;background:var(--line)" title="No coverage: ${none.toFixed(1)}%"></i>` : ''}${segs}</div>
    <div class="legend-labels"><span>${none ? 'none · ' : ''}slow</span><span>fast (1 Gbps+)</span></div>`;
}
function sparkline(values, w = 300, h = 44) {
  if (values.length < 2) return '';
  const min = Math.min(...values), max = Math.max(...values), sx = i => 4 + i * (w - 8) / (values.length - 1), sy = v => h - 6 - (max === min ? 0.5 : (v - min) / (max - min)) * (h - 14);
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${sx(i).toFixed(1)},${sy(v).toFixed(1)}`).join('');
  return `<svg viewBox="0 0 ${w} ${h}" class="spark"><path d="${d}" fill="none" stroke="var(--accent)" stroke-width="2"/>${values.map((v, i) => `<circle cx="${sx(i)}" cy="${sy(v)}" r="2.5" fill="var(--accent)"/>`).join('')}</svg>`;
}
function quarterChart(qs) {
  if (!qs?.length) return '';
  const max = Math.max(...qs.map(q => q.n), 1), w = 320, h = 120, bw = (w - 10) / qs.length;
  const bars = qs.map((q, i) => { const bh = q.n / max * (h - 34); return `<g><title>${q.q}: ${fmtN(q.n)} records</title>
    <rect x="${5 + i * bw + 2}" y="${h - 18 - bh}" width="${Math.max(2, bw - 4)}" height="${Math.max(q.n ? 1.5 : 0, bh)}" rx="2" fill="var(--accent)"/>
    ${q.n ? `<text x="${5 + i * bw + bw / 2}" y="${h - 22 - bh}" text-anchor="middle" class="ctext">${q.n >= 1000 ? Math.round(q.n / 1000) + 'k' : q.n}</text>` : ''}
    <text x="${5 + i * bw + bw / 2}" y="${h - 5}" text-anchor="middle" class="ctext">${q.q.replace(/^20(\d\d) /, "'$1 ")}</text></g>`; }).join('');
  return `<svg viewBox="0 0 ${w} ${h}" class="qchart">${bars}<line x1="5" x2="${w - 5}" y1="${h - 18}" y2="${h - 18}" stroke="var(--line)"/></svg>`;
}

async function renderAreas() {
  const el = $('#areas');
  if (noServer) { el.innerHTML = NEED_SERVER; return; }
  if (!muniFC) { el.innerHTML = '<div class="empty"><span class="spin"></span><div>Loading municipality stats…</div></div>'; await ensureMunis(); }
  if (!muniFC) { el.innerHTML = NEED_BUILD; return; }
  const nat = muniFC.national || {}, snaps = hist?.snapshots || [];
  const metricOpts = Object.entries(METRICS).filter(([, m]) => !m.needsHistory || snaps.length > 1)
    .map(([k, m]) => `<option value="${k}" ${k === A.metric ? 'selected' : ''}>${esc(m.label)}</option>`).join('');
  const { list } = ranking(A.metric);
  const ordered = A.order === 'top' ? list : [...list].reverse();
  const filtered = ordered.filter(p => matches(p.name, A.filter));
  const shown = A.showAll || A.filter ? filtered : filtered.slice(0, 25);
  const maxV = Math.max(...list.map(p => Math.abs(p[A.metric]) || 0), 1);
  const M = METRICS[A.metric];
  const pos = ranking(A.metric).pos;

  el.innerHTML = `
    <div class="summary four">
      <div class="tile"><span>Fiber bldgs</span><b>${(nat.fiber / 1e6).toFixed(2)}M</b></div>
      <div class="tile"><span>Connected</span><b>${pct(100 * nat.conn / nat.fiber)}</b></div>
      <div class="tile"><span>Copper ≥100</span><b>${pct(nat.cu100)}</b></div>
      <div class="tile"><span>Mobile ≥100</span><b>${pct(nat.mob100)}</b></div>
    </div>
    <div id="muniDetail"></div>
    <div class="card ${state.areas ? '' : 'off'}" style="margin-bottom:10px">
      <div class="card-h"><div class="name">Colour the map<small>Municipalities shaded by the metric below</small></div>
        <label class="switch"><input type="checkbox" id="areasToggle" ${state.areas ? 'checked' : ''}><span></span></label></div>
      <div class="card-body">${legendHtml()}</div>
    </div>
    <select id="metricSel" class="select">${metricOpts}</select>
    <div style="display:flex;gap:8px;margin:8px 0">
      <input id="muniFilter" class="input" placeholder="Find a municipality (Greek or Latin)" value="${esc(A.filter)}">
      <div class="seg" style="flex:none"><button data-o="top" class="${A.order === 'top' ? 'on' : ''}">Best</button><button data-o="bottom" class="${A.order === 'bottom' ? 'on' : ''}">Worst</button></div>
    </div>
    <div class="rank">${shown.map(p => `<button class="rrow ${p.gid === selMuni ? 'sel' : ''}" data-g="${p.gid}">
        <span class="rpos">${pos.get(p.gid)}</span><span class="rname">${esc(p.name)}</span><span class="rval">${esc(M.fmt(p[A.metric]))}</span>
        <i class="rbar" style="width:${Math.max(1, Math.abs(p[A.metric]) / maxV * 100)}%"></i></button>`).join('') || '<div class="note">No match.</div>'}</div>
    ${!A.showAll && !A.filter && filtered.length > 25 ? `<button class="btn" id="showAll" style="width:100%;margin-top:6px">Show all ${filtered.length}</button>` : ''}

    <h3>Timeline</h3>
    ${snaps.length > 1 ? `<div class="ctl" style="grid-template-columns:auto 1fr auto"><button class="iconbtn" id="playBtn" title="Play">▶</button>
        <input type="range" id="snapSel" min="0" max="${snaps.length - 1}" value="${A.snap}"><output>${esc(snaps[A.snap].date)}</output></div>
        <div class="note">The map and ranking show the selected snapshot.</div>
        <div class="note" style="margin-top:6px"><b>Fiber buildings in Greece per snapshot</b></div>${sparkline(snaps.map(s => s.national.fiber))}`
      : `<div class="note">Snapshot ${esc(snaps[0]?.date || muniFC.generated)} is the first one. Each time <code>build_stats.py</code> runs (monthly is a good rhythm) it adds a snapshot, and a slider appears here to replay how fiber spread per municipality.</div>`}
    ${quarters?.quarters?.length ? `<div class="note" style="margin:10px 0 2px"><b>New fiber (FTTH) offers registered per quarter</b>, all of Greece</div>${quarterChart(quarters.quarters)}
      <div class="note">From the service start dates in the official database (records begin ${esc(quarters.range.min_date)}). They come in batches when operators file, so they show filing activity more than construction.</div>` : ''}
    <div class="note" style="margin-top:10px">Fiber counts per municipality are counted from the official building tiles (matched to the exact national total). Data built ${esc(muniFC.generated)}.</div>`;

  $('#areasToggle').onchange = e => { state.areas = e.target.checked; BB.applyAll(); renderAreas(); };
  $('#metricSel').onchange = e => { A.metric = e.target.value; LS.set('bbmap-metric', A.metric); computeBreaks(); if (map.getLayer('muni-fill')) map.setPaintProperty('muni-fill', 'fill-color', muniColor()); renderAreas(); };
  const mf = $('#muniFilter');
  mf.oninput = () => { A.filter = mf.value; const s = mf.selectionStart; renderAreas().then(() => { const n = $('#muniFilter'); n.focus(); n.setSelectionRange(s, s); }); };
  $$('#areas .seg button').forEach(b => b.onclick = () => { A.order = b.dataset.o; renderAreas(); });
  $$('#areas .rrow').forEach(b => b.onclick = () => selectMuni(+b.dataset.g, true));
  $('#showAll') && ($('#showAll').onclick = () => { A.showAll = true; renderAreas(); });
  const ss = $('#snapSel');
  if (ss) {
    ss.oninput = () => { A.snap = +ss.value; buildView(); renderAreas(); };
    $('#playBtn').onclick = () => playTimeline();
  }
  if (selMuni) renderMuniDetail();
}
let playing = null;
function playTimeline() {
  if (playing) { clearInterval(playing); playing = null; return; }
  if (!state.areas) { state.areas = true; BB.applyAll(); }
  A.snap = 0; buildView(); renderAreas();
  playing = setInterval(() => {
    if (A.snap >= hist.snapshots.length - 1) { clearInterval(playing); playing = null; return; }
    A.snap++; buildView(); renderAreas();
  }, 1200);
}

function selectMuni(gid, fit) {
  selMuni = gid;
  if (map.getLayer('muni-hl')) map.setFilter('muni-hl', ['==', ['get', 'gid'], gid]);
  const f = muniView.features.find(x => x.properties.gid === gid);
  if (fit && f) {
    let w = 180, s = 90, e = -180, n = -90;
    const walk = c => typeof c[0] === 'number' ? (w = Math.min(w, c[0]), e = Math.max(e, c[0]), s = Math.min(s, c[1]), n = Math.max(n, c[1])) : c.forEach(walk);
    walk(f.geometry.coordinates);
    map.fitBounds([[w, s], [e, n]], { padding: 50, maxZoom: 12, duration: 1000 });
  }
  BB.showTab('areas');
  renderAreas().then(() => $('#muniDetail')?.scrollIntoView({ block: 'nearest' }));
}
function renderMuniDetail() {
  const el = $('#muniDetail'); if (!el) return;
  const f = muniView.features.find(x => x.properties.gid === selMuni); if (!f) return;
  const p = f.properties, N = muniView.features.length;
  const r = k => { const { pos } = ranking(k); return pos.has(p.gid) ? `#${pos.get(p.gid)} of ${N}` : '—'; };
  const snaps = hist?.snapshots || [];
  const series = snaps.map(s => s.m[p.gid]?.[0]).filter(v => v != null);
  const t = p.tests || [];
  const tstat = t.length ? (() => {
    const by = {}; t.forEach(x => (by[x.conn] ||= []).push(x.down));
    return Object.entries(by).map(([k, v]) => `${k}: median ↓ ${mbps(median(v))} (${v.length})`).join(' · ');
  })() : null;
  el.innerHTML = `<div class="sec muni"><div class="sec-h">${esc(p.name)}<span class="badge">${fmtN(p.area)} km²</span>
      <button class="iconbtn sm" id="muniClose" title="Close">✕</button></div><div class="sec-b">
    <div class="summary four">
      <div class="tile"><span>Fiber bldgs</span><b>${fmtN(p.fiber)}</b><em>${r('fiber')}</em></div>
      <div class="tile"><span>Connected</span><b>${pct(p.connPct)}</b><em>${r('connPct')}</em></div>
      <div class="tile"><span>Copper ≥100</span><b>${pct(p.cu100)}</b><em>${r('cu100')}</em></div>
      <div class="tile"><span>Mobile ≥100</span><b>${pct(p.mob100)}</b><em>${r('mob100')}</em></div>
    </div>
    <div class="note"><b>Copper</b>, share of served area by best speed</div>${distBar(p.cuDist || [])}
    <div class="note" style="margin-top:8px"><b>Mobile</b>, share of ${fmtN(p.cells)} 1 km cells by best speed</div>${distBar(p.mobDist || [], p.mobNone)}
    <dl class="kv" style="margin-top:10px"><dt>Fiber density</dt><dd>${METRICS.fiberDens.fmt(p.fiberDens)} buildings/km² · ${r('fiberDens')}</dd>
      <dt>Speed tests</dt><dd>${t.length ? esc(tstat) : 'none yet'}</dd>
      ${series.length > 1 ? `<dt>Fiber trend</dt><dd>${sparkline(series, 200, 36)}</dd>` : ''}</dl>
  </div></div>`;
  $('#muniClose').onclick = () => { selMuni = null; map.getLayer('muni-hl') && map.setFilter('muni-hl', ['==', ['get', 'gid'], -1]); el.innerHTML = ''; renderAreas(); };
}
BB.on('tab', t => { if (t === 'areas') renderAreas(); if (t === 'saved') renderSaved(); });

// Clicking the map while zoomed out with the area colours on picks a municipality.
BB.use('click', e => {
  if (!state.areas || map.getZoom() >= 10 || !map.getLayer('muni-fill')) return false;
  const f = map.queryRenderedFeatures(e.point, { layers: ['muni-fill'] })[0];
  if (!f) return false;
  selectMuni(f.properties.gid, false);
  return true;
});
const hover = $('#hover');
BB.on('hover', e => {
  if (state.tests && map.getLayer('tests-pts')) {
    const t = map.queryRenderedFeatures(e.point, { layers: ['tests-pts'] })[0];
    if (t) { const p = t.properties; hover.innerHTML = `<b>Speed test</b> · ${esc(p.conn)}${p.op ? ' · ' + esc(p.op) : ''}<br>↓ ${mbps(p.down)} · ↑ ${mbps(p.up)} · ${p.ping} ms<br><span style="color:var(--muted)">${esc(p.date)}${p.claimed ? ' · claimed ' + SPEED[p.claimed] : ''}</span>`; hover.style.display = 'block'; return; }
  }
  if (!state.areas || map.getZoom() >= 10 || !map.getLayer('muni-fill')) return;
  const f = map.queryRenderedFeatures(e.point, { layers: ['muni-fill'] })[0];
  if (!f) return;
  const p = f.properties, M = METRICS[A.metric];
  hover.innerHTML = `<b>${esc(p.name)}</b><br>${esc(M.short)}: <b>${esc(M.fmt(p[A.metric]))}</b> · rank ${ranking(A.metric).pos.get(p.gid) || '—'}<br><span style="color:var(--muted)">Click for details</span>`;
  hover.style.display = 'block';
});

// point-in-polygon for municipality lookups
function pip(pt, ring) { let inside = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j]; if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside; } return inside; }
function inPoly(pt, geom) { const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates; return polys.some(rings => pip(pt, rings[0]) && !rings.slice(1).some(h => pip(pt, h))); }
const muniAt = ll => muniView?.features.find(f => inPoly(ll, f.geometry));

// ---- live area stats in the top bar: all of Greece when zoomed out, else the municipality at the map centre
const shortN = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e5 ? Math.round(n / 1e3) + 'k' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : fmtN(n);
let hudMuni = null, hudSeq = 0;
async function updateAreaHud() {
  if (noServer) return;
  const seq = ++hudSeq, z = map.getZoom();
  if (z >= 7 && !muniFC) await ensureMunis();
  let p = null;
  if (z >= 7 && muniView) { const c = map.getCenter(); p = muniAt([c.lng, c.lat])?.properties || null; }
  const nat = muniFC?.national || (await loadHist().catch(() => null))?.snapshots?.at(-1)?.national;
  if (seq !== hudSeq) return;   // the map moved again while we were loading
  const d = p || nat;
  if (!d) return;
  hudMuni = p ? p.gid : null;
  $('#hAreaName').textContent = p ? p.name : 'Greece';
  $('#hAreaFiber').innerHTML = `${shortN(d.fiber)} <small>fiber bldgs</small>`;
  $('#hAreaConn').innerHTML = d.fiber ? `${shortN(d.conn)} <small>· ${pct(100 * d.conn / d.fiber)}</small>` : '<small>no fiber yet</small>';
  $('#hArea').title = p ? `Open stats for ${p.name}` : 'Open stats for all municipalities';
}
map.on('moveend', updateAreaHud);
BB.on('styleReady', updateAreaHud);
$('#hArea').onclick = () => {
  if (hudMuni != null) selectMuni(hudMuni, false); else BB.showTab('areas');
  if (BB.mobileView()) BB.setCollapsed(false);
};

// =====================================================================
// headless probe: decode the vector tiles ourselves so saved places can be
// re-checked without moving the map
// =====================================================================
function decodeMVT(buf) {
  const b = new Uint8Array(buf), dv = new DataView(b.buffer, b.byteOffset, b.byteLength), td = new TextDecoder();
  let p = 0;
  const varint = () => { let r = 0, s = 1, x; do { x = b[p++]; r += (x & 0x7f) * s; s *= 128; } while (x & 0x80); return r; };
  const skip = t => { if (t === 0) varint(); else if (t === 1) p += 8; else if (t === 2) { const l = varint(); p += l; } else if (t === 5) p += 4; };
  const packed = () => { const end = varint() + p, out = []; while (p < end) out.push(varint()); return out; };
  const zz = n => (n % 2 ? -(n + 1) / 2 : n / 2);
  const layers = {};
  while (p < b.length) {
    const tag = varint();
    if (tag >> 3 !== 3 || (tag & 7) !== 2) { skip(tag & 7); continue; }
    const end = varint() + p; const L = { name: '', extent: 4096, keys: [], values: [], raw: [] };
    while (p < end) {
      const t = varint(), f = t >> 3;
      if (f === 1) { const l = varint(); L.name = td.decode(b.subarray(p, p + l)); p += l; }
      else if (f === 3) { const l = varint(); L.keys.push(td.decode(b.subarray(p, p + l))); p += l; }
      else if (f === 4) {
        const vend = varint() + p; let v = null;
        while (p < vend) { const vt = varint(), vf = vt >> 3;
          if (vf === 1) { const l = varint(); v = td.decode(b.subarray(p, p + l)); p += l; }
          else if (vf === 2) { v = dv.getFloat32(p, true); p += 4; } else if (vf === 3) { v = dv.getFloat64(p, true); p += 8; }
          else if (vf === 4 || vf === 5) v = varint(); else if (vf === 6) v = zz(varint()); else if (vf === 7) v = !!varint(); else skip(vt & 7); }
        L.values.push(v);
      }
      else if (f === 5) L.extent = varint();
      else if (f === 2) {
        const fend = varint() + p; const F = { tags: [], type: 0, geom: [] };
        while (p < fend) { const ft = varint(), ff = ft >> 3;
          if (ff === 2) F.tags = packed(); else if (ff === 3) F.type = varint(); else if (ff === 4) F.geom = packed(); else skip(ft & 7); }
        L.raw.push(F);
      } else skip(t & 7);
    }
    L.features = L.raw.map(F => {
      const props = {}; for (let i = 0; i < F.tags.length; i += 2) props[L.keys[F.tags[i]]] = L.values[F.tags[i + 1]];
      const rings = []; let x = 0, y = 0, cur = null;
      for (let i = 0; i < F.geom.length;) {
        const c = F.geom[i++], id = c & 7, n = c >> 3;
        if (id === 1) { for (let k = 0; k < n; k++) { x += zz(F.geom[i++]); y += zz(F.geom[i++]); cur = [[x, y]]; rings.push(cur); } }
        else if (id === 2) { for (let k = 0; k < n; k++) { x += zz(F.geom[i++]); y += zz(F.geom[i++]); cur.push([x, y]); } }
        else if (id === 7 && cur) cur.push(cur[0]);
      }
      return { type: F.type, props, rings };
    });
    layers[L.name] = L;
  }
  return layers;
}
async function fetchTile(layer, z, x, y) {
  const r = await fetch(BB.TILE(layer).replace('{z}', z).replace('{x}', x).replace('{y}', y));
  if (r.status === 404 || r.status === 204) return null;
  if (!r.ok) throw new Error('tile ' + r.status);
  let buf = await r.arrayBuffer();
  const u = new Uint8Array(buf);
  if (u[0] === 0x1f && u[1] === 0x8b) buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  return buf.byteLength ? decodeMVT(buf)[layer] : null;
}
const tileXY = (lng, lat, z) => { const n = 2 ** z; const x = (lng + 180) / 360 * n; const y = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n; return [x, y]; };
const toLL = (z, tx, ty, ext, px, py) => { const n = 2 ** z; return [(tx + px / ext) / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + py / ext) / n))) * 180 / Math.PI]; };
async function polyAt(layer, z, lng, lat) {
  const [fx, fy] = tileXY(lng, lat, z), tx = Math.floor(fx), ty = Math.floor(fy);
  const L = await fetchTile(layer, z, tx, ty); if (!L) return null;
  const pt = [(fx - tx) * L.extent, (fy - ty) * L.extent];
  // MVT polygons: rings with positive area are outers, negative are holes; even-odd works for both
  // areas can overlap (an exchange-wide area under its street cabinets); like the map, the last-drawn one wins
  let hit = null;
  for (const f of L.features) if (f.type === 3) { let inside = false; for (const r of f.rings) if (pip(pt, r)) inside = !inside; if (inside) hit = f.props; }
  return hit;
}
async function fiberNear(lng, lat, maxM = 30) {
  const z = 15, [fx, fy] = tileXY(lng, lat, z), tx = Math.floor(fx), ty = Math.floor(fy);
  const xs = [tx, fx - tx < 0.5 ? tx - 1 : tx + 1], ys = [ty, fy - ty < 0.5 ? ty - 1 : ty + 1];
  let best = null;
  const tiles = await Promise.all(xs.flatMap(x => ys.map(async y => [await fetchTile('a3b_coverpointftthcoax3', z, x, y), x, y])));
  for (const [L, x, y] of tiles) {
    if (!L) continue;
    for (const f of L.features) for (const r of f.rings) for (const [px, py] of r) {
      const ll = toLL(z, x, y, L.extent, px, py), d = distM([lng, lat], ll);
      if (!best || d < best.dist) best = { id: String(f.props.coverid), conn: f.props.connstat, dist: d };
    }
  }
  return best && best.dist <= maxM ? best : null;
}
async function probe(lng, lat, fiberId = null) {
  let [fiber, copper, mobile] = await Promise.all([
    fiberNear(lng, lat), polyAt('a3a_wiredcoverareacopper', 15, lng, lat), polyAt('grid_square2sql', 15, lng, lat)]);
  // buildings the official tiles leave out: fall back to the record saved with the place
  if (!fiber && fiberId) fiber = { id: fiberId, conn: null };
  const [fd, cd, md] = await Promise.all([
    fiber ? api(`a3b_coverpointftthcoax?coverid=eq.${encodeURIComponent(fiber.id)}&select=infrprov(name:short_name),connstat(description)`) : null,
    copper ? api(`a4a_wiredservice_distinct?coverid=eq.${encodeURIComponent(copper.coverid)}&select=servprov(name:short_name),maxdown(description)`) : null,
    mobile ? api(`a4b_wirelessservicegrid?gridid=eq.${encodeURIComponent(mobile.coverid)}&select=servprov(name:short_name),tech3g(id),tech4gm(id),tech5gm(id),maxdown(description)`) : null]);
  if ([fd, cd, md].some(x => x?.error)) throw new Error('api');
  if (fiber?.conn === null && Array.isArray(fd) && !fd.length) fiber = null;  // saved record really gone
  return {
    fiber: fiber && { id: fiber.id, conn: fd?.[0]?.connstat?.description === 'Ναι' || fiber.conn === 1, net: fd?.[0]?.infrprov?.name || '' },
    copper: copper && { id: String(copper.coverid), speed: copper.max_down_speed, rows: cd || [] },
    mobile: mobile && { id: String(mobile.coverid), speed: mobile.max_down_speed, rows: md || [] },
  };
}
// Normalise both a fresh report and a probe into comparable, human-readable fields
function snapshotOf(x) {
  const ops = rows => BB.groupBest(rows, r => r.maxdown?.description).map(r => `${r.servprov?.name}: ${BB.prettySpeed(r.maxdown?.description)}`).sort();
  const tech = rows => ['3G', '4G', '5G'].filter((t, i) => rows.some(r => [r.tech3g, r.tech4gm, r.tech5gm][i]?.id)).join('/');
  return {
    fiber: x.fiber ? `${x.fiber.conn ? 'Connected' : 'Passed, not connected'}${x.fiber.net ? ' (' + x.fiber.net + ')' : ''} · box ${x.fiber.id}` : 'No fiber at the building',
    copper: x.copper ? `Best ${SPEED[x.copper.speed] || '—'} · ${ops(x.copper.rows).join(', ') || 'no providers listed'}` : 'No copper area',
    mobile: x.mobile ? `Best ${SPEED[x.mobile.speed] || '—'}${tech(x.mobile.rows) ? ' · ' + tech(x.mobile.rows) : ''} · ${x.mobile.rows.length} operators` : 'No mobile data',
  };
}
function snapshotFromReport(d) {
  const fRow = Array.isArray(d.fiberD) ? d.fiberD[0] : null;
  return snapshotOf({
    fiber: d.nearest && d.nearestDist <= 30 ? { id: String(d.nearest.properties.coverid), conn: fRow ? fRow.connstat?.description === 'Ναι' : d.nearest.properties.connstat === 1, net: fRow?.infrprov?.name || '' } : null,
    copper: d.copperF && { id: String(d.copperF.properties.coverid), speed: d.copperF.properties.max_down_speed, rows: Array.isArray(d.copperD) ? d.copperD : [] },
    mobile: d.mobileF && { id: String(d.mobileF.properties.coverid), speed: d.mobileF.properties.max_down_speed, rows: Array.isArray(d.mobileD) ? d.mobileD : [] },
  });
}

// =====================================================================
// 2. saved addresses + change alerts
// =====================================================================
let saved = LS.get('bbmap-saved', []);
const persist = () => { LS.set('bbmap-saved', saved); $('#savedDot').hidden = !saved.some(s => s.unseen); };
const savedNear = ll => saved.find(s => distM([s.lng, s.lat], ll) < 25);
let checking = false;

async function checkAll(manual) {
  if (checking || !saved.length || noServer) return;
  checking = true; if (manual) renderSaved();
  const found = [];
  for (const s of saved) {
    s.status = 'checking'; if (!$('#tab-saved').hidden) renderSaved();
    try {
      const now = snapshotOf(await probe(s.lng, s.lat, s.fiberId));
      const diffs = Object.keys(now).filter(k => s.snap?.[k] && now[k] !== s.snap[k]).map(k => ({ field: k, from: s.snap[k], to: now[k], date: new Date().toISOString().slice(0, 10) }));
      if (diffs.length) { s.changes = [...diffs, ...(s.changes || [])].slice(0, 20); s.unseen = true; found.push([s, diffs]); }
      s.snap = now; s.checkedAt = Date.now(); s.status = diffs.length ? 'changed' : 'ok';
    } catch { s.status = 'error'; }
    persist();
  }
  checking = false; persist(); if (!$('#tab-saved').hidden) renderSaved();
  if (found.length) {
    const msg = found.map(([s, d]) => `<b>${esc(s.name)}</b>: ${d.map(x => esc(FIELD[x.field])).join(', ')} changed`).join('<br>');
    toast(`🔔 Coverage changed<br>${msg}<br><span class="note">See the Saved tab</span>`, 12000);
    if ('Notification' in window && Notification.permission === 'granted')
      new Notification('Broadband coverage changed', { body: found.map(([s, d]) => `${s.name}: ${d.map(x => FIELD[x.field]).join(', ')}`).join('\n') });
  } else if (manual) toast('All saved places checked. No changes.', 4000);
}
const FIELD = { fiber: 'Fiber', copper: 'Copper', mobile: 'Mobile' };
const ago = t => { if (!t) return 'never'; const m = (Date.now() - t) / 60000; return m < 2 ? 'just now' : m < 60 ? `${Math.round(m)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };

function renderSaved() {
  const el = $('#saved');
  if (!saved.length) {
    el.innerHTML = `<div class="empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/></svg>
      <div>No saved places yet.<br>Open a location report and press <b>Save &amp; watch</b>.<br><br>Saved places are re-checked against the official data whenever you open this map, and you're told if fiber, copper or mobile coverage changes there.</div></div>`;
    return;
  }
  const notif = 'Notification' in window ? Notification.permission : 'unsupported';
  el.innerHTML = `<div class="row-actions" style="margin:0 0 10px"><button class="btn primary" id="checkAll" ${checking ? 'disabled' : ''}>${checking ? '<span class="spin"></span> Checking…' : 'Check all now'}</button>
      ${notif === 'default' ? '<button class="btn" id="notifBtn">Enable notifications</button>' : ''}</div>
    ${saved.map((s, i) => `<div class="sec saved ${s.unseen ? 'changed' : ''}"><div class="sec-h">
        <span class="sname">${esc(s.name)}</span>
        <span class="badge ${s.status === 'changed' || s.unseen ? 'bad' : s.status === 'error' ? '' : 'ok'}">${s.status === 'checking' ? '<span class="spin" style="width:10px;height:10px"></span>' : s.unseen ? 'changed' : s.status === 'error' ? 'check failed' : 'no change'}</span></div>
      <div class="sec-b">
        <dl class="kv">${Object.keys(FIELD).map(k => `<dt>${FIELD[k]}</dt><dd>${esc(s.snap?.[k] || '—')}</dd>`).join('')}</dl>
        ${(s.changes || []).length ? `<div class="changes">${s.changes.slice(0, 5).map(c => `<div><b>${esc(c.date)} · ${esc(FIELD[c.field])}</b><br><s>${esc(c.from)}</s><br>→ ${esc(c.to)}</div>`).join('')}</div>` : ''}
        <div class="note" style="margin:6px 0">Saved ${new Date(s.savedAt).toLocaleDateString()} · checked ${ago(s.checkedAt)}</div>
        <div class="row-actions" style="margin:0"><button class="btn" data-open="${i}">Open</button><button class="btn" data-ren="${i}">Rename</button><button class="btn" data-del="${i}">Remove</button></div>
      </div></div>`).join('')}
    <div class="note">Stored in this browser only. Checks run when the map opens (at most every 12 h) and every 6 h while it stays open.</div>`;
  $('#checkAll').onclick = () => checkAll(true);
  $('#notifBtn') && ($('#notifBtn').onclick = async () => { await Notification.requestPermission(); renderSaved(); });
  $$('#saved [data-open]').forEach(b => b.onclick = () => { const s = saved[+b.dataset.open]; s.unseen = false; persist(); BB.inspect([s.lng, s.lat], { fly: true, label: s.name }); });
  $$('#saved [data-ren]').forEach(b => b.onclick = () => { const s = saved[+b.dataset.ren]; const n = prompt('Name for this place:', s.name); if (n) { s.name = n.slice(0, 80); persist(); renderSaved(); } });
  $$('#saved [data-del]').forEach(b => b.onclick = () => { saved.splice(+b.dataset.del, 1); persist(); renderSaved(); });
  // viewing the tab marks changes as seen
  if (saved.some(s => s.unseen)) setTimeout(() => { saved.forEach(s => s.unseen = false); LS.set('bbmap-saved', saved); $('#savedDot').hidden = true; }, 4000);
}
persist();
if (saved.some(s => !s.checkedAt || Date.now() - s.checkedAt > 12 * 3600e3)) setTimeout(() => checkAll(false), 4000);
setInterval(() => checkAll(false), 6 * 3600e3);

// =====================================================================
// 5. speed tests
// =====================================================================
let tests = null, testsLoading = null;
function loadTests() {
  if (tests || noServer) return Promise.resolve(tests || []);
  return testsLoading ||= fetch('speedtests', { cache: 'no-store' }).then(r => r.ok ? r.json() : []).catch(() => []).then(t => {
    tests = t; setTestsFC(); return t; });
}
function setTestsFC() {
  testsFC = { type: 'FeatureCollection', features: tests.map(t => ({ type: 'Feature', properties: t, geometry: { type: 'Point', coordinates: [t.lng, t.lat] } })) };
  map.getSource('tests')?.setData(testsFC);
  $('#testsNote').innerHTML = `${tests.length} test${tests.length === 1 ? '' : 's'} so far. Circles are coloured by measured download, on the same scale. Run one from any location report.`;
  attachTestsToMunis();
}
function attachTestsToMunis() {
  if (!muniView || !tests) return;
  for (const f of muniView.features) f.properties.tests = [];
  for (const t of tests) { const m = muniAt([t.lng, t.lat]); if (m) m.properties.tests.push(t); }
}

const CF = 'https://speed.cloudflare.com/';
async function runSpeedTest(onUpdate) {
  const R = { ping: null, down: null, up: null };
  // latency
  const pings = [];
  for (let i = 0; i < 8; i++) { const t = performance.now(); await fetch(`${CF}__down?bytes=0&r=${Math.random()}`, { cache: 'no-store' }); pings.push(performance.now() - t); }
  R.ping = Math.round(median(pings.slice(2))); onUpdate({ ...R, phase: 'down' });
  // download: 4 parallel streams for ~8 s, ignoring the first 1.5 s (TCP ramp-up); stops early after 400 MB
  R.down = await measure(async (add, stopped) => {
    while (!stopped()) {
      const r = await fetch(`${CF}__down?bytes=50000000&r=${Math.random()}`, { cache: 'no-store' }); const rd = r.body.getReader();
      while (true) { const { done, value } = await rd.read(); if (done) break; add(value.length); if (stopped()) { rd.cancel(); break; } }
    }
  }, v => onUpdate({ ...R, down: v, phase: 'down' }), 8000, 400e6);
  onUpdate({ ...R, phase: 'up' });
  // upload: 3 parallel XHR loops for ~6 s
  const chunk = new Uint8Array(4e6);
  R.up = await measure((add, stopped) => new Promise(done => {
    const go = () => { if (stopped()) return done(); const x = new XMLHttpRequest(); let last = 0;
      x.upload.onprogress = e => { add(e.loaded - last); last = e.loaded; if (stopped()) x.abort(); };
      x.onloadend = () => go(); x.open('POST', `${CF}__up?r=${Math.random()}`); x.send(chunk); };
    go();
  }), v => onUpdate({ ...R, up: v, phase: 'up' }), 6000, 150e6, 3);
  return R;
}
async function measure(worker, onLive, dur, maxBytes, n = 4) {
  let bytes = 0, warmB = 0, warmT = 0, stop = false;
  const t0 = performance.now(), warm = 1500;
  const add = k => { bytes += k; const t = performance.now() - t0;
    if (t >= warm && !warmT) { warmT = t; warmB = bytes; }
    if (warmT && t > warmT + 200) onLive((bytes - warmB) * 8 / ((t - warmT) / 1000) / 1e6);
    if (t > dur || bytes > maxBytes) stop = true; };
  const timer = setTimeout(() => stop = true, dur + 500);
  await Promise.all([...Array(n)].map(() => worker(add, () => stop).catch(() => {})));
  clearTimeout(timer);
  const t = performance.now() - t0;
  return warmT && t > warmT ? (bytes - warmB) * 8 / ((t - warmT) / 1000) / 1e6 : bytes * 8 / (t / 1000) / 1e6;
}

function claimedFor(conn, d, fiberBest) {
  if (conn === 'copper') return d.copperF?.properties.max_down_speed || 0;
  if (conn === 'mobile') return d.mobileF?.properties.max_down_speed || 0;
  if (conn === 'fiber') return fiberBest || 0;
  return 0;
}
function compareBar(claimed, results) {
  // log scale 0.1 Mbps .. 3 Gbps
  const x = v => Math.max(0, Math.min(100, (Math.log10(Math.max(v, 0.1)) + 1) / (Math.log10(3000) + 1) * 100));
  const band = claimed ? `<i class="band" style="left:${x(CLASS_LO[claimed])}%;width:${x(CLASS_HI[claimed]) - x(CLASS_LO[claimed])}%" title="Claimed: ${SPEED[claimed]}"></i>` : '';
  const dots = results.map(r => `<b class="mdot" style="left:${x(r.down)}%;background:var(--s${classOf(r.down)})" title="${mbps(r.down)}${r.date ? ' · ' + r.date : ''}"></b>`).join('');
  return `<div class="cmp">${band}${dots}</div><div class="legend-labels"><span>0.1</span><span>1</span><span>10</span><span>100</span><span>1000 Mbps</span></div>`;
}

BB.on('report', async d => {
  const box = $('#repExtra'); if (!box) return;
  const ll = [d.lngLat.lng, d.lngLat.lat];
  const muni = muniAt(ll);
  const isSaved = savedNear(ll);
  const fiberHere = d.nearest && d.nearestDist <= 30;
  box.innerHTML = `
    <div class="row-actions" style="margin:2px 0 10px">
      <button class="btn ${isSaved ? '' : 'primary'}" id="saveBtn">${isSaved ? '★ Saved · watching' : '☆ Save &amp; watch'}</button>
      ${muni ? `<button class="btn" id="muniBtn" title="Municipality stats">${esc(muni.properties.name)} stats</button>` : ''}
    </div>
    <div class="sec"><div class="sec-h"><span class="dot" style="width:10px;height:10px;border-radius:50%;background:#fff;border:3px solid var(--s7)"></span>Real speed here<span class="badge" id="nearCount"></span></div>
      <div class="sec-b" id="speedBox"><div class="skel"></div></div></div>`;
  $('#saveBtn').onclick = () => {
    const ex = savedNear(ll);
    if (ex) { saved = saved.filter(s => s !== ex); persist(); $('#saveBtn').className = 'btn primary'; $('#saveBtn').innerHTML = '☆ Save &amp; watch'; return; }
    saved.unshift({ id: Date.now(), name: d.addr || `${ll[1].toFixed(5)}, ${ll[0].toFixed(5)}`, lng: ll[0], lat: ll[1], fiberId: fiberHere ? String(d.nearest.properties.coverid) : null, savedAt: Date.now(), checkedAt: Date.now(), snap: snapshotFromReport(d), status: 'ok', changes: [] });
    persist(); $('#saveBtn').className = 'btn'; $('#saveBtn').innerHTML = '★ Saved · watching';
    toast('Saved. You\'ll be told here when coverage at this address changes. See the <b>Saved</b> tab.', 5000);
  };
  if ($('#muniBtn')) $('#muniBtn').onclick = () => selectMuni(muni.properties.gid, false);
  if (!muniFC && !noServer) ensureMunis().then(() => { const m = muniAt(ll); if (m && !$('#muniBtn') && $('#saveBtn')) $('#saveBtn').insertAdjacentHTML('afterend', `<button class="btn" id="muniBtn">${esc(m.properties.name)} stats</button>`), $('#muniBtn').onclick = () => selectMuni(m.properties.gid, false); });

  // fiber "claimed" speed: best offer on the building's fiber box
  let fiberBest = 0;
  const fiberOffers = fiberHere ? api(`a4a_wiredservice_distinct?coverid=eq.${encodeURIComponent(d.nearest.properties.coverid)}&select=maxdown(id)`).then(r => { fiberBest = Array.isArray(r) ? Math.max(0, ...r.map(x => x.maxdown?.id || 0)) : 0; }) : Promise.resolve();

  const all = await loadTests();
  const near = all.filter(t => distM(ll, [t.lng, t.lat]) <= 200);
  await fiberOffers;
  const sb = $('#speedBox'); if (!sb) return;
  $('#nearCount').textContent = near.length ? `${near.length} test${near.length > 1 ? 's' : ''} within 200 m` : '';
  const defConn = fiberHere && d.nearest.properties.connstat === 1 ? 'fiber' : d.copperF ? 'copper' : 'mobile';
  const byConn = c => near.filter(t => t.conn === c);
  const summary = ['fiber', 'copper', 'mobile', 'other'].map(c => byConn(c)).filter(a => a.length).map(a => {
    const c = a[0].conn, cl = claimedFor(c, d, fiberBest), med = median(a.map(t => t.down));
    const ratio = cl ? med / CLASS_LO[cl] : null;
    return `<div class="note" style="margin-top:6px"><b>${esc(c)}</b>: median ↓ ${mbps(med)} ↑ ${mbps(median(a.map(t => t.up)))} from ${a.length} test${a.length > 1 ? 's' : ''}${cl ? ` · claimed ${SPEED[cl]}` : ''}
      ${ratio != null ? (ratio >= 1 ? ' <span class="badge ok">meets claim</span>' : ` <span class="badge bad">${Math.round(ratio * 100)}% of claim's low end</span>`) : ''}</div>${compareBar(cl, a)}`;
  }).join('');
  const opts = [...new Set([...(Array.isArray(d.copperD) ? d.copperD : []), ...(Array.isArray(d.mobileD) ? d.mobileD : [])].map(r => r.servprov?.name).filter(Boolean))];
  sb.innerHTML = `${summary || '<div class="note">No speed tests near here yet. Be the first.</div>'}
    <div class="sttest" id="stForm">
      <div class="ctl" style="grid-template-columns:86px 1fr"><span>Connected by</span><div class="seg" id="stConn">${['fiber', 'copper', 'mobile', 'other'].map(c => `<button data-c="${c}" class="${c === defConn ? 'on' : ''}">${c[0].toUpperCase() + c.slice(1)}</button>`).join('')}</div></div>
      <div class="ctl" style="grid-template-columns:86px 1fr"><span>Provider</span><input class="input" id="stOp" list="stOps" placeholder="optional, e.g. Nova"><datalist id="stOps">${opts.map(o => `<option value="${esc(o)}">`).join('')}</datalist></div>
      <button class="btn primary" id="stRun" style="width:100%;margin-top:4px">Run speed test</button>
      <div class="gauge" id="stGauge" hidden><div><span>Ping</span><b id="gPing">–</b></div><div><span>Download</span><b id="gDown">–</b></div><div><span>Upload</span><b id="gUp">–</b></div></div>
      <div class="note" style="margin-top:6px">Run it while you're at this address. It runs in your browser against Cloudflare's speed-test servers and uses up to ~550 MB on fast lines. Only the result, your connection type and this spot rounded to ~100 m are saved, on this map's server.</div>
    </div>`;
  let conn = defConn;
  $$('#stConn button').forEach(b => b.onclick = () => { conn = b.dataset.c; $$('#stConn button').forEach(x => x.classList.toggle('on', x === b)); });
  $('#stRun').onclick = async () => {
    const btn = $('#stRun'); btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Testing… keep this tab open';
    $('#stGauge').hidden = false;
    const live = r => { $('#gPing').textContent = r.ping != null ? r.ping + ' ms' : '–'; if (r.down != null) $('#gDown').textContent = mbps(r.down); if (r.up != null) $('#gUp').textContent = mbps(r.up);
      $('#gDown').parentElement.classList.toggle('on', r.phase === 'down'); $('#gUp').parentElement.classList.toggle('on', r.phase === 'up'); };
    try {
      const r = await runSpeedTest(live); live({ ...r, phase: 'done' });
      const claimed = claimedFor(conn, d, fiberBest);
      const rec = { lat: ll[1], lng: ll[0], down: r.down, up: r.up, ping: r.ping, conn, op: $('#stOp').value.trim(), claimed };
      let savedRec = { ...rec, lat: +rec.lat.toFixed(3), lng: +rec.lng.toFixed(3), date: new Date().toISOString().slice(0, 10) };
      if (!noServer) { const res = await fetch('speedtests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rec) }); if (res.ok) savedRec = await res.json(); }
      tests = [...(tests || []), savedRec]; setTestsFC();
      const verdict = claimed ? (r.down >= CLASS_LO[claimed] ? `<span class="badge ok">meets the claimed ${SPEED[claimed]}</span>` : `<span class="badge bad">below the claimed ${SPEED[claimed]}</span>`) : '';
      btn.innerHTML = 'Run again'; btn.disabled = false;
      $('#stForm').insertAdjacentHTML('afterbegin', `<div class="note" style="margin-bottom:8px"><b>Your result:</b> ↓ ${mbps(r.down)} ↑ ${mbps(r.up)} · ${r.ping} ms ${verdict}${compareBar(claimed, [savedRec])}</div>`);
      if (!state.tests) { state.tests = true; BB.applyAll(); }
    } catch (e) {
      btn.disabled = false; btn.innerHTML = 'Run speed test';
      toast('Speed test failed: ' + esc(e.message || e) + '. A content blocker may be stopping speed.cloudflare.com.');
    }
  };
});

// first load: if the URL asks for area colours or tests, fetch their data
if (state.areas) ensureMunis();
if (state.tests) loadTests();
})();
