// The analysis layer: leaks, night flow, sensitivity, localisation, and the
// stress test that is supposed to stop the localisation being believed.
//
// The hydraulics could be checked against conservation laws. These cannot, so
// they are checked against a KNOWN PLANTED TRUTH instead: a leak is put at a
// node, the network is simulated, and the method is asked to find what was
// put there. That is the only honest way to test an inverse method, and it is
// also how the uncomfortable numbers in the readme were obtained.

import test from 'node:test';
import assert from 'node:assert/strict';

import { town, defaultSensors, mainsLengthKm, connectionCount } from '../src/networks/town.js';
import { twoLoop, pressureCheck, TWO_LOOP_OPTIMUM_MM } from '../src/networks/twoloop.js';
import { solveSteadyState } from '../src/hydraulics/gga.js';
import { simulate, diurnalPattern } from '../src/hydraulics/eps.js';
import { Leak, applyLeaks, favadFlow, orificeFlow, powerLeak, effectiveExponent, fitFromPressureStep, N1 } from '../src/leak/models.js';
import { sensitivityMatrix, verifySensitivity, distinguishability } from '../src/analysis/sensitivity.js';
import { rankCandidates, plausibleSet, searchPlan, rankPairs } from '../src/analysis/localise.js';
import { demandStressTest, detectionThreshold, noiseStressTest } from '../src/analysis/uncertainty.js';
import { benchmark, withLeakAt, hopDistance } from '../src/analysis/evaluate.js';
import { minimumNightFlow, nightDayFactor, nightFlowAnalysis, waterBalance, infrastructureLeakageIndex } from '../src/analysis/nightflow.js';
import { detectStep, nightFlowTrend, seasonalBaseline } from '../src/analysis/detect.js';
import { calibrateRoughness, groupByDiameter } from '../src/analysis/calibrate.js';
import { placeSensors } from '../src/analysis/place.js';

const near = (a, e, tol, what) =>
  assert.ok(Math.abs(a - e) <= tol, `${what}: got ${a}, expected ${e} +/- ${tol}`);

/* -- the published benchmark -------------------------------------------- */

test('the published Two-Loop optimum satisfies the constraint it was chosen for', () => {
  // An external check: the least-cost diameters are published, and every node
  // must keep 30 m of head. If the solver were out by a few per cent the
  // binding nodes would fail.
  const net = twoLoop(TWO_LOOP_OPTIMUM_MM);
  const r = solveSteadyState(net);
  assert.ok(r.converged, r.why);
  const check = pressureCheck(net, r);
  assert.ok(check.ok, JSON.stringify(check.rows.filter((x) => !x.ok)));

  // And it is a COST optimum, so the constraint must be tight somewhere.
  assert.ok(check.tightest.slack < 1, `the tightest node has ${check.tightest.slack} m of slack, which is too loose for an optimum`);
  near(r.balance.supply[0].outflow * 3600, 1120, 0.01, 'reservoir outflow, m3/h');
});

test('shrinking one pipe of the published optimum breaks the constraint', () => {
  // The optimum is on the boundary, so it must be possible to fall off it.
  const worse = TWO_LOOP_OPTIMUM_MM.slice();
  worse[0] = 254;
  const r = solveSteadyState(twoLoop(worse));
  const check = pressureCheck(twoLoop(worse), r);
  assert.equal(check.ok, false, 'narrowing the main pipe must violate the 30 m requirement');
});

/* -- leak physics -------------------------------------------------------- */

test('a rigid orifice follows the square root of head and FAVAD does not', () => {
  const rigid4 = orificeFlow({ area: 1e-4, head: 40 });
  const rigid1 = orificeFlow({ area: 1e-4, head: 10 });
  near(rigid4 / rigid1, 2, 1e-9, 'rigid orifice quadruples head, doubles flow');

  const favad4 = favadFlow({ area0: 1e-4, headAreaSlope: 5e-6, head: 40 });
  const favad1 = favadFlow({ area0: 1e-4, headAreaSlope: 5e-6, head: 10 });
  assert.ok(favad4 / favad1 > 2.5, `FAVAD ratio was ${favad4 / favad1}, which is not more pressure sensitive`);
});

