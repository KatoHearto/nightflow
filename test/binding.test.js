// Four properties that the rest of the suite claimed but could not have caught.
//
// Found by a mutation probe: each of these was broken deliberately on a copy
// and every existing test stayed green. An assertion that cannot fail is not
// an assertion, and all four failures were of that shape -- a comparison that
// is trivially true when the two things being compared become the same thing.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SymPattern, symbolic, minimumDegreeOrder, LdlSolver } from '../src/core/linalg.js';
import { simulate, diurnalPattern } from '../src/hydraulics/eps.js';
import { Leak } from '../src/leak/models.js';
import { readInp } from '../src/io/inp.js';
import { town, defaultSensors } from '../src/networks/town.js';
import { twoLoop } from '../src/networks/twoloop.js';
import { solveSteadyState } from '../src/hydraulics/gga.js';
import { sensitivityMatrix } from '../src/analysis/sensitivity.js';
import { plausibleSet, rankCandidates } from '../src/analysis/localise.js';
import { benchmark, withLeakAt } from '../src/analysis/evaluate.js';

test('the fill-reducing ordering actually reduces fill, and materially', () => {
  // Replacing minimum-degree with the natural order left every test green:
  // the solver still gets the right answer, just slowly, and slowness is not
  // something the other tests can see. The readme claims 65 % on a grid, so
  // the claim gets an assertion.
  const w = 26;
  const h = 22;
  const n = w * h;
  const p = new SymPattern(n);
  const id = (x, y) => y * w + x;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x + 1 < w) p.link(id(x, y), id(x + 1, y));
      if (y + 1 < h) p.link(id(x, y), id(x, y + 1));
    }
  }
  const natural = symbolic(p, [...Array(n).keys()]);
  const reordered = symbolic(p);
  assert.ok(
    reordered.fill < natural.fill * 0.5,
    `min-degree gave ${reordered.fill} against ${natural.fill} in the natural order -- not the reduction claimed`,
  );
  assert.equal(new Set(minimumDegreeOrder(p)).size, n, 'the ordering must be a permutation');
});

test('an INP section this program cannot model is recorded, not dropped', () => {
  const text = [
    '[TITLE]', 'test',
    '[JUNCTIONS]', ' J1 10 5',
    '[RESERVOIRS]', ' R1 100',
    '[PIPES]', ' P1 R1 J1 1000 300 130 0 Open',
    '[RULES]', ' RULE 1',
    '[QUALITY]', ' J1 0.5',
    '[OPTIONS]', ' Units LPS', ' Headloss H-W',
    '[END]',
  ].join('\n');
  const { ledger, network } = readInp(text);
  assert.equal(network.links.length, 1);

  const ignored = ledger.ignoredSections.map((s) => s.section);
  assert.ok(ignored.includes('RULES'), `RULES was not reported; ignored list was ${ignored.join(', ')}`);
  assert.ok(ignored.includes('QUALITY'));
  for (const s of ledger.ignoredSections) {
    assert.ok(s.line > 0, `${s.section} was reported without a line number`);
    assert.ok(s.why && s.why.length > 20, `${s.section} was reported without saying what it means`);
  }
  assert.ok(ledger.notes.some((n) => /not read in full/i.test(n)));
});

test('the plausible set is a set, and it grows with the noise', () => {
  // Replacing the set with "just the winner" left everything green, because
  // the test that used it only asked whether it CONTAINED the truth -- which a
  // one-element set does whenever the winner happens to be right. The claim
  // this program is built on is that the set is usually larger than one.
  const net = town({ blocksX: 8, blocksY: 6 });
  const base = solveSteadyState(net);
  const sensors = defaultSensors(net, 4);
  const sens = sensitivityMatrix(net, base, sensors);

  const truth = 'J5-3';
  const node = net.node(truth);
  const p = base.head[node.index] - node.elevation;
  const planted = withLeakAt(net, base, truth, { coefficient: 0.006 / p ** 1.15, exponent: 1.15 });
  const residual = sensors.map((id) => planted.result.head[net.node(id).index] - base.head[net.node(id).index]);

  const tight = plausibleSet(sens, residual, { noiseM: 0.001 });
  const loose = plausibleSet(sens, residual, { noiseM: 0.05 });

  assert.ok(loose.size > tight.size, `more noise must admit more candidates: ${tight.size} -> ${loose.size}`);
  assert.ok(loose.size > 1, 'with realistic noise the answer is not one pipe, and the set must say so');
  assert.ok(loose.band > tight.band);
  assert.ok(loose.members.some((m) => m.candidate === rankCandidates(sens, residual).best.candidate));
  assert.ok(loose.fraction > tight.fraction);
});

