// How much each sensor would move if a leak opened at each place.
//
// This is the matrix the whole localisation rests on, and there is a cheap way
// to get it that is also the exact way.
//
// At the converged solution the Newton system is A H = F. Adding a small extra
// outflow dq at node c changes the right-hand side by -dq at row c, so
//
//     dH = -A^-1 e_c dq
//
// The sensitivity of sensor s to a leak at candidate c is therefore the (s, c)
// entry of A^-1. Getting a column of A^-1 costs one triangular solve. And
// because A is SYMMETRIC, one solve with the unit vector of a SENSOR gives
// that sensor's entire row -- its response to a leak anywhere.
//
// So the cost is one factorisation plus one solve per sensor, not one full
// hydraulic simulation per candidate pipe. On a network with five sensors and
// two thousand candidate pipes that is five solves instead of two thousand
// simulations, and the answer is the exact linearisation rather than a finite
// difference with a step size someone had to choose.
//
// What it is NOT: exact for large leaks. It is the derivative at the current
// operating point, so it describes a small leak well and a burst approximately.
// `verifySensitivity` measures that error against a real re-simulation rather
// than assuming it away.

import { LdlSolver } from '../core/linalg.js';
import { solveSteadyState } from '../hydraulics/gga.js';

/**
 * @param {Network} net
 * @param {object} base result of solveSteadyState, carrying .jacobian
 * @param {string[]} sensorNodeIds nodes where pressure is measured
 * @param {object} opts candidates: node ids to consider (default: every junction)
 */
export function sensitivityMatrix(net, base, sensorNodeIds, opts = {}) {
  const { diag, off, rows, junctionRow, solver } = base.jacobian;
  const candidates = opts.candidateNodeIds ?? net.nodes.filter((n) => n.type === 'junction').map((n) => n.id);

  const sensors = sensorNodeIds.map((id) => {
    const n = net.node(id);
    if (!n) throw new Error(`no such node: ${id}`);
    const row = junctionRow[n.index];
    if (row < 0) throw new Error(`node ${id} has a fixed head, so it cannot respond to anything`);
    return { id, node: n, row };
  });

  // Refactor rather than trusting that the caller has not reused the solver.
  const s = new LdlSolver(solver.sym);
  if (!s.factor(diag, off)) {
    return { ok: false, why: 'the converged matrix could not be factorised; the network is singular' };
  }

  const unit = new Float64Array(rows);
  const matrix = [];
  for (const sensor of sensors) {
    unit.fill(0);
    unit[sensor.row] = 1;
    const column = s.solve(unit);
    // dH_s = -(A^-1)_{s,c} dq_c, so a positive leak lowers the head: the sign
    // is carried here rather than left for the caller to forget.
    matrix.push(candidates.map((id) => -column[junctionRow[net.node(id).index]]));
  }

  return {
    ok: true,
    sensors: sensors.map((x) => x.id),
    candidates,
    /** matrix[sensorIndex][candidateIndex] = metres of head change per m^3/s of leak */
    matrix,
    unit: 'metres of head change per cubic metre per second of extra outflow',
    note:
      'This is the exact derivative at the current operating point, obtained from the inverse of the converged ' +
      'Newton matrix. It is not a finite difference and has no step size. It is linear, so it describes a small ' +
      'leak exactly and a large one approximately.',
  };
}

/**
 * Sensitivity to a leak on a PIPE rather than at a node.
 *
 * A leak part-way along a pipe is carried by both its ends, so its column is
 * the weighted sum of the two node columns.
 */
export function pipeSensitivity(net, nodal, { position = 0.5 } = {}) {
  const index = new Map(nodal.candidates.map((id, i) => [id, i]));
  const pipes = [];
  const matrix = nodal.sensors.map(() => []);

  for (const l of net.links) {
    if (l.type !== 'pipe') continue;
    const a = nodal.candidates.includes(net.nodes[l.from].id) ? index.get(net.nodes[l.from].id) : null;
    const b = nodal.candidates.includes(net.nodes[l.to].id) ? index.get(net.nodes[l.to].id) : null;
    if (a == null && b == null) continue;
    pipes.push({ id: l.id, index: l.index, position });
    nodal.sensors.forEach((_, s) => {
      const va = a == null ? 0 : nodal.matrix[s][a];
      const vb = b == null ? 0 : nodal.matrix[s][b];
      matrix[s].push(va * (1 - position) + vb * position);
    });
  }

  return {
    ok: true,
    sensors: nodal.sensors,
    candidates: pipes.map((p) => p.id),
    pipes,
    matrix,
    note:
      'A pipe column is its two node columns blended by the assumed position along the pipe. Two pipes that ' +
      'share both ends have identical columns and cannot be told apart by pressure alone, however many sensors ' +
      'there are.',
  };
}

