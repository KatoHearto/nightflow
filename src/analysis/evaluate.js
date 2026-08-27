// How well does this actually work?
//
// Written because the honest answer was not the one I expected. Run once by
// hand on a synthetic town with a leak planted at a known node, the ranking
// put the WRONG node first -- and the demand stress test called that result
// "localised" with 100 % stability across four hundred draws.
//
// Both statements were true. A biased estimate is a stable estimate. The
// perturbation test measures whether the answer MOVES, and an answer that is
// consistently one node off does not move. Stability is not correctness, and a
// tool that reports only stability will be confidently wrong in exactly the
// situations where it matters.
//
// The fix is not a better stress test. It is this file: plant leaks at every
// candidate in turn, where the truth is known because it was put there, and
// measure how often the method is right, how far off it is when it is wrong,
// and how that changes with leak size, sensor count and demand noise. Those
// numbers are the tool's specification. Without them "it localises leaks" is
// an advertisement.

import { solveSteadyState } from '../hydraulics/gga.js';
import { Leak, applyLeaks } from '../leak/models.js';
import { sensitivityMatrix } from './sensitivity.js';
import { rankCandidates } from './localise.js';

/** Hops between two nodes, over open links. */
export function hopDistance(net, fromId, toId) {
  const start = net.nodeIndex.get(fromId);
  const goal = net.nodeIndex.get(toId);
  if (start === undefined || goal === undefined) return null;
  const inc = net.incidence();
  const dist = new Int32Array(net.nodes.length).fill(-1);
  dist[start] = 0;
  const queue = [start];
  for (let h = 0; h < queue.length; h += 1) {
    const i = queue[h];
    if (i === goal) return dist[i];
    for (const { link } of inc[i]) {
      const l = net.links[link];
      if (l.status === 'closed') continue;
      const other = l.from === i ? l.to : l.from;
      if (dist[other] === -1) {
        dist[other] = dist[i] + 1;
        queue.push(other);
      }
    }
  }
  return dist[goal] === -1 ? null : dist[goal];
}

export function metreDistance(net, a, b) {
  const na = net.node(a);
  const nb = net.node(b);
  if (!na || !nb || na.x == null || nb.x == null) return null;
  return Math.hypot(na.x - nb.x, na.y - nb.y);
}

/** Simulate a network with one leak at a known place, to convergence. */
export function withLeakAt(net, base, nodeId, { coefficient, exponent = 1.15, passes = 30, relax = 0.6 }) {
  const leak = new Leak({ id: 'planted', nodeId, coefficient, exponent });
  let head = base.head;
  let extra = applyLeaks(net, [leak], head, 0).extra;
  let result = base;

  for (let i = 0; i < passes; i += 1) {
    result = solveSteadyState(net, {
      demands: base.demands,
      extraOutflow: extra,
      flows: base.flow,
      headGuess: head,
      symbolic: base.symbolic,
    });
    if (!result.converged) return { ok: false, why: result.why };
    const wanted = applyLeaks(net, [leak], result.head, 0).extra;
    let change = 0;
    let scale = 0;
    const next = new Float64Array(extra.length);
    for (let k = 0; k < extra.length; k += 1) {
      next[k] = extra[k] + relax * (wanted[k] - extra[k]);
      change += Math.abs(wanted[k] - extra[k]);
      scale += Math.abs(wanted[k]);
    }
    extra = next;
    head = result.head;
    if (scale === 0 || change / scale < 1e-10) break;
  }

  const total = applyLeaks(net, [leak], result.head, 0).total;
  return { ok: true, result, leakM3s: total };
}

/**
 * The benchmark.
 *
 * For each of a sample of candidate nodes: plant a leak there, read the
 * sensors, run the localisation, and record where the truth ended up in the
 * ranking. Nothing here is an estimate -- the truth is known because it was
 * put there.
 */