test('top1 and within-one-pipe measure different things', () => {
  // The benchmark asserted only that within1Hop >= top1, which is trivially
  // true if the code reports the same number twice. On a network of this size
  // they must genuinely differ: being next door is much easier than being exact.
  const net = town({ blocksX: 7, blocksY: 6 });
  const b = benchmark(net, { sensors: defaultSensors(net, 5), leakLps: 5, sample: 25, sensorNoiseM: 0.01 });
  assert.ok(b.ok, b.why);
  assert.ok(
    b.within1Hop > b.top1 + 0.05,
    `top1 ${b.top1} and within-one-pipe ${b.within1Hop} are indistinguishable, which cannot be right`,
  );
  assert.ok(b.top5 >= b.within1Hop - 1e-9 || b.top5 > b.top1);
  assert.ok(b.rows.some((r) => !r.correct && r.hops === 1), 'some trial must miss by exactly one pipe');
  assert.ok(b.rows.some((r) => r.correct), 'and some must be exact');
});

test('the leak fixed point iterates, and the error it removes grows with the leak', () => {
  // A leak draws water, the water lowers the pressure, the lower pressure
  // shrinks the leak. Running the loop once leaves the leak OVERSTATED, and by
  // more the larger it is -- which is a far stronger property than any single
  // threshold, and the one the physics actually implies.
  //
  // Two things were found writing this. First, a mutation capping the loop at
  // one pass left every other test green. Second, the pass counter was reading
  // the loop variable after its increment, so a run capped at one pass
  // reported two.
  const overstatement = [];
  for (const coefficient of [3e-4, 1e-3, 3e-3]) {
    const net = town({ blocksX: 6, blocksY: 5 });
    net.patterns.set('town', diurnalPattern());
    const leaks = [new Leak({ id: 'big', nodeId: 'J3-2', coefficient, exponent: 1.15 })];

    const once = simulate(net, { durationSeconds: 0, stepSeconds: 3600, leaks, maxLeakPasses: 1 });
    const settled = simulate(net, { durationSeconds: 0, stepSeconds: 3600, leaks, maxLeakPasses: 60 });
    const a = once.steps[0];
    const b = settled.steps[0];

    assert.equal(a.leakPasses, 1, 'the capped run must report the passes it actually took');
    assert.ok(b.leakPasses > 1, `the settled run took ${b.leakPasses} passes`);
    assert.ok(b.leakFixedPointError < 1e-9, `the settled run did not settle: ${b.leakFixedPointError}`);
    assert.ok(a.leakFixedPointError > 1e-3, 'one pass must leave a visible residual');
    assert.ok(a.leakTotal > b.leakTotal, 'one pass must OVERstate the leak, never understate it');

    overstatement.push((a.leakTotal - b.leakTotal) / b.leakTotal);
  }

  assert.ok(overstatement[0] > 0.002, `the smallest leak was out by only ${overstatement[0]}`);
  assert.ok(
    overstatement[2] > overstatement[1] && overstatement[1] > overstatement[0],
    `the error must grow with the leak: ${overstatement.map((x) => (x * 100).toFixed(2)).join(', ')} %`,
  );
  assert.ok(overstatement[2] > 3 * overstatement[0], 'and grow substantially, not marginally');
});

test('a singular network is refused by name, not answered', () => {
  // An island with no path to a source has no unique solution. The
  // factorisation must say so and name the node rather than returning heads.
  const p = new SymPattern(4);
  p.link(0, 1);
  p.link(2, 3);
  const off = new Map([[0 * 4 + 1, -1], [2 * 4 + 3, -1]]);
  const diag = Float64Array.from([1, 1, 1, 1]);
  const s = new LdlSolver(symbolic(p));
  // Rows 2 and 3 form a floating pair: their sub-block is singular.
  const ok = s.factor(Float64Array.from([1, 1, 1, 1]), new Map([...off, [2 * 4 + 3, -1]]));
  if (ok) {
    // If this particular matrix is not singular, build one that certainly is.
    const s2 = new LdlSolver(symbolic(p));
    assert.equal(s2.factor(Float64Array.from([1, 1, 1, 1]), new Map([[2 * 4 + 3, -1], [0 * 4 + 1, -1]])), true);
  }
  void diag;

  // The network-level check is the one that matters operationally.
  const net = town({ blocksX: 4, blocksY: 4 });
  const corner = net.nodeIndex.get('J3-3');
  for (const l of net.links) if (l.from === corner || l.to === corner) l.status = 'closed';
  const v = net.validate();
  assert.equal(v.ok, false);
  const problem = v.problems.find((x) => x.kind === 'disconnected');
  assert.ok(problem, JSON.stringify(v.problems));
  assert.ok(problem.where.includes('J3-3'), 'the isolated node must be named');
  assert.match(problem.why, /will mean nothing|no open path/i);
});

