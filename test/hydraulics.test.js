// The hydraulic solver, against physics rather than against itself.
//
// Hydraulics has a rare advantage for testing: the truth is not negotiable.
// Mass has to balance at every node exactly, energy has to sum to zero around
// every loop exactly, and for simple geometries the closed-form answer is in
// every textbook. None of those depend on my code being right, which is the
// only property that makes a test worth writing.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildNetwork } from '../src/hydraulics/network.js';
import { solveSteadyState, findLoops, loopEnergyError } from '../src/hydraulics/gga.js';
import { pipeLoss, pipeResistance, frictionFactor, velocity } from '../src/hydraulics/headloss.js';

/** Hazen-Williams resistance, written out here so the test does not import it. */
const hwR = (L, d, C) => (10.667 * L) / (C ** 1.852 * d ** 4.871);

const near = (a, e, tol, what) =>
  assert.ok(Math.abs(a - e) <= tol, `${what}: got ${a}, expected ${e} +/- ${tol}`);

function onePipe({ demand = 0.05, C = 130, L = 1000, d = 0.3, formula = 'hazen-williams' } = {}) {
  return buildNetwork({
    options: { headlossFormula: formula, accuracy: 1e-12, trials: 200 },
    nodes: [
      { id: 'R', type: 'reservoir', elevation: 100, head: 100 },
      { id: 'J', type: 'junction', elevation: 0, demand },
    ],
    links: [{ id: 'P', type: 'pipe', from: 'R', to: 'J', length: L, diameter: d, roughness: C }],
  });
}

test('one pipe reproduces the closed-form Hazen-Williams headloss', () => {
  const D = 0.05;
  const net = onePipe({ demand: D });
  const r = solveSteadyState(net);

  assert.ok(r.converged, r.why);
  const expected = 100 - hwR(1000, 0.3, 130) * D ** 1.852;
  near(r.head[1], expected, 1e-9, 'junction head');
  near(r.flow[0], D, 1e-12, 'pipe flow must equal the demand');
});

test('the headloss scales as the 1.852 power of flow, not as any other power', () => {
  // Doubling the flow multiplies the loss by 2^1.852 = 3.61. A solver with the
  // wrong exponent still balances mass and still looks sensible.
  const a = solveSteadyState(onePipe({ demand: 0.02 }));
  const b = solveSteadyState(onePipe({ demand: 0.04 }));
  const lossA = 100 - a.head[1];
  const lossB = 100 - b.head[1];
  near(lossB / lossA, 2 ** 1.852, 1e-6, 'headloss ratio');
});

test('two pipes in series add their resistances', () => {
  const D = 0.03;
  const net = buildNetwork({
    options: { accuracy: 1e-12 },
    nodes: [
      { id: 'R', type: 'reservoir', elevation: 100, head: 100 },
      { id: 'A', type: 'junction', elevation: 0, demand: 0 },
      { id: 'B', type: 'junction', elevation: 0, demand: D },
    ],
    links: [
      { id: 'P1', type: 'pipe', from: 'R', to: 'A', length: 800, diameter: 0.25, roughness: 120 },
      { id: 'P2', type: 'pipe', from: 'A', to: 'B', length: 600, diameter: 0.2, roughness: 110 },
    ],
  });
  const r = solveSteadyState(net);
  assert.ok(r.converged, r.why);

  const total = (hwR(800, 0.25, 120) + hwR(600, 0.2, 110)) * D ** 1.852;
  near(100 - r.head[2], total, 1e-9, 'total headloss in series');
  near(r.flow[0], D, 1e-12, 'the same water goes through both');
  near(r.flow[1], D, 1e-12, 'the same water goes through both');
});

test('two identical pipes in parallel split the flow exactly in half', () => {
  const D = 0.06;
  const net = buildNetwork({
    options: { accuracy: 1e-12 },
    nodes: [
      { id: 'R', type: 'reservoir', elevation: 100, head: 100 },
      { id: 'J', type: 'junction', elevation: 0, demand: D },
    ],
    links: [
      { id: 'A', type: 'pipe', from: 'R', to: 'J', length: 1000, diameter: 0.25, roughness: 130 },
      { id: 'B', type: 'pipe', from: 'R', to: 'J', length: 1000, diameter: 0.25, roughness: 130 },
    ],
  });
  const r = solveSteadyState(net);
  assert.ok(r.converged, r.why);
  near(r.flow[0], D / 2, 1e-12, 'first branch');
  near(r.flow[1], D / 2, 1e-12, 'second branch');
  near(100 - r.head[1], hwR(1000, 0.25, 130) * (D / 2) ** 1.852, 1e-9, 'headloss on the parallel pair');
});