export function benchmark(net, {
  sensors,
  leakLps = 5,
  exponent = 1.15,
  sample = null,
  sensorNoiseM = 0,
  seed = 4242,
  candidateNodeIds = null,
} = {}) {
  const base = solveSteadyState(net);
  if (!base.converged) return { ok: false, why: base.why };

  const sens = sensitivityMatrix(net, base, sensors, { candidateNodeIds });
  if (!sens.ok) return { ok: false, why: sens.why };

  const all = sens.candidates;
  const step = sample ? Math.max(1, Math.floor(all.length / sample)) : 1;
  const targets = all.filter((_, i) => i % step === 0);

  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s >>> 8) / 16777216 - 0.5;
  };

  const rows = [];
  for (const truth of targets) {
    const node = net.node(truth);
    // Choose a coefficient that produces the requested leak at this node's
    // pressure, so every trial is the same SIZE of leak rather than the same
    // coefficient at wildly different pressures.
    const p = Math.max(base.head[node.index] - node.elevation, 1);
    const coefficient = (leakLps / 1000) / p ** exponent;

    const planted = withLeakAt(net, base, truth, { coefficient, exponent });
    if (!planted.ok) continue;

    const residual = sensors.map((id) => {
      const i = net.node(id).index;
      return planted.result.head[i] - base.head[i] + (sensorNoiseM ? sensorNoiseM * 2 * rand() : 0);
    });

    const rank = rankCandidates(sens, residual);
    const position = rank.ranking.findIndex((r) => r.candidate === truth) + 1;
    const top = rank.best.candidate;

    rows.push({
      truth,
      predicted: top,
      correct: top === truth,
      rankOfTruth: position,
      hops: hopDistance(net, top, truth),
      metres: metreDistance(net, top, truth),
      actualLeakLps: planted.leakM3s * 1000,
      estimatedLeakLps: rank.best.leakM3s * 1000,
      margin: rank.margin,
      residualNorm: rank.residualNorm,
    });
  }

  return summarise(rows, { leakLps, sensors, sensorNoiseM, candidates: all.length });
}

function summarise(rows, meta) {
  if (!rows.length) return { ok: false, why: 'no trial produced a usable result' };
  const median = (a) => {
    const s = a.filter((x) => x != null).sort((x, y) => x - y);
    return s.length ? s[Math.floor(s.length / 2)] : null;
  };
  const share = (f) => rows.filter(f).length / rows.length;

  const hops = rows.map((r) => r.hops);
  const metres = rows.map((r) => r.metres);
  const sizeError = rows
    .filter((r) => r.actualLeakLps > 0)
    .map((r) => (r.estimatedLeakLps - r.actualLeakLps) / r.actualLeakLps);

  return {
    ok: true,
    trials: rows.length,
    ...meta,
    top1: share((r) => r.correct),
    within1Hop: share((r) => r.hops != null && r.hops <= 1),
    within2Hops: share((r) => r.hops != null && r.hops <= 2),
    top5: share((r) => r.rankOfTruth <= 5),
    top10: share((r) => r.rankOfTruth <= 10),
    medianHops: median(hops),
    medianMetres: median(metres),
    medianRankOfTruth: median(rows.map((r) => r.rankOfTruth)),
    medianLeakSizeError: median(sizeError),
    rows,
    why:
      `Over ${rows.length} planted leaks of ${meta.leakLps} l/s with ${meta.sensors.length} sensors: ` +
      `the exact node was first in ${(share((r) => r.correct) * 100).toFixed(0)} % of cases, ` +
      `within one pipe in ${(share((r) => r.hops != null && r.hops <= 1) * 100).toFixed(0)} %, ` +
      `and in the top five in ${(share((r) => r.rankOfTruth <= 5) * 100).toFixed(0)} %. ` +
      `The median miss is ${median(hops)} pipe${median(hops) === 1 ? '' : 's'} ` +
      `(${median(metres)?.toFixed(0)} m).`,
  };
}

/**
 * How the answer depends on what you spend.
 *
 * Sweeps leak size and sensor count so the operational question -- is it worth
 * another sensor, or should we wait for a bigger leak -- has a number rather
 * than an opinion.
 */
export function sweep(net, { sensorSets, leakSizesLps = [2, 5, 10, 20], sample = 25, sensorNoiseM = 0.01 }) {
  const table = [];
  for (const sensors of sensorSets) {
    for (const leakLps of leakSizesLps) {
      const b = benchmark(net, { sensors, leakLps, sample, sensorNoiseM });
      if (!b.ok) continue;
      table.push({
        sensorCount: sensors.length,
        leakLps,
        top1: b.top1,
        within1Hop: b.within1Hop,
        top5: b.top5,
        medianHops: b.medianHops,
        medianMetres: b.medianMetres,
      });
    }
  }
  return {
    table,
    why:
      'Each row is a real experiment with a known answer, not a projection. Read down a column to see what ' +
      'another sensor buys, and across a row to see how much of the problem is simply that small leaks are quiet.',
  };
}