test('the effective exponent moves between 0.5 and 1.5 with pressure', () => {
  const low = effectiveExponent({ area0: 1e-4, headAreaSlope: 5e-6, head: 1 });
  const high = effectiveExponent({ area0: 1e-4, headAreaSlope: 5e-6, head: 400 });
  assert.ok(low > 0.5 && low < 0.8, `at low head N1 was ${low}`);
  assert.ok(high > 1.2 && high <= 1.5, `at high head N1 was ${high}`);
  assert.ok(high > low, 'the exponent must rise with pressure');
});

test('a pressure step test recovers the exponent it was generated with', () => {
  const C = 3e-4;
  const n = 1.15;
  const fit = fitFromPressureStep({
    headBefore: 55,
    flowBefore: powerLeak({ coefficient: C, exponent: n, head: 55 }),
    headAfter: 38,
    flowAfter: powerLeak({ coefficient: C, exponent: n, head: 38 }),
  });
  assert.ok(fit.ok);
  near(fit.exponent, n, 1e-9, 'recovered exponent');
  near(fit.coefficient, C, 1e-12, 'recovered coefficient');
  assert.equal(fit.plausible, true);
});

test('an implausible step is called implausible rather than reported', () => {
  const fit = fitFromPressureStep({ headBefore: 50, flowBefore: 0.01, headAfter: 49, flowAfter: 0.002 });
  assert.ok(fit.ok);
  assert.equal(fit.plausible, false);
  assert.match(fit.why, /outside the range|demand/i);
});

test('a leak in a network draws more water at night, when the pressure is highest', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  net.patterns.set('town', diurnalPattern());
  const leaks = [new Leak({ id: 'L', nodeId: 'J3-2', coefficient: 5e-5, exponent: 1.15 })];
  const run = simulate(net, { durationSeconds: 23 * 3600, stepSeconds: 3600, leaks });
  assert.ok(run.complete, JSON.stringify(run.warnings.slice(0, 2)));

  const byHour = run.steps.map((s) => ({ h: s.seconds / 3600, leak: s.leakTotal, supply: s.supply }));
  const night = byHour.find((x) => x.h === 3);
  const peak = byHour.reduce((a, b) => (a.supply > b.supply ? a : b));
  assert.ok(night.leak > peak.leak, `night leak ${night.leak} should exceed peak-hour leak ${peak.leak}`);
  assert.ok(night.leak / night.supply > peak.leak / peak.supply, 'and it should be a larger share of a smaller flow');
});

/* -- night flow ---------------------------------------------------------- */

test('the minimum night flow is a sustained average, not the lowest sample', () => {
  const series = [];
  for (let h = 0; h < 24; h += 1) {
    series.push({ seconds: h * 3600, value: h === 3 ? 0.02 : 0.05 });
  }
  series.push({ seconds: 3 * 3600 + 1800, value: 0.0001 }); // one bad reading
  const mnf = minimumNightFlow(series, { fromHour: 2, toHour: 4, windowSeconds: 3600 });
  assert.ok(mnf.ok);
  assert.ok(mnf.mnf > mnf.mnfInstantaneous, 'the windowed value must not follow a single spike down');
});

test('the night-day factor is well below 24 and depends on the exponent', () => {
  const pressure = Array.from({ length: 24 }, (_, h) => ({
    seconds: h * 3600,
    value: 50 - 12 * Math.sin(((h - 3) / 24) * 2 * Math.PI) ** 2,
  }));
  const a = nightDayFactor(pressure, { n1: 0.5 });
  const b = nightDayFactor(pressure, { n1: 1.5 });
  assert.ok(a.ok && b.ok);
  assert.ok(a.ndf < 24 && b.ndf < 24, `factors were ${a.ndf} and ${b.ndf}`);
  assert.ok(b.ndf < a.ndf, 'a more pressure-sensitive leak converts to a smaller day');
});

test('night-flow analysis refuses to report leakage when the assumption swallows it', () => {
  const inlet = Array.from({ length: 24 }, (_, h) => ({ seconds: h * 3600, value: h < 5 ? 0.004 : 0.02 }));
  const r = nightFlowAnalysis({ inletSeries: inlet, properties: 20000 });
  assert.ok(r.ok);
  assert.equal(r.negativeNetNight, true);
  assert.match(r.caveat, /assumption is\s+wrong|larger than the measured/i);
});