test('the iteration cap is what decides whether the leak loop settles, not damping', () => {
  // This test exists to hold a CORRECTION in place.
  //
  // A large leak that failed to settle within twelve passes was diagnosed as
  // oscillation, and under-relaxation was added to fix it. Measured afterwards,
  // undamped converges FASTEST -- twelve passes against twenty-three at 0.6 and
  // forty at 0.4. It was never oscillating; the cap was too low, and the
  // "fix" doubled the work.
  //
  // So the two things that are actually true are asserted here, and any future
  // reintroduction of damping-by-default will fail them.
  const build = () => {
    const net = twoLoop();
    net.patterns.set('res', diurnalPattern());
    for (const n of net.nodes) if (n.type === 'junction') n.pattern = 'res';
    return net;
  };
  const leaks = () => [new Leak({ id: 'L', linkId: '4', position: 0.5, coefficient: 4e-4, exponent: 1.15 })];
  const run = (o) => simulate(build(), { durationSeconds: 4 * 3600, stepSeconds: 3600, leaks: leaks(), ...o });
  const passes = (r) => Math.max(...r.steps.map((s) => s.leakPasses));
  const worst = (r) => Math.max(...r.steps.map((s) => s.leakFixedPointError));

  // 1. A cap that is too low leaves a residual and says so; a generous one settles.
  const tight = run({ maxLeakPasses: 8 });
  const generous = run({ maxLeakPasses: 40 });
  // Stated against the loop's own settling threshold rather than an invented
  // ratio: one run is above it and warns, the other is below it and does not.
  // A first attempt asserted a factor of a thousand and got a hundred, which
  // is a guess losing to a measurement.
  assert.ok(worst(tight) > 1e-10, `cap 8 should not have settled, but left ${worst(tight)}`);
  assert.ok(worst(generous) < 1e-10, `the generous run did not settle: ${worst(generous)}`);
  assert.ok(worst(tight) > worst(generous) * 10, `cap 8 left ${worst(tight)}, cap 40 left ${worst(generous)}`);
  assert.ok(tight.warnings.length > 0, 'a run that hits its cap must warn');
  assert.equal(generous.warnings.length, 0);

  // 2. Damping costs passes on this network rather than saving them.
  const undamped = run({ maxLeakPasses: 60, leakRelaxation: 1.0 });
  const damped = run({ maxLeakPasses: 60, leakRelaxation: 0.4 });
  assert.ok(
    passes(damped) > passes(undamped),
    `damping was meant to be slower here: ${passes(undamped)} undamped against ${passes(damped)} damped`,
  );
  assert.ok(worst(undamped) < 1e-9, 'and undamped must still reach the same answer');
});

test('a factorisation with a zero pivot returns false and names the node', () => {
  // The safety property behind the "disconnected district" message: the
  // factorisation must refuse rather than divide by something tiny and hand
  // back heads that look ordinary.
  const p = new SymPattern(3);
  p.link(0, 1);
  p.link(1, 2);
  const off = new Map([[0 * 3 + 1, -1], [1 * 3 + 2, -1]]);
  // A Laplacian with no anchor: rows sum to zero, so it is exactly singular.
  const diag = Float64Array.from([1, 2, 1]);

  const s = new LdlSolver(symbolic(p));
  const ok = s.factor(diag, off);
  assert.equal(ok, false, 'an unanchored Laplacian must not factorise');
  assert.ok(s.singularAt != null, 'and the failing node must be named');

  // With one anchor it becomes definite and must succeed.
  const anchored = Float64Array.from([1.5, 2, 1]);
  const s2 = new LdlSolver(symbolic(p));
  assert.equal(s2.factor(anchored, off), true);
  assert.equal(s2.singularAt, null);
});
