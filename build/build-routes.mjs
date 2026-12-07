#!/usr/bin/env node
// Build routes.json from data/routes-source.json using the public OSRM demo server.
// Usage: node build/build-routes.mjs [src] [out]
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(ROOT, process.argv[2] || 'data/routes-source.json');
const OUT = resolve(ROOT, process.argv[3] || 'routes.json');
const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
const MAX_WP = 25;
const MIN_GAP_MS = 1100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastRequest = 0;

async function osrm(coords) {
  const url = OSRM + coords.map(([lng, lat]) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(';') +
    '?overview=full&geometries=geojson&steps=true&continue_straight=true';
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const wait = lastRequest + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'southall-routes-build' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.code !== 'Ok' || !json.routes?.length) throw new Error(`OSRM ${json.code}: ${json.message || ''}`);
      return json.routes[0];
    } catch (e) {
      lastErr = e;
      console.warn(`  request failed (attempt ${attempt}/3): ${e.message}`);
      await sleep(1500 * attempt);
    }
  }
  throw lastErr;
}

function chunk(wps) {
  if (wps.length <= MAX_WP) return [wps];
  const out = [];
  for (let i = 0; i < wps.length - 1; i += MAX_WP - 1) out.push(wps.slice(i, i + MAX_WP));
  return out;
}

const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

function instruction(type, modifier, name, exit, isFinal) {
  const onto = name ? ` onto ${name}` : '';
  const mod = modifier || 'straight';
  const turnWord = mod === 'straight' ? 'Continue straight'
    : mod === 'uturn' ? 'Make a U-turn'
    : `Turn ${mod}`;
  switch (type) {
    case 'depart': return name ? `Head off along ${name}` : 'Start the route';
    case 'arrive': return isFinal ? 'Arrive at the test centre' : `Arrive${name ? ' on ' + name : ''}`;
    case 'roundabout':
    case 'rotary':
      return exit ? `At the roundabout, take the ${ordinal(exit)} exit${onto}` : `Enter the roundabout${onto}`;
    case 'roundabout turn':
      return `At the roundabout, ${mod === 'straight' ? 'go straight on' : 'turn ' + mod}${onto}`;
    case 'exit roundabout':
    case 'exit rotary':
      return `Exit the roundabout${onto}`;
    case 'new name':
    case 'continue':
      if (mod === 'straight' || !modifier) return `Continue${onto || ' straight on'}`;
      if (mod === 'uturn') return `Make a U-turn${onto}`;
      return `Bear ${mod.replace('slight ', '')}${onto}`;
    case 'fork':
    case 'merge':
    case 'on ramp':
    case 'off ramp': {
      const side = mod.includes('left') ? 'left' : mod.includes('right') ? 'right' : null;
      if (type === 'merge') return `Merge${side ? ' ' + side : ''}${onto}`;
      return side ? `Keep ${side}${onto}` : `Continue${onto}`;
    }
    case 'end of road':
      return `At the end of the road, turn ${mod.includes('left') ? 'left' : mod.includes('right') ? 'right' : mod}${onto}`;
    case 'turn':
    default:
      return `${turnWord}${onto}`;
  }
}

