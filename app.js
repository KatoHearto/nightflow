// The page.
//
// It draws and wires; every number comes from src/, which the command-line
// tool shares byte for byte. The map is the primary instrument because the
// central claim of this program is spatial: the answer is an AREA, and a
// numbered list cannot say that while a shaded region can.

import { town, defaultSensors, mainsLengthKm, connectionCount } from './src/networks/town.js';
import { solveSteadyState } from './src/hydraulics/gga.js';
import { simulate, series } from './src/hydraulics/eps.js';
import { sensitivityMatrix } from './src/analysis/sensitivity.js';
import { rankCandidates, plausibleSet, searchPlan } from './src/analysis/localise.js';
import { demandStressTest, noiseStressTest, detectionThreshold } from './src/analysis/uncertainty.js';
import { withLeakAt, benchmark } from './src/analysis/evaluate.js';
import { nightFlowAnalysis } from './src/analysis/nightflow.js';
import { placeSensors } from './src/analysis/place.js';
import { METHOD_LIMITS } from './src/analysis/limits.js';
import { Leak } from './src/leak/models.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const INK = {};
function palette() {
  const s = getComputedStyle(document.documentElement);
  for (const k of ['ink', 'dim', 'faint', 'rule', 'plate', 'plate-2', 'water', 'leak', 'sensor', 'plausible', 'ok']) {
    INK[k] = s.getPropertyValue(`--${k}`).trim();
  }
}

const state = {
  net: null,
  base: null,
  truth: 'J6-3',
  leakLps: 8,
  sensorCount: 5,
  layout: 'rule',
  demandSigma: 0.15,
  noiseM: 0.02,
  sensors: [],
  result: null,
  night: null,
  benchCache: new Map(),
  greedyCache: new Map(),
};