/**
 * How wrong is the linearisation?
 *
 * Re-simulates a real leak of the given size at a sample of candidates and
 * compares the true pressure change with the predicted one. Reported rather
 * than assumed, because "the derivative is fine for small leaks" is a sentence
 * that needs a number attached to it.
 */
export function verifySensitivity(net, base, sens, { leakM3s = 0.005, sample = 8 } = {}) {
  const step = Math.max(1, Math.floor(sens.candidates.length / sample));
  const rows = [];

  for (let c = 0; c < sens.candidates.length; c += step) {
    const id = sens.candidates[c];
    const n = net.node(id);
    if (!n) continue;
    const extra = new Float64Array(net.nodes.length);
    extra[n.index] = leakM3s;

    const perturbed = solveSteadyState(net, {
      demands: base.demands,
      extraOutflow: extra,
      flows: base.flow,
      headGuess: base.head,
      symbolic: base.symbolic,
    });
    if (!perturbed.converged) continue;

    sens.sensors.forEach((sensorId, s) => {
      const si = net.node(sensorId).index;
      const actual = perturbed.head[si] - base.head[si];
      const predicted = sens.matrix[s][c] * leakM3s;
      rows.push({
        candidate: id,
        sensor: sensorId,
        actual,
        predicted,
        error: predicted - actual,
        relative: Math.abs(actual) > 1e-12 ? (predicted - actual) / actual : 0,
      });
    });
  }

  const rel = rows.map((r) => Math.abs(r.relative)).sort((a, b) => a - b);
  const median = rel.length ? rel[Math.floor(rel.length / 2)] : NaN;
  const worst = rel.length ? rel[rel.length - 1] : NaN;

  return {
    leakM3s,
    samples: rows.length,
    medianRelativeError: median,
    worstRelativeError: worst,
    rows,
    why:
      rows.length === 0
        ? 'No candidate could be verified, which usually means the perturbed solves did not converge.'
        : `For a leak of ${(leakM3s * 1000).toFixed(1)} l/s the linear prediction is out by a median of ` +
          `${(median * 100).toFixed(1)} % and at worst ${(worst * 100).toFixed(1)} %. The error grows with leak size, ` +
          'so a burst is described less well than a seep.',
  };
}

/**
 * How distinguishable are two candidates?
 *
 * The angle between their sensitivity columns. Two candidates whose columns
 * point the same way produce the same pressure signature and cannot be
 * separated by these sensors at any noise level -- which is a property of the
 * sensor placement, not of the data, and is worth knowing before anyone digs.
 */
export function distinguishability(sens) {
  const cols = sens.candidates.map((_, c) => sens.sensors.map((__, s) => sens.matrix[s][c]));
  const norm = (v) => Math.sqrt(v.reduce((a, x) => a + x * x, 0));
  const cos = (a, b) => {
    const na = norm(a);
    const nb = norm(b);
    if (na < 1e-30 || nb < 1e-30) return 1;
    return a.reduce((s, x, i) => s + x * b[i], 0) / (na * nb);
  };

  const pairs = [];
  for (let i = 0; i < cols.length; i += 1) {
    for (let j = i + 1; j < cols.length; j += 1) {
      const c = cos(cols[i], cols[j]);
      if (c > 0.999) pairs.push({ a: sens.candidates[i], b: sens.candidates[j], cosine: c });
    }
  }

  const blind = cols
    .map((v, i) => ({ candidate: sens.candidates[i], magnitude: norm(v) }))
    .sort((a, b) => a.magnitude - b.magnitude);

  return {
    indistinguishablePairs: pairs,
    weakest: blind.slice(0, 10),
    strongest: blind.slice(-5).reverse(),
    why:
      `${pairs.length} pairs of candidates produce sensor signatures more than 99.9 % aligned. ` +
      'No amount of averaging separates those. The quietest candidates move the sensors least and will be found ' +
      'last or not at all.',
  };
}
