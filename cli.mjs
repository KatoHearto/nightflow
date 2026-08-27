#!/usr/bin/env node
// nightflow on the command line.
//
// The page is for looking at one district. This is for a utility with three
// hundred of them, and it shares the whole engine with the page -- there is no
// second implementation to drift.
//
//   nightflow solve model.inp
//   nightflow solve --town --sensors 6
//   nightflow simulate model.inp --hours 24 --leak J7-5:5
//   nightflow nightflow model.inp --properties 4200
//   nightflow locate model.inp --sensors J1,J2,J3 --measured 41.2,38.7,44.0
//   nightflow place model.inp --count 10
//   nightflow calibrate model.inp --observe J1=41.2,J2=38.7
//   nightflow bench --town --leak 5 --sensors 5
//   nightflow inp model.inp --check
//   nightflow explain
//
// Nothing here touches the network. A distribution model is critical
// infrastructure and does not leave the machine it is read on.

import { readFileSync, writeFileSync } from 'node:fs';

import { readInp, writeInp } from './src/io/inp.js';
import { solveSteadyState, findLoops, loopEnergyError } from './src/hydraulics/gga.js';
import { simulate, diurnalPattern, series } from './src/hydraulics/eps.js';
import { Leak, N1 } from './src/leak/models.js';
import { town, defaultSensors, mainsLengthKm, connectionCount } from './src/networks/town.js';
import { twoLoop, pressureCheck } from './src/networks/twoloop.js';
import { sensitivityMatrix, verifySensitivity, distinguishability } from './src/analysis/sensitivity.js';
import { rankCandidates, plausibleSet, searchPlan } from './src/analysis/localise.js';
import { demandStressTest, detectionThreshold, noiseStressTest } from './src/analysis/uncertainty.js';
import { benchmark, sweep } from './src/analysis/evaluate.js';
import { nightFlowAnalysis, waterBalance, infrastructureLeakageIndex } from './src/analysis/nightflow.js';
import { detectStep, nightFlowTrend } from './src/analysis/detect.js';
import { calibrateRoughness, groupByDiameter } from './src/analysis/calibrate.js';
import { placeSensors, improveExisting } from './src/analysis/place.js';
import { METHOD_LIMITS } from './src/analysis/limits.js';

const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  } else positional.push(a);
}

const cmd = positional[0] ?? 'help';
const lps = (q) => (q * 1000).toFixed(2);
const pad = (s, n) => String(s).padEnd(n);

function loadNetwork() {
  if (flags.town) {
    return { net: town({ seed: Number(flags.seed ?? 20260828) }), ledger: null };
  }
  if (flags.twoloop) return { net: twoLoop(), ledger: null };
  const file = positional[1];
  if (!file) {
    console.error('give an .inp file, or --town for the synthetic one, or --twoloop for the benchmark');
    process.exit(2);
  }
  const { network, ledger } = readInp(readFileSync(file, 'utf8'));
  return { net: network, ledger, file };
}

function reportLedger(ledger) {
  if (!ledger) return;
  const total =
    ledger.ignoredSections.length + ledger.unknownSections.length + ledger.unparsedLines.length;
  if (!total) {
    console.log('The model was read in full.');
    return;
  }
  console.log(`\nWHAT WAS NOT READ (${total} item${total === 1 ? '' : 's'}):`);
  for (const s of ledger.ignoredSections) console.log(`  [${s.section}] line ${s.line}: ${s.why}`);
  for (const s of ledger.unknownSections) console.log(`  [${s.section}] line ${s.line}: unknown section`);
  for (const l of ledger.unparsedLines.slice(0, 10)) console.log(`  line ${l.line ?? '?'}: ${l.text} -- ${l.why}`);
  if (ledger.notes.length) console.log(`  ${ledger.notes[0]}`);
}

function parseLeaks(spec, net, base) {
  if (!spec) return [];
  return String(spec).split(',').map((part, i) => {
    const [id, lpsStr] = part.split(':');
    const node = net.node(id);
    if (!node) throw new Error(`no such node: ${id}`);
    const head = base ? Math.max(base.head[node.index] - node.elevation, 1) : 40;
    const size = Number(lpsStr ?? 5) / 1000;
    return new Leak({ id: `cli-${i}`, nodeId: id, coefficient: size / head ** N1.typical, exponent: N1.typical });
  });
}

/* ------------------------------------------------------------------ solve */