function fit(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || 800;
  const h = canvas.clientHeight || 400;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

/* ------------------------------------------------------------ computation */

function recompute() {
  const net = state.net;
  const base = state.base;

  state.sensors =
    state.layout === 'greedy' ? greedySensors(state.sensorCount) : defaultSensors(net, state.sensorCount);

  const sens = sensitivityMatrix(net, base, state.sensors);
  const node = net.node(state.truth);
  const p = Math.max(base.head[node.index] - node.elevation, 1);
  const planted = withLeakAt(net, base, state.truth, {
    coefficient: state.leakLps / 1000 / p ** 1.15,
    exponent: 1.15,
  });
  if (!planted.ok) return;

  const residual = state.sensors.map(
    (id) => planted.result.head[net.node(id).index] - base.head[net.node(id).index],
  );
  const rank = rankCandidates(sens, residual);
  const ps = plausibleSet(sens, residual, { noiseM: state.noiseM });
  const baseDemands = sens.candidates.map((id) => net.node(id).demand);
  const st = demandStressTest({
    sensAll: sens, sensCandidates: sens, residual, baseDemands,
    relativeSigma: state.demandSigma, draws: 300, sensorNoiseM: state.noiseM,
  });
  const nt = noiseStressTest({ sensCandidates: sens, residual, noiseM: state.noiseM, draws: 200 });
  const dt = detectionThreshold(sens, { noiseM: state.noiseM, snr: 3 });

  state.result = { sens, planted, residual, rank, ps, st, nt, dt, plan: searchPlan(rank, { coverage: 0.85, maxStops: 10 }) };

  // The night, with the same leak running.
  const leak = new Leak({
    id: 'ui', nodeId: state.truth,
    coefficient: state.leakLps / 1000 / p ** 1.15, exponent: 1.15,
  });
  const run = simulate(net, { durationSeconds: 23 * 3600, stepSeconds: 1800, leaks: [leak] });
  const inletSeries = run.steps.map((s) => ({ seconds: s.seconds, value: s.supply }));
  const probe = state.sensors[0];
  state.night = {
    run,
    inletSeries,
    analysis: nightFlowAnalysis({
      inletSeries,
      pressureSeries: series(run, 'pressure', net.node(probe).index),
      properties: connectionCount(net),
    }),
  };
}

function greedySensors(count) {
  if (state.greedyCache.has(count)) return state.greedyCache.get(count);
  const p = placeSensors(state.net, { count, sampleCap: 60 });
  const out = p.ok ? p.sensors : defaultSensors(state.net, count);
  state.greedyCache.set(count, out);
  return out;
}

/* ------------------------------------------------------------------ map */

function drawMap() {
  const { ctx, w, h } = fit($('map'));
  const net = state.net;
  const { sens, planted, rank, ps } = state.result;

  const xs = net.nodes.filter((n) => n.x != null).map((n) => n.x);
  const ys = net.nodes.filter((n) => n.y != null).map((n) => n.y);
  const pad = 34;
  const sx = (x) => pad + ((x - Math.min(...xs)) / (Math.max(...xs) - Math.min(...xs))) * (w - 2 * pad);
  const sy = (y) => h - pad - ((y - Math.min(...ys)) / (Math.max(...ys) - Math.min(...ys))) * (h - 2 * pad);

  const junctions = net.nodes.filter((n) => n.type === 'junction');
  const pressures = junctions.map((n) => planted.result.pressure[n.index]);
  const pLo = Math.min(...pressures);
  const pHi = Math.max(...pressures);
  const shade = (p) => {
    const t = (p - pLo) / Math.max(pHi - pLo, 1e-9);
    // Low pressure is drawn dark and high pressure bright: pressure is the
    // thing the network delivers, so more of it reads as more ink.
    return `rgba(63, 169, 196, ${0.18 + 0.62 * t})`;
  };

  // Pipes, width by diameter.
  for (const l of net.links) {
    const a = net.nodes[l.from];
    const b = net.nodes[l.to];
    if (a.x == null || b.x == null) continue;
    ctx.strokeStyle = INK.rule;
    ctx.lineWidth = Math.max(1, l.diameter * 9);
    ctx.beginPath();
    ctx.moveTo(sx(a.x), sy(a.y));
    ctx.lineTo(sx(b.x), sy(b.y));
    ctx.stroke();
  }

  // The plausible set as a REGION -- the point of the whole map.
  //
  // Drawn as overlapping discs that ACCUMULATE, so adjacent members merge into
  // one shape. Drawn as separate halos, as the first version did, it read as a
  // scatter of dots and lost the entire argument: the answer is an area.
  const inSet = new Set(ps.members.map((m) => m.candidate));
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const n of junctions) {
    if (!inSet.has(n.id)) continue;
    const cx = sx(n.x);
    const cy = sy(n.y);
    const r = 26;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, 'rgba(143, 127, 212, 0.30)');
    g.addColorStop(1, 'rgba(143, 127, 212, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // Junctions, filled by pressure.
  const bestId = rank.best.candidate;
  for (const n of junctions) {
    const x = sx(n.x);
    const y = sy(n.y);
    ctx.fillStyle = shade(planted.result.pressure[n.index]);
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fill();
    if (inSet.has(n.id)) {
      ctx.strokeStyle = INK.plausible;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  // Sources and tanks.
  for (const n of net.nodes) {
    if (n.type === 'junction' || n.x == null) continue;
    ctx.fillStyle = INK.water;
    ctx.fillRect(sx(n.x) - 6, sy(n.y) - 6, 12, 12);
    ctx.fillStyle = INK.dim;
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.fillText(n.id, sx(n.x) - 6, sy(n.y) - 10);
  }

  // Sensors.
  for (const id of state.sensors) {
    const n = net.node(id);
    ctx.strokeStyle = INK.sensor;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(sx(n.x), sy(n.y), 9, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(sx(n.x), sy(n.y) - 13);
    ctx.lineTo(sx(n.x), sy(n.y) - 9);
    ctx.stroke();
  }

  // The best guess and the truth. When they coincide -- which is the good case
  // -- one label above the other would collide, so they are stacked instead.
  const same = bestId === state.truth;
  const mark = (id, colour, label, radius, dy) => {
    const n = net.node(id);
    if (!n) return;
    ctx.strokeStyle = colour;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx(n.x), sy(n.y), radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = colour;
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.fillText(label, sx(n.x) + radius + 4, sy(n.y) + dy);
  };
  mark(bestId, INK.plausible, 'best guess', 13, same ? -14 : -4);
  mark(state.truth, INK.leak, same ? 'and the leak' : 'the leak', 7, same ? -2 : -4);
  if (!same) {
    // A line between them, because the distance IS the error.
    const a = net.node(bestId);
    const b = net.node(state.truth);
    ctx.save();
    ctx.strokeStyle = INK.leak;
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(sx(a.x), sy(a.y));
    ctx.lineTo(sx(b.x), sy(b.y));
    ctx.stroke();
    ctx.restore();
  }

  // Pressure key, in a corner rather than across the map.
  const kx = w - pad - 150;
  const ky = pad - 12;
  ctx.fillStyle = INK.plate;
  ctx.fillRect(kx - 6, ky - 4, 156, 26);
  const grad = ctx.createLinearGradient(kx, 0, kx + 90, 0);
  grad.addColorStop(0, shade(pLo));
  grad.addColorStop(1, shade(pHi));
  ctx.fillStyle = grad;
  ctx.fillRect(kx, ky + 8, 90, 6);
  ctx.fillStyle = INK.dim;
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.fillText('pressure', kx, ky + 5);
  ctx.fillText(`${pLo.toFixed(0)}`, kx, ky + 24);
  ctx.fillText(`${pHi.toFixed(0)} m`, kx + 70, ky + 24);
  void sens;
}

/* ------------------------------------------------------------ night chart */

function drawNight() {
  const { ctx, w, h } = fit($('night'));
  const steps = state.night.run.steps;
  if (!steps.length) return;
  const pad = { l: 46, r: 60, t: 14, b: 26 };
  const maxV = Math.max(...steps.map((s) => s.supply)) * 1.1;
  const x = (sec) => pad.l + (sec / (23 * 3600)) * (w - pad.l - pad.r);
  const y = (v) => h - pad.b - (v / maxV) * (h - pad.t - pad.b);

  // The night window, as a region.
  ctx.fillStyle = INK.plate2 ?? INK['plate-2'];
  ctx.globalAlpha = 0.8;
  ctx.fillRect(x(2 * 3600), pad.t, x(4 * 3600) - x(2 * 3600), h - pad.t - pad.b);
  ctx.globalAlpha = 1;
  ctx.fillStyle = INK.dim;
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.fillText('02:00 - 04:00', x(2 * 3600) + 3, pad.t + 11);

  ctx.strokeStyle = INK.rule;
  ctx.lineWidth = 1;
  for (const v of [0, maxV / 2, maxV]) {
    ctx.beginPath();
    ctx.moveTo(pad.l, y(v));
    ctx.lineTo(w - pad.r, y(v));
    ctx.stroke();
    ctx.fillStyle = INK.dim;
    ctx.fillText((v * 1000).toFixed(0), 6, y(v) + 3);
  }
  for (let hr = 0; hr <= 23; hr += 4) {
    ctx.fillStyle = INK.dim;
    ctx.fillText(`${hr}h`, x(hr * 3600) - 6, h - 8);
  }

  const line = (key, colour, width) => {
    ctx.strokeStyle = colour;
    ctx.lineWidth = width;
    ctx.beginPath();
    steps.forEach((s, i) => {
      const px = x(s.seconds);
      const py = y(s[key]);
      i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
    });
    ctx.stroke();
  };
  line('supply', INK.water, 1.8);
  line('leakTotal', INK.leak, 1.8);

  const last = steps[steps.length - 1];
  ctx.fillStyle = INK.water;
  ctx.fillText(`${(last.supply * 1000).toFixed(1)} l/s in`, w - pad.r + 4, y(last.supply));
  ctx.fillStyle = INK.leak;
  ctx.fillText(`${(last.leakTotal * 1000).toFixed(1)} l/s lost`, w - pad.r + 4, y(last.leakTotal));
}

/* ---------------------------------------------------------------- panels */

function readout(el_, rows) {
  el_.innerHTML = '';
  for (const [k, v, note, cls] of rows) {
    const tr = document.createElement('tr');
    tr.append(
      Object.assign(document.createElement('th'), { textContent: k }),
      Object.assign(document.createElement('td'), { textContent: v, className: `v ${cls ?? ''}` }),
      Object.assign(document.createElement('td'), { textContent: note ?? '', className: 'n' }),
    );
    el_.append(tr);
  }
}

function renderVerdict() {
  const { rank, ps, st, nt, dt } = state.result;
  const v = $('verdict');
  v.dataset.v = st.verdict;
  v.innerHTML = '';
  v.append(el('b', null, st.verdict.replace('-', ' ')));
  v.append(el('span', null, st.why.split('. ').slice(-1)[0]));

  readout($('tests'), [
    ['Best guess', rank.best.candidate, `${(rank.best.leakM3s * 1000).toFixed(2)} l/s, explains ${(rank.best.explained * 100).toFixed(0)} % of the residual.`, 'set'],
    ['The truth', state.truth, rank.best.candidate === state.truth ? 'The first row is right this time.' : `The first row is wrong. It is ${state.truth} — click a different junction to move it.`, 'hi'],
    ['Margin', `${(rank.margin * 100).toFixed(1)} %`, 'How far the winner beats the runner-up, as a share of the residual. Under 5 % is a tie.'],
    ['Demand test', `${(st.stability * 100).toFixed(0)} % stable`, st.stabilityIsNotCorrectness.split('. ')[0] + '.'],
    ['Noise test', `${(nt.stability * 100).toFixed(0)} % stable`, `Instrument noise alone moved the top pick across ${nt.distinct} different locations.`],
    ['Plausible set', `${ps.size} of ${ps.total}`, ps.why.split('. ').slice(1).join('. '), 'set'],
    ['Invisible below', `${dt.medianLps.toFixed(2)} l/s`, 'A leak smaller than this at the median candidate cannot be seen at all with this layout and noise.'],
  ]);

  // The bar shows how much WORSE each candidate is than the leader, measured
  // in sensor-noise widths. Showing "explains 97 %" instead, as the first
  // version did, drew ten bars of the same length: every candidate explains
  // nearly all of the residual, and the only thing that separates them is a
  // difference far smaller than the noise. Which is the finding, and the bar
  // now says it.
  const byId = new Map(rank.ranking.map((r) => [r.candidate, r]));
  const best = rank.ranking[0].misfit;
  const band = ps.band || 1e-9;
  const list = $('itinerary');
  list.innerHTML = '';
  for (const s of state.result.plan.stops) {
    const r = byId.get(s.candidate);
    const worseBy = (r.misfit - best) / band;
    const li = el('li');
    if (s.candidate === state.truth) li.classList.add('truth');
    li.append(el('span', 'id', s.candidate));
    li.append(el('span', null, `${s.leakLps.toFixed(2)} l/s`));
    const bar = el('span', 'bar');
    const fillEl = el('i');
    // Full bar = indistinguishable from the leader; empty = clearly worse.
    fillEl.style.width = `${Math.max(0, Math.min(100, (1 - worseBy) * 100))}%`;
    bar.append(fillEl);
    li.append(bar);
    li.append(el('span', 'n',
      worseBy < 1
        ? `within the noise of the leader (${worseBy.toFixed(2)} noise widths behind)`
        : `${worseBy.toFixed(1)} noise widths behind: distinguishable`));
    list.append(li);
  }
}

function renderNight() {
  const a = state.night.analysis;
  const s = state.night.run.summary;
  readout($('night-readout'), [
    ['Minimum night flow', `${(a.mnfM3s * 1000).toFixed(2)} l/s`, `The lowest sustained inflow, at ${(a.mnfAtSeconds / 3600).toFixed(1)} h.`, 'cool'],
    ['Legitimate night use', `${(a.legitimateM3s * 1000).toFixed(2)} l/s`, a.assumptions[0]],
    ['Net night flow', `${(a.netNightFlowM3s * 1000).toFixed(2)} l/s`, 'What is left after the assumption. This is the leakage estimate.', 'hi'],
    ['Night-day factor', a.nightDayFactor ? a.nightDayFactor.toFixed(2) : '—', 'Not 24. Pressure peaks at night, so the leak is running fastest exactly when it is measured.'],
    ['Daily loss', `${a.dailyLeakageM3.toFixed(0)} m³`, `Against a mean supply of ${s.supplyMeanLps.toFixed(1)} l/s, that is ${(s.leakShare * 100).toFixed(0)} % of everything pumped.`, 'hi'],
  ]);
}

function renderBench() {
  const box = $('bench');
  box.innerHTML = '';
  const grid = el('div', 'bench-grid');
  const head = el('div', 'bench-row head');
  for (const t of ['leak l/s', 'exact node', 'within 1 pipe', 'in the top 5', 'median miss']) head.append(el('span', 'engraved', t));
  grid.append(head);

  for (const leakLps of [2, 5, 10, 20]) {
    const key = `${state.sensors.join()}|${leakLps}`;
    let b = state.benchCache.get(key);
    if (!b) {
      b = benchmark(state.net, { sensors: state.sensors, leakLps, sample: 22, sensorNoiseM: state.noiseM });
      state.benchCache.set(key, b);
    }
    if (!b.ok) continue;
    const row = el('div', 'bench-row');
    row.append(el('span', null, String(leakLps)));
    for (const value of [b.top1, b.within1Hop, b.top5]) {
      const cell = el('span', 'cellbar');
      cell.append(el('span', null, `${(value * 100).toFixed(0)} %`));
      const bar = el('i');
      bar.style.width = `${value * 100}%`;
      cell.append(bar);
      row.append(cell);
    }
    row.append(el('span', null, `${b.medianHops} pipes, ${b.medianMetres?.toFixed(0)} m`));
    grid.append(row);
  }
  box.append(grid);
  box.append(el('p', 'bench-note',
    `Each row is ${22} leaks planted at known junctions with ${state.sensors.length} sensors and ` +
    `${(state.noiseM * 100).toFixed(0)} cm of noise, then found again. Nothing here is a projection. ` +
    'This is why the panel above gives an itinerary: for a small leak the exact pipe is first less than a quarter of the time, ' +
    'while the search area is a fraction of the district — which is still worth a great deal to a crew.'));
}

/* --------------------------------------------------------------- masthead */

function renderMast() {
  const { st, ps, rank } = state.result;
  const s = state.night.run.summary;
  const cells = [
    ['c-leak', `${s.leakMeanLps.toFixed(1)} l/s`, 'LOST, MEAN OVER THE DAY'],
    ['c-water', `${(s.leakShare * 100).toFixed(0)} %`, 'OF EVERYTHING PUMPED'],
    ['c-set', `${ps.size}`, `CANDIDATES THAT FIT EQUALLY WELL, OF ${ps.total}`],
    ['', st.verdict.replace('-', ' '), `VERDICT, MARGIN ${(rank.margin * 100).toFixed(1)} %`],
  ];
  $('mast-numbers').innerHTML = cells
    .map(([c, v, k]) => `<div class="cell ${c}"><b>${v}</b><span class="engraved">${k}</span></div>`)
    .join('');
}

function renderFooter() {
  $('limits').innerHTML = Object.entries(METHOD_LIMITS)
    .map(([id, m]) => `<li><b>${id}</b>${m.does} <span class="cannot">It cannot ${m.cannot[0].toLowerCase()}${m.cannot.slice(1)}</span></li>`)
    .join('');

  $('sources').innerHTML = [
    ['Liemberger &amp; Wyatt, IWA Water Supply (2019)', '346 million m3 per day of non-revenue water; 126 billion m3 a year; USD 39 billion at 0.31 per m3.'],
    ['Todini &amp; Pilati (1988)', 'The global gradient algorithm. Mass and energy conserved by a Newton scheme on the head equations.'],
    ['Alperovits &amp; Shamir (1977)', 'The Two-Loop benchmark, whose published least-cost diameters this solver reproduces against the 30 m constraint.'],
    ['FAVAD literature', 'Leakage exponent N1 between 0.5 and 2.79, median near 1.15. The same leak gives different exponents at different pressures.'],
    ['IWA water balance and ILI', 'The standard table, which forces apparent losses to be separated from real ones.'],
  ].map(([b, t]) => `<li><b>${b}</b>${t}</li>`).join('');
}

/* ----------------------------------------------------------------- wiring */

function redraw() {
  palette();
  recompute();
  if (!state.result) return;
  drawMap();
  drawNight();
  renderVerdict();
  renderNight();
  renderMast();
  renderBench();
}

function pickNode(ev) {
  const canvas = $('map');
  const rect = canvas.getBoundingClientRect();
  const px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
  const py = (ev.touches ? ev.touches[0].clientY : ev.clientY) - rect.top;
  const net = state.net;
  const xs = net.nodes.filter((n) => n.x != null).map((n) => n.x);
  const ys = net.nodes.filter((n) => n.y != null).map((n) => n.y);
  const pad = 34;
  const sx = (x) => pad + ((x - Math.min(...xs)) / (Math.max(...xs) - Math.min(...xs))) * (rect.width - 2 * pad);
  const sy = (y) => rect.height - pad - ((y - Math.min(...ys)) / (Math.max(...ys) - Math.min(...ys))) * (rect.height - 2 * pad);

  let best = null;
  for (const n of net.nodes) {
    if (n.type !== 'junction') continue;
    const d = Math.hypot(sx(n.x) - px, sy(n.y) - py);
    if (!best || d < best.d) best = { id: n.id, d };
  }
  if (best && best.d < 24) {
    state.truth = best.id;
    state.benchCache.clear();
    redraw();
  }
}

function bind(id, outId, set, fmt) {
  const input = $(id);
  $(outId).textContent = fmt(Number(input.value));
  let t;
  input.addEventListener('input', () => {
    set(Number(input.value));
    $(outId).textContent = fmt(Number(input.value));
    clearTimeout(t);
    t = setTimeout(redraw, 120);
  });
}

function init() {
  palette();
  state.net = town();
  state.base = solveSteadyState(state.net);

  bind('leak-size', 'leak-size-o', (v) => { state.leakLps = v; state.benchCache.clear(); }, (v) => `${v} l/s`);
  bind('sensor-count', 'sensor-count-o', (v) => { state.sensorCount = v; state.benchCache.clear(); }, (v) => `${v}`);
  bind('demand-sigma', 'demand-sigma-o', (v) => { state.demandSigma = v / 100; }, (v) => `${v} %`);
  bind('noise', 'noise-o', (v) => { state.noiseM = v / 100; state.benchCache.clear(); }, (v) => `${v} cm`);

  $('btn-rule').addEventListener('click', () => {
    state.layout = 'rule';
    state.benchCache.clear();
    $('btn-rule').classList.add('on');
    $('btn-greedy').classList.remove('on');
    redraw();
  });
  $('btn-greedy').addEventListener('click', () => {
    state.layout = 'greedy';
    state.benchCache.clear();
    $('btn-greedy').classList.add('on');
    $('btn-rule').classList.remove('on');
    redraw();
  });

  $('map').addEventListener('pointerdown', pickNode);

  $('legend').innerHTML =
    '<span><i class="sw-water"></i>pressure, low to high</span>' +
    '<span><i class="sw-leak"></i>the leak</span>' +
    '<span><i class="sw-sensor"></i>a pressure sensor</span>' +
    '<span><i class="sw-plausible"></i>fits the readings equally well</span>';

  renderFooter();

  let t;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      drawMap();
      drawNight();
    }, 120);
  });
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', redraw);

  const info = `${mainsLengthKm(state.net).toFixed(1)} km of mains, ${connectionCount(state.net)} connections`;
  document.title = `nightflow — ${info}`;
  redraw();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
