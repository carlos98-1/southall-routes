/* Southall Test Routes: route list, overview and turn-by-turn navigation. */
'use strict';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/';
const SIM_SPEED = 13.4;          // m/s, about 30 mph
const SIM_INTERVAL = 500;        // ms between fake fixes
const FAR_ANNOUNCE = 200;        // m
const NEAR_ANNOUNCE = 30;        // m
const OFF_ROUTE_M = 40;
const BACK_ON_M = 25;
const MAX_ACCURACY = 50;
const REROUTE_THROTTLE = 15000;
const WATCHDOG_INTERVAL = 5000;  // ms between checks on the wake lock and GPS
const GPS_STALE = 30000;         // ms of GPS silence before restarting it
const RESUME_WITHIN = 30 * 60000; // ms after which an interrupted drive is forgotten

const $ = (id) => document.getElementById(id);
const native = window.nativeNav || null; // set only inside the phone app
const params = new URLSearchParams(location.search);

let data = null;
let map = null;
let mapReady = null;           // Promise resolved when the style has loaded
let route = null;              // current route object (with derived fields)
let overlayMarkers = [];
let userMarker = null;
let nav = null;                // active navigation state
let wakeLock = null;
let muted = localStorage.getItem('muted') === '1';
let enVoice = null;

/* ---------------- storage ---------------- */
function getPracticed() {
  try { return JSON.parse(localStorage.getItem('practiced') || '{}'); } catch { return {}; }
}
function setPracticed(id, on) {
  const p = getPracticed();
  if (on) p[id] = new Date().toISOString(); else delete p[id];
  localStorage.setItem('practiced', JSON.stringify(p));
}