test('the water balance separates water in the ground from water not paid for', () => {
  const wb = waterBalance({
    systemInputM3: 1000,
    billedMeteredM3: 600,
    unbilledUnmeteredM3: 20,
    unauthorisedM3: 30,
    meteringErrorM3: 50,
  });
  near(wb.nonRevenueWaterM3, 400, 1e-9, 'NRW');
  near(wb.waterLossesM3, 380, 1e-9, 'total losses');
  near(wb.apparentLossesM3, 80, 1e-9, 'apparent');
  near(wb.realLossesM3, 300, 1e-9, 'real');
  assert.equal(wb.consistent, true);
});

test('a balance that does not close says so', () => {
  const wb = waterBalance({ systemInputM3: 100, billedMeteredM3: 95, unauthorisedM3: 50, meteringErrorM3: 50 });
  assert.equal(wb.consistent, false);
  assert.match(wb.why, /does not close/i);
});

test('an ILI below one is reported as an input error, not an achievement', () => {
  const ili = infrastructureLeakageIndex({
    realLossesM3PerDay: 1,
    mainsLengthKm: 50,
    connections: 5000,
    averagePressureM: 50,
  });
  assert.ok(ili.ili < 1);
  assert.match(ili.caveat, /not an achievement/i);
});

/* -- sensitivity and localisation ---------------------------------------- */