test('unequal parallel pipes split so that both lose the same head', () => {
  const D = 0.06;
  const net = buildNetwork({
    options: { accuracy: 1e-13 },
    nodes: [
      { id: 'R', type: 'reservoir', elevation: 100, head: 100 },
      { id: 'J', type: 'junction', elevation: 0, demand: D },
    ],
    links: [
      { id: 'A', type: 'pipe', from: 'R', to: 'J', length: 1000, diameter: 0.30, roughness: 130 },
      { id: 'B', type: 'pipe', from: 'R', to: 'J', length: 1000, diameter: 0.20, roughness: 130 },
    ],
  });
  const r = solveSteadyState(net);
  assert.ok(r.converged, r.why);
  near(r.flow[0] + r.flow[1], D, 1e-12, 'the two branches carry the demand');

  const lossA = hwR(1000, 0.30, 130) * r.flow[0] ** 1.852;
  const lossB = hwR(1000, 0.20, 130) * r.flow[1] ** 1.852;
  near(lossA, lossB, 1e-9, 'both branches must lose the same head');
  assert.ok(r.flow[0] > 2 * r.flow[1], 'the fatter pipe takes far more of the flow');
});

test('mass balances at every node to machine precision', () => {
  const net = gridNetwork(5, 4);
  const r = solveSteadyState(net);
  assert.ok(r.converged, r.why);
  assert.ok(
    Math.abs(r.balance.worst) < 1e-12,
    `worst node imbalance ${r.balance.worst} at ${r.balance.worstNode}`,
  );
});

test('energy sums to zero around every independent loop', () => {
  const net = gridNetwork(5, 4);
  const r = solveSteadyState(net);
  const loops = findLoops(net);
  assert.ok(loops.length >= 8, `only ${loops.length} loops found in a 5x4 grid`);
  for (const loop of loops) {
    assert.ok(
      Math.abs(loopEnergyError(net, r, loop)) < 1e-9,
      `loop energy error ${loopEnergyError(net, r, loop)}`,
    );
  }
});

test('what goes in comes out: supply equals demand', () => {
  const net = gridNetwork(4, 4);
  const r = solveSteadyState(net);
  const supply = r.balance.supply.reduce((s, x) => s + x.outflow, 0);
  const demand = r.demands.reduce((s, d) => s + d, 0);
  near(supply, demand, 1e-12, 'supply against demand');
});

test('all three headloss formulas run and rank the same way', () => {
  const heads = {};
  for (const formula of ['hazen-williams', 'darcy-weisbach', 'chezy-manning']) {
    const roughness = { 'hazen-williams': 130, 'darcy-weisbach': 0.00026, 'chezy-manning': 0.013 }[formula];
    const net = onePipe({ demand: 0.05, C: roughness, formula });
    const r = solveSteadyState(net);
    assert.ok(r.converged, `${formula}: ${r.why}`);
    heads[formula] = 100 - r.head[1];
    assert.ok(heads[formula] > 0 && heads[formula] < 50, `${formula} gave a loss of ${heads[formula]} m`);
  }
  // They are different empirical fits, so they disagree -- but not wildly.
  const values = Object.values(heads);
  assert.ok(Math.max(...values) / Math.min(...values) < 4, JSON.stringify(heads));
});

test('the friction factor follows the regimes it is supposed to', () => {
  const d = 0.3;
  const laminar = frictionFactor({ diameter: d, roughness: 2.6e-4, flow: 0.0001 });
  const turbulent = frictionFactor({ diameter: d, roughness: 2.6e-4, flow: 0.1 });
  const re = (velocity(0.0001, d) * d) / 1e-6;
  assert.ok(re < 2000, `expected laminar, Re = ${re}`);
  near(laminar, 64 / re, 1e-9, 'laminar friction factor');
  assert.ok(turbulent > 0.01 && turbulent < 0.05, `turbulent f = ${turbulent}`);
  // Continuous across the transition band.
  const below = frictionFactor({ diameter: d, roughness: 2.6e-4, flow: flowForRe(1999, d) });
  const above = frictionFactor({ diameter: d, roughness: 2.6e-4, flow: flowForRe(2001, d) });
  assert.ok(Math.abs(below - above) < 1e-3, `jump at Re 2000: ${below} vs ${above}`);
});