/* ---------------- formatting ---------------- */
function fmtDist(m) {
  const miles = m / 1609.344;
  if (miles < 0.1) return `${Math.max(10, Math.round((m * 1.09361) / 10) * 10)} yd`;
  return `${miles.toFixed(1)} mi`;
}
function spokenDist(m) {
  const miles = m / 1609.344;
  if (miles < 0.1) return `${Math.max(10, Math.round((m * 1.09361) / 10) * 10)} yards`;
  const v = miles.toFixed(1);
  return `${v} ${v === '1.0' ? 'mile' : 'miles'}`;
}
function fmtDuration(s) {
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}
function fmtClock(d) {
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function lowerFirst(s) { return s ? s[0].toLowerCase() + s.slice(1) : s; }

const ICONS = {
  'left': '↰', 'right': '↱', 'slight left': '↖', 'slight right': '↗',
  'sharp left': '↙', 'sharp right': '↘', 'straight': '↑', 'uturn': '↶',
};
function maneuverIcon(step) {
  if (!step) return '↑';
  if (step.type === 'arrive') return '⚑︎';
  if (step.type === 'roundabout' || step.type === 'rotary' || step.type === 'roundabout turn') return '↻';
  return ICONS[step.modifier] || '↑';
}

/* ---------------- geometry ---------------- */
const R = 6371008.8;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;
function haversine(a, b) {
  const dLat = toRad(b[1] - a[1]), dLng = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const y = Math.sin(toRad(b[0] - a[0])) * Math.cos(toRad(b[1]));
  const x = Math.cos(toRad(a[1])) * Math.sin(toRad(b[1])) - Math.sin(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.cos(toRad(b[0] - a[0]));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}
function offsetPoint(p, distM, brg) {
  const d = distM / R, b = toRad(brg), lat1 = toRad(p[1]), lng1 = toRad(p[0]);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
  const lng2 = lng1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return [toDeg(lng2), toDeg(lat2)];
}

// Prepare a route: local metric coordinates, cumulative distances, step positions along the line.
function prepareRoute(r) {
  const g = r.geometry;
  const lat0 = g[0][1], lng0 = g[0][0];
  const kx = Math.cos(toRad(lat0)) * 111320, ky = 110574;
  const toXY = (p) => [(p[0] - lng0) * kx, (p[1] - lat0) * ky];
  const xy = g.map(toXY);
  const cum = [0];
  for (let i = 1; i < g.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  r._xy = xy; r._cum = cum; r._len = cum[cum.length - 1]; r._toXY = toXY;
  r._fromXY = (q) => [q[0] / kx + lng0, q[1] / ky + lat0];
  // Locate each step along the route in order (first close match going forward).
  let from = 0;
  r._stepAlong = r.steps.map((s, k) => {
    if (k === 0) return 0;
    if (k === r.steps.length - 1 && s.type === 'arrive') return r._len;
    const res = projectRange(r, toXY(s.location), from, g.length - 2, 5);
    from = res.seg;
    return res.along;
  });
}

function projectSeg(r, q, i) {
  const a = r._xy[i], b = r._xy[i + 1];
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy;
  let t = L2 ? ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = a[0] + t * dx, py = a[1] + t * dy;
  return { dist: Math.hypot(q[0] - px, q[1] - py), along: r._cum[i] + t * Math.sqrt(L2), seg: i, pt: [px, py] };
}
// Nearest projection over segments [lo, hi]; if firstWithin is given, return the first segment closer than that.
function projectRange(r, q, lo, hi, firstWithin) {
  let best = null;
  for (let i = Math.max(0, lo); i <= Math.min(hi, r._xy.length - 2); i++) {
    const p = projectSeg(r, q, i);
    if (firstWithin != null && p.dist < firstWithin) return p;
    if (!best || p.dist < best.dist) best = p;
  }
  return best || projectSeg(r, q, 0);
}
function segAtAlong(r, along) {
  const c = r._cum;
  let lo = 0, hi = c.length - 1;
  while (lo < hi - 1) { const m = (lo + hi) >> 1; if (c[m] <= along) lo = m; else hi = m; }
  return Math.min(lo, c.length - 2);
}
function pointAtAlong(r, along) {
  along = Math.max(0, Math.min(r._len, along));
  const i = segAtAlong(r, along);
  const segLen = r._cum[i + 1] - r._cum[i];
  const t = segLen ? (along - r._cum[i]) / segLen : 0;
  const a = r.geometry[i], b = r.geometry[i + 1];
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}
// Snap a position to the route, searching forward from the last segment.
function snap(r, lngLat, lastSeg, heading, maxAdvance = 500) {
  const q = r._toXY(lngLat);
  if (lastSeg == null) {
    // First fix: prefer the earliest part of the route we are close to (loops start = end).
    return projectRange(r, q, 0, r._xy.length - 2, 40);
  }
  const lo = Math.max(0, lastSeg - 2);
  let hi = lastSeg;
  const limit = r._cum[lastSeg] + maxAdvance;
  while (hi < r._xy.length - 2 && r._cum[hi + 1] < limit) hi++;
  const local = projectRange(r, q, lo, hi);
  if (local.dist <= 60) return local;
  // Global fallback: nearest segment anywhere, but if we know our heading, ignore segments
  // pointing the other way (stops jumps onto out-and-back or overlapping sections).
  let global = null;
  for (let i = 0; i < r._xy.length - 1; i++) {
    if (heading != null) {
      const diff = Math.abs(((bearing(r.geometry[i], r.geometry[i + 1]) - heading + 540) % 360) - 180);
      if (diff > 60) continue;
    }
    const p = projectSeg(r, q, i);
    if (!global || p.dist < global.dist) global = p;
  }
  return global && global.dist < local.dist - 20 ? global : local;
}
function coordsBetween(r, a, b) {
  const out = [pointAtAlong(r, a)];
  for (let i = segAtAlong(r, a) + 1; i < r._cum.length && r._cum[i] < b; i++) out.push(r.geometry[i]);
  out.push(pointAtAlong(r, b));
  return out;
}

/* ---------------- map ---------------- */
const emptyLine = () => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: [] }, properties: {} });
function lineFeature(coords) { return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} }; }