async function buildRoute(r) {
  const chunks = chunk(r.waypoints);
  const geometry = [];
  const rawSteps = [];
  let distance = 0, duration = 0;
  for (let c = 0; c < chunks.length; c++) {
    const route = await osrm(chunks[c]);
    distance += route.distance;
    duration += route.duration;
    const coords = route.geometry.coordinates;
    for (const p of coords) {
      const last = geometry[geometry.length - 1];
      if (last && last[0] === p[0] && last[1] === p[1]) continue;
      geometry.push(p);
    }
    route.legs.forEach((leg) => leg.steps.forEach((s) => rawSteps.push(s)));
  }
  // Drop intermediate depart/arrive steps.
  const firstDepart = rawSteps.findIndex((s) => s.maneuver.type === 'depart');
  let finalArrive = -1;
  for (let i = rawSteps.length - 1; i >= 0; i--) if (rawSteps[i].maneuver.type === 'arrive') { finalArrive = i; break; }
  const steps = [];
  rawSteps.forEach((s, i) => {
    let t = s.maneuver.type;
    let modifier = s.maneuver.modifier || null;
    if (t === 'arrive' && i !== finalArrive) return;
    if (t === 'depart' && i !== firstDepart) {
      // A waypoint split the route here. Keep a real turn or street change,
      // otherwise the driver gets no instruction at this junction.
      const prev = rawSteps[i - 1];
      const prevName = prev ? (prev.name || prev.ref || '') : '';
      const d = prev ? ((s.maneuver.bearing_after - prev.maneuver.bearing_before + 540) % 360) - 180 : 0;
      const a = Math.abs(d);
      if (a < 30 && (s.name || s.ref || '') === prevName) return;
      const side = d < 0 ? 'left' : 'right';
      t = a < 30 ? 'new name' : 'turn';
      modifier = a < 20 ? 'straight' : a < 45 ? `slight ${side}` : a < 135 ? side : a < 170 ? `sharp ${side}` : 'uturn';
    }
    const name = s.name || s.ref || '';
    steps.push({
      type: t,
      modifier,
      name,
      instruction: instruction(t, modifier, name, s.maneuver.exit, i === finalArrive),
      location: s.maneuver.location.map((v) => +v.toFixed(6)),
      distance_m: Math.round(s.distance),
    });
  });
  // When the intermediate arrive dropped, its distance was 0 anyway; distances remain "distance until next step".
  return {
    id: r.id,
    name: r.name,
    source_url: r.source_url || null,
    confidence: r.confidence || 'unknown',
    notes: r.notes || '',
    distance_m: Math.round(distance),
    duration_s: Math.round(duration),
    geometry: geometry.map(([a, b]) => [+a.toFixed(6), +b.toFixed(6)]),
    steps,
    hazards: r.hazards || [],
  };
}

function fidelity(src, built) {
  const osrmNames = [];
  for (const s of built.steps) if (s.name && !osrmNames.includes(s.name)) osrmNames.push(s.name);
  const lower = osrmNames.map((n) => n.toLowerCase());
  const listed = src.streets || [];
  const missing = listed.filter((st) => {
    const l = st.toLowerCase();
    return !lower.some((n) => n.includes(l) || l.includes(n));
  });
  console.log(`\n== ${built.id}: ${built.name}`);
  const rows = Math.max(listed.length, osrmNames.length);
  console.log(`   ${'Listed streets'.padEnd(36)} | OSRM streets`);
  for (let i = 0; i < rows; i++) {
    const l = listed[i] ? (missing.includes(listed[i]) ? '!! ' : '   ') + listed[i] : '';
    console.log(`   ${l.padEnd(36)} | ${osrmNames[i] || ''}`);
  }
  console.log(missing.length ? `   MISMATCH ${built.id}: missing ${missing.join(', ')}` : `   OK ${built.id}`);
  return missing;
}

async function main() {
  const src = JSON.parse(await readFile(SRC, 'utf8'));
  const out = { centre: src.centre, generated_at: new Date().toISOString(), routes: [] };
  const summary = [];
  for (const r of src.routes) {
    if (!r.waypoints || r.waypoints.length < 2) { console.warn(`Skipping ${r.id}: fewer than 2 waypoints`); continue; }
    console.log(`Routing ${r.id} (${r.waypoints.length} waypoints)...`);
    try {
      const built = await buildRoute(r);
      out.routes.push(built);
      const missing = fidelity(r, built);
      summary.push(missing.length ? `MISMATCH ${r.id}: ${missing.join(', ')}` : `OK ${r.id}`);
    } catch (e) {
      console.error(`FAILED ${r.id}: ${e.message}`);
      summary.push(`FAILED ${r.id}: ${e.message}`);
    }
  }
  await writeFile(OUT, JSON.stringify(out) + '\n');
  console.log(`\nSummary:\n  ${summary.join('\n  ')}`);
  console.log(`Wrote ${out.routes.length} route(s) to ${OUT}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