test('the sensitivity matrix agrees with an actual re-simulation', () => {
  // The matrix is the analytic derivative. This checks it against the thing it
  // is a derivative OF, which is the only way to know the sign and scale are right.
  const net = town({ blocksX: 6, blocksY: 5 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 4);
  const sens = sensitivityMatrix(net, base, sensors);
  assert.ok(sens.ok);

  const v = verifySensitivity(net, base, sens, { leakM3s: 0.002, sample: 6 });
  assert.ok(v.samples > 0, v.why);
  assert.ok(v.medianRelativeError < 0.05, `median linearisation error ${v.medianRelativeError}`);

  // Every reported field must be the thing it says it is. A mutation that
  // zeroed `error` while leaving `relative` alone slipped past the median
  // check, because nothing asserted the two agreed.
  for (const row of v.rows) {
    near(row.error, row.predicted - row.actual, 1e-15, 'reported error against its own definition');
    if (Math.abs(row.actual) > 1e-12) {
      near(row.relative, row.error / row.actual, 1e-12, 'relative against absolute');
    }
    assert.ok(row.actual < 0, 'taking water out must lower every sensor, so the actual change is negative');
  }
});

test('a leak lowers the pressure, so the sensitivity is negative', () => {
  const net = town({ blocksX: 5, blocksY: 4 });
  const base = solveSteadyState(net);
  const sens = sensitivityMatrix(net, base, defaultSensors(net, 3));
  const values = sens.matrix.flat();
  assert.ok(values.every((v) => v <= 1e-12), 'no sensitivity may be positive: taking water out cannot raise the head');
  assert.ok(values.some((v) => v < -1e-6), 'and they cannot all be zero');
});

test('localisation finds a big leak in a small network', () => {
  const net = town({ blocksX: 5, blocksY: 4 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 5);
  const sens = sensitivityMatrix(net, base, sensors);
  const truth = 'J3-2';
  const node = net.node(truth);
  const p = base.head[node.index] - node.elevation;
  const planted = withLeakAt(net, base, truth, { coefficient: 0.02 / p ** 1.15, exponent: 1.15 });
  assert.ok(planted.ok);

  const residual = sensors.map((id) => planted.result.head[net.node(id).index] - base.head[net.node(id).index]);
  const rank = rankCandidates(sens, residual);
  const position = rank.ranking.findIndex((r) => r.candidate === truth) + 1;
  assert.ok(position <= 3, `the true node ranked ${position}`);
  assert.ok(hopDistance(net, rank.best.candidate, truth) <= 1, 'and the winner is next door at worst');
});

test('the plausible set contains the truth even when the top pick does not', () => {
  // The property that makes the output usable: the first row is often wrong,
  // and the SET is what should be walked.
  const net = town({ blocksX: 8, blocksY: 6 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 4);
  const sens = sensitivityMatrix(net, base, sensors);

  let contained = 0;
  let firstRight = 0;
  const trials = ['J2-2', 'J5-3', 'J6-1', 'J3-4', 'J7-2'];
  for (const truth of trials) {
    const node = net.node(truth);
    const p = base.head[node.index] - node.elevation;
    const planted = withLeakAt(net, base, truth, { coefficient: 0.01 / p ** 1.15, exponent: 1.15 });
    if (!planted.ok) continue;
    const residual = sensors.map((id) => planted.result.head[net.node(id).index] - base.head[net.node(id).index]);
    const ps = plausibleSet(sens, residual, { noiseM: 0.02 });
    if (ps.members.some((m) => m.candidate === truth)) contained += 1;
    if (rankCandidates(sens, residual).best.candidate === truth) firstRight += 1;
  }
  assert.ok(contained >= firstRight, 'the set must contain the truth at least as often as the first row does');
  assert.ok(contained >= trials.length - 1, `the set contained the truth in only ${contained} of ${trials.length}`);
});

test('two leaks are fitted better by a pair than by any single candidate', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 5);
  const sens = sensitivityMatrix(net, base, sensors);

  const a = net.node('J1-1');
  const b = net.node('J4-3');
  const leaks = [
    new Leak({ id: 'a', nodeId: 'J1-1', coefficient: 0.008 / (base.head[a.index] - a.elevation) ** 1.15, exponent: 1.15 }),
    new Leak({ id: 'b', nodeId: 'J4-3', coefficient: 0.008 / (base.head[b.index] - b.elevation) ** 1.15, exponent: 1.15 }),
  ];
  let head = base.head;
  let r = base;
  for (let i = 0; i < 25; i += 1) {
    const extra = applyLeaks(net, leaks, head, 0).extra;
    r = solveSteadyState(net, { demands: base.demands, extraOutflow: extra, flows: base.flow, headGuess: head, symbolic: base.symbolic });
    head = r.head;
  }
  const residual = sensors.map((id) => r.head[net.node(id).index] - base.head[net.node(id).index]);

  const single = rankCandidates(sens, residual);
  const pairs = rankPairs(sens, residual, { topN: 25 });
  assert.ok(pairs.best, 'no pair was fitted');
  assert.ok(pairs.best.misfit < single.best.misfit, 'two leaks must be explained better by two candidates');
  assert.ok(pairs.limitation.length > 40, 'the pair search must state what it did not search');
});

/* -- the stress test, which is the point --------------------------------- */

test('stability alone does not earn a "localised" verdict', () => {
  // The failure this program was measured making: the ranking was one node off
  // and the perturbation test was perfectly stable around the wrong answer.
  const net = town({ blocksX: 8, blocksY: 6 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 4);
  const sens = sensitivityMatrix(net, base, sensors);
  const baseDemands = sens.candidates.map((id) => net.node(id).demand);

  const truth = 'J5-3';
  const node = net.node(truth);
  const p = base.head[node.index] - node.elevation;
  const planted = withLeakAt(net, base, truth, { coefficient: 0.02 / p ** 1.15, exponent: 1.15 });
  const residual = sensors.map((id) => planted.result.head[net.node(id).index] - base.head[net.node(id).index]);

  const st = demandStressTest({ sensAll: sens, sensCandidates: sens, residual, baseDemands, draws: 200 });
  assert.ok(['localised', 'tied', 'narrowed', 'not-localised'].includes(st.verdict));
  assert.ok(st.stabilityIsNotCorrectness.includes('does not say the'), 'the caveat must travel with the number');
  if (st.verdict === 'localised') {
    assert.ok(st.margin >= 0.05, `a "localised" verdict needs a margin, got ${st.margin}`);
    assert.ok(st.plausibleSet.size <= 3, `a "localised" verdict needs a small plausible set, got ${st.plausibleSet.size}`);
  }
});

test('a ranking of pure noise is called not-localised', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 4);
  const sens = sensitivityMatrix(net, base, sensors);
  const baseDemands = sens.candidates.map((id) => net.node(id).demand);
  const residual = [0.001, -0.0012, 0.0009, -0.0011].slice(0, sensors.length);

  const st = demandStressTest({ sensAll: sens, sensCandidates: sens, residual, baseDemands, draws: 200, relativeSigma: 0.25 });
  assert.equal(st.survives, false, `verdict was ${st.verdict}`);
});

test('the detection threshold says which leaks are invisible', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const base = solveSteadyState(net);
  const sens = sensitivityMatrix(net, base, defaultSensors(net, 4));
  const dt = detectionThreshold(sens, { noiseM: 0.02, snr: 3 });
  assert.ok(dt.bestPlace.minimumDetectableLps < dt.worstPlace.minimumDetectableLps);
  assert.ok(dt.medianLps > 0 && Number.isFinite(dt.medianLps));
});