function initMap() {
  if (typeof maplibregl === 'undefined') {
    $('home-msg').textContent = 'Map library failed to load. Check your connection.';
    mapReady = Promise.reject(new Error('maplibre missing'));
    mapReady.catch(() => {});
    return;
  }
  const c = data?.centre || { lng: -0.376, lat: 51.51 };
  map = new maplibregl.Map({
    container: 'map', style: STYLE_URL, center: [c.lng, c.lat], zoom: 13, maxPitch: 70,
    attributionControl: { compact: true },
  });
  mapReady = new Promise((resolve) => {
    map.on('load', () => {
      style3d();
      map.addSource('driven', { type: 'geojson', data: emptyLine() });
      map.addSource('remaining', { type: 'geojson', data: emptyLine() });
      map.addSource('reroute', { type: 'geojson', data: emptyLine() });
      map.addLayer({ id: 'driven', type: 'line', source: 'driven', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#9aa0a6', 'line-width': 8 } });
      map.addLayer({ id: 'remaining-casing', type: 'line', source: 'remaining', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0d47a1', 'line-width': 11 } });
      map.addLayer({ id: 'remaining', type: 'line', source: 'remaining', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1a73e8', 'line-width': 7 } });
      map.addLayer({ id: 'reroute', type: 'line', source: 'reroute', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#f29900', 'line-width': 6, 'line-dasharray': [1.5, 1.5] } });
      resolve();
    });
  });
  const stopFollow = (e) => {
    if (nav && e.originalEvent) { nav.following = false; $('btn-recentre').classList.remove('hidden'); }
  };
  map.on('dragstart', stopFollow);
  map.on('zoomstart', stopFollow);
  map.on('rotatestart', stopFollow);
}
function setSource(id, coords) {
  const src = map && map.getSource(id);
  if (src) src.setData(coords && coords.length > 1 ? lineFeature(coords) : emptyLine());
}
function clearOverlays() {
  overlayMarkers.forEach((m) => m.remove());
  overlayMarkers = [];
}

/* ---------------- screens ---------------- */
function show(screen) {
  $('home').classList.toggle('hidden', screen !== 'home');
  $('overview').classList.toggle('hidden', screen !== 'overview');
  $('nav').classList.toggle('hidden', screen !== 'nav');
  if (map) requestAnimationFrame(() => map.resize());
}

function renderHome() {
  const list = $('route-list');
  const practiced = getPracticed();
  $('centre-name').textContent = data.centre ? `${data.centre.name}${data.centre.address ? ', ' + data.centre.address : ''}` : '';
  list.innerHTML = '';
  if (!data.routes.length) $('home-msg').textContent = 'No routes yet.';
  for (const r of data.routes) {
    const li = document.createElement('li');
    li.className = 'route-item';
    const conf = (r.confidence || 'unknown').toLowerCase();
    li.innerHTML = `
      <div class="route-main">
        <div class="route-name">${esc(r.name)}</div>
        <div class="route-meta">
          <span>${(r.distance_m / 1609.344).toFixed(1)} mi</span>
          <span>${fmtDuration(r.duration_s)}</span>
          <span class="badge ${esc(conf)}">${esc(conf)}</span>
          ${r.source_url ? `<a href="${esc(r.source_url)}" target="_blank" rel="noopener">source</a>` : ''}
        </div>
      </div>
      <label class="practiced"><input type="checkbox" ${practiced[r.id] ? 'checked' : ''}>practiced</label>`;
    li.querySelector('a')?.addEventListener('click', (e) => e.stopPropagation());
    const label = li.querySelector('label');
    label.addEventListener('click', (e) => e.stopPropagation());
    label.querySelector('input').addEventListener('change', (e) => setPracticed(r.id, e.target.checked));
    li.addEventListener('click', () => openRoute(r.id));
    list.appendChild(li);
  }
}

async function openRoute(id, opts = {}) {
  const r = data.routes.find((x) => x.id === id);
  if (!r) { $('home-msg').textContent = `Route "${id}" not found.`; return false; }
  if (!r._cum) prepareRoute(r);
  route = r;
  show('overview');
  $('ov-name').textContent = r.name;
  $('ov-meta').textContent = `${(r.distance_m / 1609.344).toFixed(1)} mi · ${fmtDuration(r.duration_s)} · ${r.confidence || 'unknown'} confidence`;
  $('ov-notes').textContent = r.notes || '';
  const hzList = $('hz-list');
  hzList.innerHTML = '';
  $('hz-heading').textContent = r.hazards.length ? `Hazards (${r.hazards.length})` : 'No hazards listed';
  const popups = r.hazards.map((h) => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="hz-marker hz-dot">!</span><span>${esc(h.note)}</span>`;
    const entry = { li, marker: null, popup: null };
    li.addEventListener('click', () => {
      if (!entry.marker) return;
      map.flyTo({ center: [h.lng, h.lat], zoom: 16 });
      if (!entry.popup.isOpen()) entry.marker.togglePopup();
    });
    hzList.appendChild(li);
    return entry;
  });
  try { await mapReady; } catch { return true; }
  if (route !== r) return true;
  clearOverlays();
  setSource('driven', null);
  setSource('reroute', null);
  setSource('remaining', r.geometry);
  const startEl = document.createElement('div');
  startEl.className = 'start-marker';
  overlayMarkers.push(new maplibregl.Marker({ element: startEl }).setLngLat(r.geometry[0]).addTo(map));
  r.hazards.forEach((h, i) => {
    const el = document.createElement('div');
    el.className = 'hz-marker';
    el.textContent = '!';
    const popup = new maplibregl.Popup({ offset: 18 }).setText(h.note);
    const m = new maplibregl.Marker({ element: el }).setLngLat([h.lng, h.lat]).setPopup(popup).addTo(map);
    overlayMarkers.push(m);
    popups[i].marker = m; popups[i].popup = popup;
  });
  if (!opts.skipFit) fitRoute();
  return true;
}
function fitRoute() {
  const b = new maplibregl.LngLatBounds();
  route.geometry.forEach((p) => b.extend(p));
  const panel = document.querySelector('.ov-panel');
  map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  map.fitBounds(b, { padding: { top: 90, bottom: (panel?.offsetHeight || 200) + 20, left: 30, right: 30 }, pitch: 0, bearing: 0, duration: 600 });
}

/* ---------------- speech ---------------- */
function pickVoice() {
  if (!('speechSynthesis' in window)) return;
  const voices = speechSynthesis.getVoices();
  enVoice = voices.find((v) => /en[-_]GB/i.test(v.lang)) || voices.find((v) => /^en/i.test(v.lang)) || null;
}
if ('speechSynthesis' in window) {
  pickVoice();
  speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
}
function speak(text, force) {
  if (muted && !force) return;
  if (native) { native.speak(text); return; }
  if (!('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-GB';
    if (enVoice) u.voice = enVoice;
    speechSynthesis.speak(u);
  } catch { /* ignore */ }
}
function stopSpeaking() {
  if (native) native.stopSpeaking();
  else if ('speechSynthesis' in window) speechSynthesis.cancel();
}
function updateMuteBtn() { $('btn-mute').textContent = muted ? 'Muted' : 'Voice on'; }

/* ---------------- keeping navigation alive ---------------- */
const navActive = () => !!nav && !nav.arrived;

function notice(text) {
  $('notice').textContent = text;
  $('notice').classList.toggle('hidden', !text);
}

// Older iPhones accept a wake lock in home-screen apps but ignore it (fixed in iOS 18.4).
function wakeLockIgnored() {
  const v = navigator.userAgent.match(/(?:iPhone )?OS (\d+)_(\d+)/);
  return !!(navigator.standalone && v && (+v[1] < 18 || (+v[1] === 18 && +v[2] < 4)));
}
function warnScreenMayLock() {
  if (!navActive() || nav.warnedScreen) return;
  nav.warnedScreen = true;
  notice('This phone may turn the screen off. Turn off Low Power Mode and set Auto-Lock / Screen timeout to its longest setting. Tap to hide.');
}

let wakeLockPending = false;
async function requestWakeLock() {
  if (native) { if (navActive()) native.keepAwake(); return; }
  if (!navActive() || wakeLock || wakeLockPending || document.visibilityState !== 'visible') return;
  if (!('wakeLock' in navigator) || wakeLockIgnored()) warnScreenMayLock();
  if (!('wakeLock' in navigator)) return;
  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!navActive()) { lock.release().catch(() => {}); return; } // ended while we were waiting
    wakeLock = lock;
    // The system can drop the lock at any time; the watchdog asks for it again.
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
  } catch {
    if (document.visibilityState === 'visible') warnScreenMayLock();
  } finally { wakeLockPending = false; }
}
function releaseWakeLock() { native?.allowSleep(); wakeLock?.release().catch(() => {}); wakeLock = null; }

// Phones pause GPS and drop the wake lock while the app is in the background.
function onForeground() {
  if (!navActive() || document.visibilityState !== 'visible') return;
  requestWakeLock();
  // The phone app's GPS keeps running in the background, so only retry it after a refusal.
  if (!nav.sim && (!native || nav.gpsDenied)) watchGps();
}
document.addEventListener('visibilitychange', onForeground);
window.addEventListener('pageshow', (e) => { if (e.persisted) onForeground(); });

setInterval(() => {
  if (!navActive() || document.visibilityState !== 'visible') return;
  requestWakeLock();
  if (!nav.sim && !nav.gpsDenied && nav.stopGps && Date.now() - nav.gpsHeard > GPS_STALE) watchGps();
}, WATCHDOG_INTERVAL);

// Remember the drive so it can carry on if the phone closes or reloads the app.
function saveSession() {
  if (!navActive() || nav.sim) return;
  try {
    localStorage.setItem('navSession', JSON.stringify({
      id: route.id, progress: nav.progress, located: nav.lastSeg != null,
      lastTs: nav.lastTs, startTime: nav.startTime, savedAt: Date.now(),
    }));
  } catch { /* storage full or blocked */ }
}
function clearSession() { try { localStorage.removeItem('navSession'); } catch { /* blocked */ } }
function loadSession() {
  try {
    const s = JSON.parse(localStorage.getItem('navSession'));
    if (s && Date.now() - s.savedAt < RESUME_WITHIN && Number.isFinite(s.progress)
      && data.routes.some((r) => r.id === s.id)) return s;
  } catch { /* unreadable */ }
  clearSession();
  return null;
}

// Browsers only allow speech after a tap, so a resumed drive needs one.
function askForVoiceTap() {
  if (native) { speak('Navigation resumed'); return; }
  notice('Navigation resumed. Tap the screen once to turn the voice back on.');
  document.addEventListener('click', () => {
    if (!navActive()) return;
    notice('');
    speak('Navigation resumed');
  }, { once: true });
}

// The back button or gesture asks first instead of closing the app mid-drive.
function guardBack() { if (!native && !history.state?.nav) history.pushState({ nav: true }, ''); }
function unguardBack() {
  $('confirm-end').classList.add('hidden');
  if (!native && history.state?.nav) history.back();
}
window.addEventListener('popstate', () => {
  if (navActive() && !history.state?.nav) $('confirm-end').classList.remove('hidden');
});

// Android's back button in the phone app. Returns false on the home screen.
native?.onBack(() => {
  const open = (id) => !$(id).classList.contains('hidden');
  if (open('arrived')) $('btn-done').click();
  else if (open('confirm-end')) $('btn-keep-going').click();
  else if (nav) $('confirm-end').classList.remove('hidden');
  else if (open('overview')) $('btn-back').click();
  else return false;
  return true;
});

/* ---------------- navigation ---------------- */
function startNav(sim, saved) {
  if (!route) return;
  stopNav();
  nav = {
    sim, lastSeg: null, progress: 0, following: true, offCount: 0, offRoute: false,
    lastReroute: 0, announced: route.steps.map(() => ({ far: false, near: false })),
    startTime: Date.now(), arrived: false, speedMult: 1, lastFix: null,
  };
  clearSession();
  if (saved) {
    nav.progress = Math.max(0, Math.min(route._len, saved.progress));
    nav.lastSeg = saved.located ? segAtAlong(route, nav.progress) : null;
    nav.lastTs = saved.lastTs;
    nav.startTime = saved.startTime;
  }
  saveSession();
  guardBack();
  notice('');
  clearOverlays();
  setSource('reroute', null);
  $('offroute').classList.add('hidden');
  $('gps-msg').classList.add('hidden');
  $('btn-recentre').classList.add('hidden');
  $('btn-speed').classList.toggle('hidden', !sim);
  $('btn-speed').textContent = '1x';
  updateMuteBtn();
  show('nav');
  // Hazard markers stay visible during navigation.
  route.hazards.forEach((h) => {
    const el = document.createElement('div');
    el.className = 'hz-marker';
    el.textContent = '!';
    overlayMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([h.lng, h.lat])
      .setPopup(new maplibregl.Popup({ offset: 18 }).setText(h.note)).addTo(map));
  });
  if (!userMarker) {
    const el = document.createElement('div');
    el.className = 'user-marker';
    el.innerHTML = '<svg viewBox="0 0 44 44" width="44" height="44"><circle cx="22" cy="22" r="20" fill="rgba(26,115,232,.18)"/><path d="M22 6 L34 34 L22 27 L10 34 Z" fill="#1a73e8" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>';
    userMarker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' });
  }
  const at = pointAtAlong(route, nav.progress);
  const seg = segAtAlong(route, nav.progress);
  userMarker.setLngLat(at).addTo(map);
  map.setPadding({ top: Math.round(window.innerHeight * 0.35), bottom: 80, left: 0, right: 0 });
  map.jumpTo({ center: at, ...navView(), bearing: bearing(route.geometry[seg], route.geometry[seg + 1]) });
  setSource('driven', nav.progress > 0 ? coordsBetween(route, 0, nav.progress) : null);
  setSource('remaining', coordsBetween(route, nav.progress, route._len));
  renderBanner();
  requestWakeLock();
  if (sim) startSim();
  else startGps();
}

function stopNav() {
  if (!nav) return;
  nav.stopGps?.();
  if (nav.simTimer) clearInterval(nav.simTimer);
  nav = null;
  clearSession();
  unguardBack();
  releaseWakeLock();
  stopSpeaking();
  userMarker?.remove();
  setSource('reroute', null);
}

function gpsMessage(text) {
  const el = $('gps-msg');
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

function startGps() {
  if (!native && !('geolocation' in navigator)) {
    gpsMessage('GPS is not available on this device or browser. Try "Preview drive" instead.');
    return;
  }
  if (!native && !window.isSecureContext) gpsMessage('Location needs a secure (https) page.');
  else gpsMessage('Waiting for GPS…');
  watchGps();
}

// Start listening for GPS, replacing any existing listener that may have gone quiet.
function watchGps() {
  nav.stopGps?.();
  nav.gpsHeard = Date.now();
  nav.stopGps = listenGps(
    (pos) => {
      if (!nav || nav.sim) return;
      nav.gpsHeard = Date.now();
      nav.gpsDenied = false;
      gpsMessage('');
      onPosition(pos);
    },
    (err) => {
      if (!nav) return;
      nav.gpsHeard = Date.now();
      nav.gpsDenied = err.code === 1;
      if (err.code === 1) {
        gpsMessage(native ? 'Location is off for this app. Tap here to open Settings and allow it.' : 'Location permission denied. Allow location for this site (iPhone: Settings > Privacy & Security > Location Services > Safari Websites), then try again.');
      } else if (err.code === 2) {
        gpsMessage('GPS position unavailable. Move somewhere with a clear view of the sky.');
      } else {
        gpsMessage('Still waiting for GPS…');
      }
    },
  );
}
function listenGps(onPos, onErr) {
  if (native) return native.watchPosition(onPos, onErr);
  if (!('geolocation' in navigator)) return null;
  const id = navigator.geolocation.watchPosition(onPos, onErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  return () => navigator.geolocation.clearWatch(id);
}

// The single position handler used by both real GPS and the preview simulator.
function onPosition(pos) {
  if (!nav || nav.arrived) return;
  const c = pos.coords;
  const here = [c.longitude, c.latitude];
  const accurate = c.accuracy == null || c.accuracy <= MAX_ACCURACY;
  const speed = c.speed != null && !Number.isNaN(c.speed) ? c.speed : null;
  const gpsHeading = speed != null && speed > 1.5 && c.heading != null && !Number.isNaN(c.heading) ? c.heading : null;
  // Forward search window: how far we could plausibly have driven since the last fix (50 m/s + slack).
  const dt = nav.lastTs != null ? Math.max(0, (pos.timestamp - nav.lastTs) / 1000) : 10;
  const s = snap(route, here, nav.lastSeg, gpsHeading, Math.min(500, 100 + dt * 50));
  nav.lastTs = pos.timestamp;

  // Only advance progress on decent fixes (or the first fix).
  if (accurate || nav.lastSeg == null) {
    if (!nav.offRoute || s.dist < OFF_ROUTE_M) {
      nav.lastSeg = s.seg;
      nav.progress = s.along;
    }
  }

  // Off-route detection.
  if (accurate) {
    if (s.dist > OFF_ROUTE_M) nav.offCount++;
    else nav.offCount = 0;
    if (!nav.offRoute && nav.offCount >= 2) {
      nav.offRoute = true;
      $('offroute').classList.remove('hidden');
      speak('You are off route');
    } else if (nav.offRoute && s.dist < BACK_ON_M) {
      nav.offRoute = false;
      $('offroute').classList.add('hidden');
      setSource('reroute', null);
    }
    if (nav.offRoute) maybeReroute(here);
  }

  saveSession();

  // Marker and camera.
  const heading = gpsHeading != null ? gpsHeading : bearing(route.geometry[s.seg], route.geometry[s.seg + 1]);
  userMarker.setLngLat(here).setRotation(heading);
  nav.lastFix = { here, heading };
  if (nav.following) {
    map.easeTo({ center: here, bearing: heading, ...navView(), duration: nav.sim ? SIM_INTERVAL / nav.speedMult : 900, easing: (t) => t });
  }

  // Route drawing.
  setSource('driven', coordsBetween(route, 0, nav.progress));
  setSource('remaining', coordsBetween(route, nav.progress, route._len));

  // Stats.
  const remaining = Math.max(0, route._len - nav.progress);
  const remainingS = route.duration_s * (remaining / route._len);
  $('st-remain').textContent = fmtDist(remaining);
  $('st-eta').textContent = fmtClock(new Date(Date.now() + remainingS * 1000));
  $('st-speed').textContent = speed != null ? Math.round(speed * 2.23694) : '–';

  renderBanner();
  announce();

  // Arrival.
  const end = route.geometry[route.geometry.length - 1];
  if (haversine(here, end) < 30 && nav.progress > 0.9 * route._len) arrive();
}

function nextStepIndex() {
  const along = route._stepAlong;
  for (let k = 1; k < along.length; k++) if (along[k] > nav.progress + 3) return k;
  return along.length - 1;
}

function renderBanner() {
  if (!nav) return;
  const k = nextStepIndex();
  const step = route.steps[k];
  const dist = Math.max(0, route._stepAlong[k] - nav.progress);
  $('mv-icon').textContent = maneuverIcon(step);
  $('mv-dist').textContent = fmtDist(dist);
  $('mv-instr').textContent = step ? step.instruction : '';
  const then = route.steps[k + 1];
  $('then').textContent = then ? `Then: ${then.instruction}` : '';
  $('then').classList.toggle('hidden', !then);
}

function announce() {
  if (!nav) return;
  const k = nextStepIndex();
  const step = route.steps[k];
  if (!step) return;
  const dist = route._stepAlong[k] - nav.progress;
  const flags = nav.announced[k];
  if (dist <= NEAR_ANNOUNCE) {
    if (!flags.near && step.type !== 'arrive') { flags.near = flags.far = true; speak(step.instruction); }
  } else if (dist <= FAR_ANNOUNCE && !flags.far) {
    flags.far = true;
    speak(`In ${spokenDist(dist)}, ${lowerFirst(step.instruction)}`);
  }
}

async function maybeReroute(here) {
  const now = Date.now();
  if (now - nav.lastReroute < REROUTE_THROTTLE) return;
  nav.lastReroute = now;
  const target = pointAtAlong(route, nav.progress + 50);
  const url = `${OSRM_URL}${here[0].toFixed(6)},${here[1].toFixed(6)};${target[0].toFixed(6)},${target[1].toFixed(6)}?overview=full&geometries=geojson`;
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const json = await res.json();
    if (nav && nav.offRoute && json.routes?.[0]) setSource('reroute', json.routes[0].geometry.coordinates);
  } catch { /* fail silently */ }
}

function arrive() {
  nav.arrived = true;
  clearSession();
  unguardBack();
  const mins = Math.max(1, Math.round((Date.now() - nav.startTime) / 60000));
  const wasSim = nav.sim;
  speak('You have arrived');
  setPracticed(route.id, true);
  $('arr-summary').textContent = `${route.name}: ${fmtDist(route._len)} in ${mins} min${wasSim ? ' (preview)' : ''}. Marked as practiced.`;
  $('arrived').classList.remove('hidden');
  if (nav.simTimer) clearInterval(nav.simTimer);
  nav.stopGps?.();
  releaseWakeLock();
}

/* ---------------- preview simulator ---------------- */
function startSim() {
  const offroute = params.get('offroute') === '1';
  let along = 0;
  const t0 = Date.now();
  const tick = () => {
    if (!nav) return;
    const p = pointAtAlong(route, along);
    const i = segAtAlong(route, along);
    let hdg = bearing(route.geometry[i], route.geometry[i + 1]);
    let pt = p;
    if (offroute && along > route._len * 0.4 && along < route._len * 0.55) pt = offsetPoint(p, 80, hdg + 90);
    onPosition({
      coords: { longitude: pt[0], latitude: pt[1], accuracy: 5, speed: SIM_SPEED, heading: hdg },
      timestamp: t0 + (along / SIM_SPEED) * 1000, // virtual time, so 4x looks like 30 mph
    });
    if (along >= route._len) { clearInterval(nav?.simTimer); return; }
    along = Math.min(route._len, along + SIM_SPEED * (SIM_INTERVAL / 1000) * nav.speedMult);
  };
  tick();
  nav.simTimer = setInterval(tick, SIM_INTERVAL);
}

/* ---------------- wiring ---------------- */
function bindUi() {
  $('btn-back').addEventListener('click', () => { show('home'); renderHome(); history.replaceState(null, '', location.pathname); });
  $('btn-start').addEventListener('click', () => { speak('Starting route', true); startNav(false); });
  $('btn-preview').addEventListener('click', () => { speak('Starting route', true); startNav(true); });
  $('btn-end').addEventListener('click', () => { stopNav(); openRoute(route.id); });
  $('btn-confirm-end').addEventListener('click', () => { stopNav(); openRoute(route.id); });
  $('btn-keep-going').addEventListener('click', () => { $('confirm-end').classList.add('hidden'); guardBack(); });
  $('gps-msg').addEventListener('click', () => { if (nav?.gpsDenied) native?.openSettings(); });
  $('notice').addEventListener('click', () => notice(''));
  $('btn-done').addEventListener('click', () => { $('arrived').classList.add('hidden'); stopNav(); show('home'); renderHome(); });
  $('btn-recentre').addEventListener('click', () => {
    if (!nav) return;
    nav.following = true;
    $('btn-recentre').classList.add('hidden');
    if (nav.lastFix) map.easeTo({ center: nav.lastFix.here, bearing: nav.lastFix.heading, ...navView(), duration: 600 });
  });
  $('btn-mute').addEventListener('click', () => {
    muted = !muted;
    localStorage.setItem('muted', muted ? '1' : '0');
    if (muted) stopSpeaking();
    updateMuteBtn();
  });
  $('btn-view').addEventListener('click', () => {
    view3d = !view3d;
    localStorage.setItem('view3d', view3d ? '1' : '0');
    applyView();
    if (nav?.lastFix && nav.following) map.easeTo({ center: nav.lastFix.here, bearing: nav.lastFix.heading, ...navView(), duration: 600 });
  });
  $('btn-speed').addEventListener('click', () => {
    if (!nav) return;
    nav.speedMult = nav.speedMult === 1 ? 4 : 1;
    $('btn-speed').textContent = `${nav.speedMult}x`;
  });
}

/* ---------------- 3D view ---------------- */
let view3d = localStorage.getItem('view3d') !== '0';
const navView = () => (view3d ? { pitch: 60, zoom: 17.5 } : { pitch: 0, zoom: 17 });

// Make the style's extruded buildings stand out: shade by height, add a sky.
function style3d() {
  if (map.getLayer('building-3d')) {
    map.setPaintProperty('building-3d', 'fill-extrusion-color', ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 0],
      0, '#e4ddd3', 10, '#c9c2ba', 25, '#9aa3ae', 60, '#6b7785']);
    map.setPaintProperty('building-3d', 'fill-extrusion-opacity', 0.9);
    map.setPaintProperty('building-3d', 'fill-extrusion-vertical-gradient', true);
  }
  if (map.setSky) map.setSky({ 'sky-color': '#9ec5f0', 'horizon-color': '#e8f1fb', 'fog-color': '#f2f4f7', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.8 });
  applyView();
}

function applyView() {
  $('btn-view').textContent = view3d ? '3D' : '2D';
  if (map?.getLayer('building-3d')) map.setLayoutProperty('building-3d', 'visibility', view3d ? 'visible' : 'none');
}

async function main() {
  bindUi();
  try {
    const res = await fetch('routes.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (e) {
    $('home-msg').textContent = `Could not load routes (${e.message}).`;
    return;
  }
  initMap();
  renderHome();
  show('home');
  const simId = params.get('sim');
  if (simId) {
    const ok = await openRoute(simId, { skipFit: true });
    if (ok) {
      try { await mapReady; startNav(true); } catch { /* map failed */ }
    }
    return;
  }
  const saved = loadSession();
  if (saved && await openRoute(saved.id, { skipFit: true })) {
    try {
      await mapReady;
      // The user may have gone back or picked another route while the map loaded.
      if (nav || route.id !== saved.id || $('overview').classList.contains('hidden')) return;
      startNav(false, saved);
      askForVoiceTap();
    } catch { /* map failed */ }
  }
}

if (!native && 'serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
main();