if (cmd === 'solve') {
  const { net, ledger } = loadNetwork();
  reportLedger(ledger);
  const v = net.validate();
  if (!v.ok) {
    console.log('\nSTRUCTURAL PROBLEMS:');
    for (const p of v.problems) console.log(`  [${p.kind}] ${p.why}`);
    if (v.problems.some((p) => p.kind === 'no-source')) process.exit(1);
  }

  const t0 = Date.now();
  const r = solveSteadyState(net);
  const ms = Date.now() - t0;
  console.log(`\n${JSON.stringify(net.summary())}`);
  if (!r.converged) {
    console.log(`\nDID NOT CONVERGE: ${r.why}`);
    process.exit(1);
  }
  console.log(`\nSolved in ${r.iterations} iterations, ${ms} ms.`);
  console.log(`Mass balance: worst node off by ${r.balance.worst.toExponential(2)} m3/s at ${r.balance.worstNode}.`);

  const loops = findLoops(net);
  const worstLoop = loops.length ? Math.max(...loops.map((l) => Math.abs(loopEnergyError(net, r, l)))) : 0;
  console.log(`Energy balance: ${loops.length} independent loops, worst closure error ${worstLoop.toExponential(2)} m.`);

  const junctions = net.nodes.filter((n) => n.type === 'junction');
  const pressures = junctions.map((n) => ({ id: n.id, p: r.pressure[n.index] }));
  pressures.sort((a, b) => a.p - b.p);
  console.log('\nLowest pressures:');
  for (const x of pressures.slice(0, 8)) console.log(`  ${pad(x.id, 10)} ${x.p.toFixed(2)} m`);
  const below = pressures.filter((x) => x.p < Number(flags.min ?? 20));
  if (below.length) console.log(`  ${below.length} node(s) below ${flags.min ?? 20} m.`);
  console.log(`\nSupply: ${lps(r.balance.supply.reduce((s, x) => s + x.outflow, 0))} l/s from ${r.balance.supply.length} source(s).`);
} else if (cmd === 'simulate') {
  /* --------------------------------------------------------- simulate */
  const { net, ledger } = loadNetwork();
  reportLedger(ledger);
  if (!net.patterns.size) {
    net.patterns.set('auto', diurnalPattern());
    for (const n of net.nodes) if (n.type === 'junction' && !n.pattern) n.pattern = 'auto';
    console.log('No demand pattern in the model; a standard residential diurnal pattern was applied.');
  }
  const base = solveSteadyState(net);
  const leaks = parseLeaks(flags.leak, net, base);
  const hours = Number(flags.hours ?? 24);
  const run = simulate(net, {
    durationSeconds: hours * 3600,
    stepSeconds: Number(flags.step ?? 3600),
    leaks,
  });
  console.log(`\n${run.steps.length} steps over ${hours} h. ${run.complete ? 'Completed.' : 'STOPPED EARLY.'}`);
  for (const w of run.warnings.slice(0, 5)) console.log(`  warning at ${(w.seconds / 3600).toFixed(1)} h: ${w.why}`);
  const s = run.summary;
  console.log(`\nSupply  mean ${s.supplyMeanLps.toFixed(2)} l/s   min ${s.minSupplyLps.toFixed(2)}   max ${s.maxSupplyLps.toFixed(2)}`);
  console.log(`Demand  mean ${s.demandMeanLps.toFixed(2)} l/s`);
  if (leaks.length) {
    console.log(`Leak    mean ${s.leakMeanLps.toFixed(2)} l/s, ${(s.leakShare * 100).toFixed(1)} % of supply`);
  }
  console.log(`Worst mass error ${s.worstMassError.toExponential(2)} m3/s.`);
  console.log('\nhour   supply l/s   leak l/s');
  for (const st of run.steps.filter((_, i) => i % Math.ceil(run.steps.length / 12) === 0)) {
    console.log(`  ${pad((st.seconds / 3600).toFixed(1), 5)}${pad(lps(st.supply), 13)}${lps(st.leakTotal)}`);
  }
} else if (cmd === 'nightflow') {
  /* -------------------------------------------------------- nightflow */
  const { net, ledger } = loadNetwork();
  reportLedger(ledger);
  if (!net.patterns.size) {
    net.patterns.set('auto', diurnalPattern());
    for (const n of net.nodes) if (n.type === 'junction' && !n.pattern) n.pattern = 'auto';
  }
  const base = solveSteadyState(net);
  const leaks = parseLeaks(flags.leak, net, base);
  const run = simulate(net, { durationSeconds: 23 * 3600, stepSeconds: 1800, leaks });
  const inletSeries = run.steps.map((s) => ({ seconds: s.seconds, value: s.supply }));
  const probe = flags.pressureAt ?? net.nodes.find((n) => n.type === 'junction').id;
  const pressureSeries = series(run, 'pressure', net.node(probe).index);

  const properties = Number(flags.properties ?? connectionCount(net) ?? 0);
  const nf = nightFlowAnalysis({ inletSeries, pressureSeries, properties, n1: Number(flags.n1 ?? N1.typical) });

  console.log('\nNIGHT FLOW');
  console.log(`  minimum night flow      ${lps(nf.mnfM3s)} l/s at ${(nf.mnfAtSeconds / 3600).toFixed(1)} h`);
  console.log(`  legitimate night use    ${lps(nf.legitimateM3s)} l/s  (${properties} properties)`);
  console.log(`  net night flow          ${lps(nf.netNightFlowM3s)} l/s`);
  console.log(`  night-day factor        ${nf.nightDayFactor?.toFixed(2) ?? 'not computed'}`);
  console.log(`  daily leakage           ${nf.dailyLeakageM3.toFixed(0)} m3/day  (${nf.dailyLeakageLps.toFixed(2)} l/s average)`);
  for (const a of nf.assumptions) console.log(`\n  ASSUMED: ${a}`);
  if (nf.caveat) console.log(`\n  CAVEAT: ${nf.caveat}`);

  const inputM3 = (run.summary.supplyMeanLps / 1000) * 86400;
  const wb = waterBalance({
    systemInputM3: inputM3,
    billedMeteredM3: Number(flags.billed ?? (run.summary.demandMeanLps / 1000) * 86400 * 0.92),
    unauthorisedM3: Number(flags.unauthorised ?? 0),
    meteringErrorM3: Number(flags.meterError ?? 0),
  });
  console.log('\nWATER BALANCE');
  console.log(`  system input            ${wb.systemInputM3.toFixed(0)} m3/day`);
  console.log(`  non-revenue water       ${wb.nonRevenueWaterM3.toFixed(0)} m3/day  (${(wb.nrwShare * 100).toFixed(1)} %)`);
  console.log(`  real losses             ${wb.realLossesM3.toFixed(0)} m3/day`);
  console.log(`  ${wb.why}`);

  if (properties > 0) {
    const ili = infrastructureLeakageIndex({
      realLossesM3PerDay: Math.max(wb.realLossesM3, 0),
      mainsLengthKm: mainsLengthKm(net),
      connections: properties,
      averagePressureM: Number(flags.pressure ?? 40),
    });
    console.log(`\n  ILI ${ili.ili.toFixed(2)} -- ${ili.band}`);
    console.log(`  ${ili.caveat}`);
  }
} else if (cmd === 'locate') {
  /* ----------------------------------------------------------- locate */
  const { net, ledger } = loadNetwork();
  reportLedger(ledger);
  const base = solveSteadyState(net);
  if (!base.converged) {
    console.error(`the model does not solve: ${base.why}`);
    process.exit(1);
  }

  const sensors = flags.sensors && flags.sensors !== true
    ? String(flags.sensors).split(',')
    : defaultSensors(net, Number(flags.count ?? 5));
  const sens = sensitivityMatrix(net, base, sensors);
  if (!sens.ok) {
    console.error(sens.why);
    process.exit(1);
  }

  let residual;
  if (flags.measured) {
    const measured = String(flags.measured).split(',').map(Number);
    residual = sensors.map((id, i) => measured[i] - base.pressure[net.node(id).index]);
  } else if (flags.leak) {
    const leaks = parseLeaks(flags.leak, net, base);
    let head = base.head;
    let r = base;
    for (let i = 0; i < 25; i += 1) {
      const { extra } = (await import('./src/leak/models.js')).applyLeaks(net, leaks, head, 0);
      r = solveSteadyState(net, { demands: base.demands, extraOutflow: extra, flows: base.flow, headGuess: head, symbolic: base.symbolic });
      head = r.head;
    }
    residual = sensors.map((id) => r.head[net.node(id).index] - base.head[net.node(id).index]);
    console.log(`\nSimulated a leak at ${flags.leak} to produce the readings.`);
  } else {
    console.error('give --measured p1,p2,... in metres, or --leak NODE:LPS to simulate one');
    process.exit(2);
  }

  const noise = Number(flags.noise ?? 0.02);
  const rank = rankCandidates(sens, residual);
  const ps = plausibleSet(sens, residual, { noiseM: noise });
  const baseDemands = sens.candidates.map((id) => net.node(id).demand);
  const st = demandStressTest({
    sensAll: sens, sensCandidates: sens, residual, baseDemands,
    relativeSigma: Number(flags.demandSigma ?? 0.15), draws: Number(flags.draws ?? 400), sensorNoiseM: noise,
  });
  const nt = noiseStressTest({ sensCandidates: sens, residual, noiseM: noise, draws: 300 });

  console.log(`\nSensors: ${sensors.join(', ')}`);
  console.log(`Residuals (m): ${residual.map((r) => r.toFixed(3)).join('  ')}`);
  console.log(`\nRANKING`);
  for (const [i, r] of rank.ranking.slice(0, 8).entries()) {
    console.log(`  ${pad(i + 1, 3)}${pad(r.candidate, 10)}${pad(lps(r.leakM3s) + ' l/s', 12)}explains ${(r.explained * 100).toFixed(1)} %`);
  }
  console.log(`\n  margin over the runner-up: ${(rank.margin * 100).toFixed(1)} % of the residual`);

  console.log(`\nVERDICT: ${st.verdict.toUpperCase()}`);
  console.log(`  ${st.why}`);
  console.log(`\n  ${ps.why}`);
  console.log(`  ${nt.why}`);
  console.log(`\n  ${st.stabilityIsNotCorrectness}`);

  const plan = searchPlan(rank, { coverage: 0.8, maxStops: 8 });
  console.log('\nSEARCH ORDER');
  for (const s of plan.stops) {
    console.log(`  ${s.order}. ${pad(s.candidate, 10)} ${s.leakLps.toFixed(2)} l/s, explains ${(s.explains * 100).toFixed(0)} %`);
  }
  console.log(`  ${plan.why}`);

  process.exit(st.survives ? 0 : 1);
} else if (cmd === 'place') {
  /* ------------------------------------------------------------ place */
  const { net, ledger } = loadNetwork();
  reportLedger(ledger);
  const count = Number(flags.count ?? 10);

  if (flags.existing) {
    const existing = String(flags.existing).split(',');
    const r = improveExisting(net, existing, { add: Number(flags.add ?? 2) });
    console.log(`\n${r.why}`);
    process.exit(0);
  }

  const p = placeSensors(net, { count, sampleCap: Number(flags.sampleCap ?? 150) });
  if (!p.ok) {
    console.error(p.why);
    process.exit(1);
  }
  console.log('\nGREEDY PLACEMENT');
  for (const s of p.steps) {
    console.log(
      `  ${pad(s.k, 3)}+${pad(s.added, 10)}gain ${pad((s.relativeGain * 100).toFixed(0) + ' %', 10)}` +
        `hardest pair now ${s.worstPair?.join(' / ')}`,
    );
  }
  console.log(`\n  KNEE AT ${p.knee}: ${p.recommended.join(', ')}`);
  console.log(`  ${p.why}`);
  console.log(`  ${p.caveat}`);
} else if (cmd === 'calibrate') {
  /* -------------------------------------------------------- calibrate */
  const { net, ledger } = loadNetwork();
  reportLedger(ledger);
  if (!flags.observe) {
    console.error('give --observe NODE=pressure,NODE=pressure');
    process.exit(2);
  }
  const observations = String(flags.observe).split(',').map((s) => {
    const [nodeId, p] = s.split('=');
    return { nodeId, pressure: Number(p) };
  });
  const groups = groupByDiameter(net);
  const cal = calibrateRoughness(net, { observations, groups });
  if (!cal.ok) {
    console.error(cal.why);
    process.exit(1);
  }
  console.log('\nCALIBRATED ROUGHNESS');
  for (const g of cal.groups) console.log(`  ${pad(g.id, 10)}${pad(g.pipes + ' pipes', 12)}C = ${g.roughness.toFixed(1)}`);
  console.log(`\n  ${cal.why}`);
  console.log(`  ${cal.caveat}`);
} else if (cmd === 'bench') {
  /* ------------------------------------------------------------ bench */
  const { net } = loadNetwork();
  const sensors = flags.sensors && flags.sensors !== true
    ? String(flags.sensors).split(',')
    : defaultSensors(net, Number(flags.count ?? 5));

  if (flags.sweep) {
    const sets = [3, 5, 8, 12, 20].map((k) => defaultSensors(net, k));
    const s = sweep(net, { sensorSets: sets, leakSizesLps: [2, 5, 10, 20], sample: Number(flags.sample ?? 25) });
    console.log('\nsensors  leak l/s   top1   <=1 pipe   top5   median miss');
    for (const r of s.table) {
      console.log(
        `  ${pad(r.sensorCount, 7)}${pad(r.leakLps, 11)}${pad((r.top1 * 100).toFixed(0) + ' %', 7)}` +
          `${pad((r.within1Hop * 100).toFixed(0) + ' %', 11)}${pad((r.top5 * 100).toFixed(0) + ' %', 7)}${r.medianMetres?.toFixed(0)} m`,
      );
    }
    console.log(`\n  ${s.why}`);
    process.exit(0);
  }

  const b = benchmark(net, {
    sensors,
    leakLps: Number(flags.leak ?? 5),
    sample: flags.sample ? Number(flags.sample) : null,
    sensorNoiseM: Number(flags.noise ?? 0.01),
  });
  if (!b.ok) {
    console.error(b.why);
    process.exit(1);
  }
  console.log(`\n${b.why}`);
  console.log(`\n  exact node first     ${(b.top1 * 100).toFixed(0)} %`);
  console.log(`  within one pipe      ${(b.within1Hop * 100).toFixed(0)} %`);
  console.log(`  within two pipes     ${(b.within2Hops * 100).toFixed(0)} %`);
  console.log(`  truth in the top 5   ${(b.top5 * 100).toFixed(0)} %`);
  console.log(`  median miss          ${b.medianHops} pipes, ${b.medianMetres?.toFixed(0)} m`);
  console.log(`  median leak size error ${(b.medianLeakSizeError * 100).toFixed(0)} %`);
} else if (cmd === 'inp') {
  /* -------------------------------------------------------------- inp */
  const { net, ledger, file } = loadNetwork();
  reportLedger(ledger);
  console.log(`\n${JSON.stringify(net.summary(), null, 2)}`);
  const v = net.validate();
  if (!v.ok) {
    console.log('\nSTRUCTURAL PROBLEMS:');
    for (const p of v.problems) console.log(`  [${p.kind}] ${p.why}`);
  } else {
    console.log('\nNo structural problems.');
  }
  if (flags.out) {
    writeFileSync(flags.out, writeInp(net, { title: file ?? 'nightflow' }));
    console.log(`\nWritten to ${flags.out} in SI units.`);
  }
  process.exit(v.ok ? 0 : 1);
} else if (cmd === 'detect') {
  /* ----------------------------------------------------------- detect */
  const file = positional[1];
  if (!file) {
    console.error('give a CSV of seconds,flow');
    process.exit(2);
  }
  const rows = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => {
      const [s, v] = l.split(/[,;\t]/).map(Number);
      return { seconds: s, value: v };
    })
    .filter((r) => Number.isFinite(r.seconds) && Number.isFinite(r.value));

  const d = detectStep(rows, {
    periodSeconds: Number(flags.period ?? 86400),
    historyPeriods: Number(flags.history ?? 7),
    k: Number(flags.k ?? 0.5),
    h: Number(flags.h ?? 5),
  });
  if (!d.ok) {
    console.error(d.why);
    process.exit(1);
  }
  console.log(`\n${d.why}`);
  if (d.stepLps != null) console.log(`\n  step size ${d.stepLps.toFixed(2)} l/s`);
  console.log(`\n  ${d.caveat}`);
  const nights = rows.filter((r) => ((r.seconds / 3600) % 24) >= 2 && ((r.seconds / 3600) % 24) < 4);
  const t = nightFlowTrend(nights);
  if (t.ok) console.log(`\n  ${t.why}`);
  process.exit(d.alarm ? 1 : 0);
} else if (cmd === 'explain') {
  /* ---------------------------------------------------------- explain */
  console.log('\nWHAT EACH METHOD CAN AND CANNOT DO\n');
  for (const [id, m] of Object.entries(METHOD_LIMITS)) {
    console.log(`  ${id}`);
    console.log(`    does:   ${m.does}`);
    console.log(`    cannot: ${m.cannot}`);
    console.log(`    fails:  ${m.failsWhen}\n`);
  }
} else {
  console.log(`nightflow -- find the water a city is losing

  nightflow solve      <model.inp|--town|--twoloop>   steady state, pressures, conservation checks
  nightflow simulate   <model> [--hours 24] [--leak NODE:LPS]
  nightflow nightflow  <model> [--properties N] [--leak NODE:LPS]
  nightflow locate     <model> [--sensors A,B,C] [--measured p1,p2,p3 | --leak NODE:LPS]
  nightflow place      <model> [--count 10] [--existing A,B --add 2]
  nightflow calibrate  <model> --observe NODE=42.1,NODE=38.9
  nightflow bench      <model> [--leak 5] [--count 5] [--sweep]
  nightflow detect     flows.csv [--period 86400] [--k 0.5] [--h 5]
  nightflow inp        <model> [--check] [--out written.inp]
  nightflow explain

Exit 1 from locate means the answer did NOT survive the uncertainty test.
Exit 1 from detect means a step was found. Nothing here uses the network.`);
}