test('instrument noise and demand uncertainty are reported separately', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 4);
  const sens = sensitivityMatrix(net, base, sensors);
  const residual = sensors.map((_, i) => -0.3 - i * 0.05);
  const n = noiseStressTest({ sensCandidates: sens, residual, noiseM: 0.02, draws: 100 });
  assert.ok(n.stability >= 0 && n.stability <= 1);
  assert.match(n.why, /Instrument noise/);
});

/* -- the benchmark, which is the specification --------------------------- */

test('the benchmark measures accuracy instead of asserting it', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const b = benchmark(net, { sensors: defaultSensors(net, 5), leakLps: 10, sample: 12, sensorNoiseM: 0.01 });
  assert.ok(b.ok, b.why);
  assert.ok(b.trials >= 8);
  for (const key of ['top1', 'within1Hop', 'top5', 'medianHops', 'medianMetres']) {
    assert.ok(b[key] != null, `the benchmark did not report ${key}`);
  }
  assert.ok(b.top1 >= 0 && b.top1 <= 1);
  assert.ok(b.within1Hop >= b.top1, 'being within one pipe must be at least as common as being exact');
  assert.ok(b.top5 >= b.top1);
});

test('a bigger leak is easier to find than a smaller one', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const sensors = defaultSensors(net, 5);
  const small = benchmark(net, { sensors, leakLps: 2, sample: 12, sensorNoiseM: 0.01 });
  const big = benchmark(net, { sensors, leakLps: 20, sample: 12, sensorNoiseM: 0.01 });
  assert.ok(big.top5 >= small.top5, `top5 went from ${small.top5} to ${big.top5}`);
  assert.ok(big.medianRankOfTruth <= small.medianRankOfTruth);
});

/* -- detection, calibration, placement ----------------------------------- */

test('a step in the inlet flow is detected, and its onset predates its alarm', () => {
  const series = [];
  for (let d = 0; d < 8; d += 1) {
    for (let h = 0; h < 24; h += 1) {
      const daily = 0.05 + 0.02 * Math.sin((h / 24) * 2 * Math.PI);
      const step = d >= 4 ? 0.01 : 0;
      series.push({ seconds: d * 86400 + h * 3600, value: daily + step });
    }
  }
  const d = detectStep(series, { periodSeconds: 86400, historyPeriods: 3, k: 0.5, h: 5 });
  assert.ok(d.ok, d.why);
  assert.ok(d.alarm, 'a 20 % step must be detected');
  assert.ok(d.alarm.seconds >= 4 * 86400, 'and not before it happened');
  assert.ok(d.onsetSeconds != null && d.onsetSeconds <= d.alarm.seconds);
  near(d.stepLps, 10, 3, 'estimated step size, l/s');
  assert.match(d.caveat, /grows slowly/);
});

test('a slow creep is NOT detected by the step detector, and the tool says so', () => {
  const series = [];
  for (let d = 0; d < 20; d += 1) {
    for (let h = 0; h < 24; h += 1) {
      series.push({ seconds: d * 86400 + h * 3600, value: 0.05 + 0.0002 * d });
    }
  }
  const d = detectStep(series, { periodSeconds: 86400, historyPeriods: 5, k: 0.5, h: 6 });
  assert.ok(d.ok);
  // The trend picks up what the step detector cannot.
  const nights = Array.from({ length: 20 }, (_, i) => ({ seconds: i * 86400, value: 0.05 + 0.0002 * i }));
  const t = nightFlowTrend(nights);
  assert.ok(t.ok);
  assert.ok(t.significant, 'the trend must find what the step detector misses');
  assert.ok(t.slopeLpsPerMonth > 0);
});

test('the seasonal baseline compares like with like', () => {
  const series = [];
  for (let d = 0; d < 5; d += 1) for (let h = 0; h < 24; h += 1) {
    series.push({ seconds: d * 86400 + h * 3600, value: h === 3 ? 0.01 : 0.05 });
  }
  const b = seasonalBaseline(series, { periodSeconds: 86400, historyPeriods: 4 });
  const lateNight = b.filter((x) => (x.seconds % 86400) / 3600 === 3 && x.baseline != null);
  assert.ok(lateNight.length > 0);
  for (const x of lateNight) near(x.deviation, 0, 1e-12, 'a repeating pattern must produce no deviation');
});