test('the low-flow linearisation keeps the gradient finite at zero', () => {
  // Without it the Newton step divides by zero on any dead end.
  const zero = pipeLoss({ r: 500, n: 1.852, m: 0, flow: 0 });
  assert.ok(Number.isFinite(zero.g) && zero.g > 0, `gradient at zero flow was ${zero.g}`);
  assert.equal(zero.h, 0);
  assert.equal(zero.linearised, true);
  const small = pipeLoss({ r: 500, n: 1.852, m: 0, flow: 1e-9 });
  assert.ok(small.h > 0 && small.h < 1e-6);
});

test('an emitter discharges according to its own pressure', () => {
  // A hydrant open to atmosphere: q = C sqrt(p). The check is that the node
  // settles where the emitter flow and the pipe flow are the same number.
  const C = 0.002;
  const net = buildNetwork({
    options: { accuracy: 1e-13, emitterExponent: 0.5 },
    nodes: [
      { id: 'R', type: 'reservoir', elevation: 100, head: 100 },
      { id: 'J', type: 'junction', elevation: 0, demand: 0, emitter: { coefficient: C, exponent: 0.5 } },
    ],
    links: [{ id: 'P', type: 'pipe', from: 'R', to: 'J', length: 1000, diameter: 0.3, roughness: 130 }],
  });
  const r = solveSteadyState(net);
  assert.ok(r.converged, r.why);
  const p = r.head[1];
  near(r.emitterFlow[1], C * Math.sqrt(p), 1e-12, 'emitter law');
  near(r.flow[0], r.emitterFlow[1], 1e-12, 'the pipe delivers exactly what the emitter discharges');
  near(100 - p, hwR(1000, 0.3, 130) * r.flow[0] ** 1.852, 1e-9, 'and the pipe still obeys its own headloss');
});

test('a network with no source is refused, not answered', () => {
  const net = buildNetwork({
    nodes: [
      { id: 'A', type: 'junction', elevation: 0, demand: 0.01 },
      { id: 'B', type: 'junction', elevation: 0, demand: 0.01 },
    ],
    links: [{ id: 'P', type: 'pipe', from: 'A', to: 'B', length: 100, diameter: 0.2, roughness: 130 }],
  });
  const v = net.validate();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.kind === 'no-source'));
});

test('a district cut off by a closed valve is named', () => {
  const net = gridNetwork(3, 3);
  // Close every link touching the far corner.
  const corner = net.nodeIndex.get('n2-2');
  for (const l of net.links) if (l.from === corner || l.to === corner) l.status = 'closed';
  const v = net.validate();
  assert.equal(v.ok, false);
  const problem = v.problems.find((p) => p.kind === 'disconnected');
  assert.ok(problem, JSON.stringify(v.problems));
  assert.ok(problem.where.includes('n2-2'));
});

/* -- helpers ------------------------------------------------------------- */

function flowForRe(re, d) {
  const v = (re * 1e-6) / d;
  return v * ((Math.PI * d * d) / 4);
}

/** A looped grid, which is what a real distribution network looks like. */
export function gridNetwork(w, h) {
  const nodes = [{ id: 'SRC', type: 'reservoir', elevation: 60, head: 60, x: -1, y: 0 }];
  const links = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      nodes.push({
        id: `n${x}-${y}`,
        type: 'junction',
        elevation: 5 + ((x * 3 + y * 2) % 7),
        demand: 0.002 + ((x + y) % 3) * 0.001,
        x,
        y,
      });
    }
  }
  links.push({ id: 'main', type: 'pipe', from: 'SRC', to: 'n0-0', length: 200, diameter: 0.4, roughness: 130 });
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x + 1 < w) {
        links.push({
          id: `h${x}-${y}`, type: 'pipe', from: `n${x}-${y}`, to: `n${x + 1}-${y}`,
          length: 150, diameter: 0.2 - (y % 3) * 0.03, roughness: 120 + (x % 4) * 5,
        });
      }
      if (y + 1 < h) {
        links.push({
          id: `v${x}-${y}`, type: 'pipe', from: `n${x}-${y}`, to: `n${x}-${y + 1}`,
          length: 150, diameter: 0.2 - (x % 3) * 0.03, roughness: 120 + (y % 4) * 5,
        });
      }
    }
  }
  return buildNetwork({ options: { accuracy: 1e-13, trials: 300 }, nodes, links });
}