test('calibration recovers roughness it was given, and reports identifiability', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const groups = groupByDiameter(net);
  const truth = groups.map((_, i) => [95, 118, 141][i % 3]);
  groups.forEach((g, i) => g.links.forEach((idx) => { net.links[idx].roughness = truth[i]; }));

  const trueRun = solveSteadyState(net);
  const obs = defaultSensors(net, 6).map((id) => ({ nodeId: id, pressure: trueRun.pressure[net.node(id).index] }));
  groups.forEach((g) => g.links.forEach((idx) => { net.links[idx].roughness = 120; }));

  const cal = calibrateRoughness(net, { observations: obs, groups });
  assert.ok(cal.ok, cal.why);
  cal.groups.forEach((g, i) => near(g.roughness, truth[i], 0.5, `group ${g.id}`));
  assert.ok(cal.rms < 1e-4, `residual RMS ${cal.rms}`);
  assert.ok(cal.identifiability.identifiableDirections >= 1);
  assert.match(cal.caveat, /not a correct model/i);
});

test('calibration with more groups than observations reports what it cannot see', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const many = net.links
    .filter((l) => l.type === 'pipe')
    .slice(0, 6)
    .map((l) => ({ id: l.id, links: [l.index] }));
  const run = solveSteadyState(net);
  const obs = defaultSensors(net, 2).map((id) => ({ nodeId: id, pressure: run.pressure[net.node(id).index] }));

  const cal = calibrateRoughness(net, { observations: obs, groups: many, iterations: 5 });
  if (cal.ok) {
    assert.ok(
      cal.identifiability.identifiableDirections < many.length,
      'six groups cannot be identified from two observations, and the tool must not claim they were',
    );
  } else {
    assert.match(cal.why, /singular|not separable/i);
  }
});

test('greedy sensor placement reports its own knee and does not claim optimality', () => {
  const net = town({ blocksX: 6, blocksY: 5 });
  const p = placeSensors(net, { count: 6, sampleCap: 60 });
  assert.ok(p.ok, p.why);
  assert.equal(p.sensors.length, 6);
  assert.ok(p.knee >= 1 && p.knee <= 6);
  assert.equal(new Set(p.sensors).size, 6, 'a sensor must not be chosen twice');
  assert.match(p.why, /not optimal|no claim of/i);
  assert.match(p.caveat, /only as good as the model/i);
});

test('adding sensors never makes the worst case worse', () => {
  const net = town({ blocksX: 5, blocksY: 4 });
  const p = placeSensors(net, { count: 5, sampleCap: 50 });
  for (let i = 1; i < p.steps.length; i += 1) {
    assert.ok(
      p.steps[i].score >= p.steps[i - 1].score - 1e-12,
      `step ${i + 1} scored ${p.steps[i].score} against ${p.steps[i - 1].score}`,
    );
  }
});

test('candidates that share both ends cannot be told apart, and it is reported', () => {
  const net = town({ blocksX: 5, blocksY: 4 });
  const base = solveSteadyState(net);
  const sens = sensitivityMatrix(net, base, defaultSensors(net, 3));
  const d = distinguishability(sens);
  assert.ok(d.indistinguishablePairs.length > 0, 'a three-sensor layout must have blind pairs');
  assert.ok(d.weakest[0].magnitude <= d.strongest[0].magnitude);
  assert.match(d.why, /No amount of averaging/);
});

test('a search plan is an itinerary, not an answer', () => {
  const net = town({ blocksX: 5, blocksY: 4 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 4);
  const sens = sensitivityMatrix(net, base, sensors);
  const residual = sensors.map((_, i) => -0.2 - 0.03 * i);
  const plan = searchPlan(rankCandidates(sens, residual), { coverage: 0.8, maxStops: 8 });
  assert.ok(plan.stops.length > 0);
  assert.ok(plan.stops.length <= 8);
  for (let i = 1; i < plan.stops.length; i += 1) {
    assert.ok(plan.stops[i].cumulativeShare >= plan.stops[i - 1].cumulativeShare);
  }
});

/* -- the town itself ----------------------------------------------------- */

test('the synthetic town is reproducible and says that it is synthetic', () => {
  const a = town({ seed: 99 });
  const b = town({ seed: 99 });
  assert.deepEqual(a.nodes.map((n) => n.elevation), b.nodes.map((n) => n.elevation));
  const c = town({ seed: 100 });
  assert.notDeepEqual(a.nodes.map((n) => n.elevation), c.nodes.map((n) => n.elevation));
  assert.match(a.synthetic.note, /generated from a seed/);
  assert.ok(mainsLengthKm(a) > 1 && connectionCount(a) > 100);
});
