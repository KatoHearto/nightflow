// Making the model match the field.
//
// Every number this program produces is a difference between a measurement and
// a model, so a model that is wrong in a fixed way produces a residual that is
// wrong in a fixed way, and localisation then hunts a leak that is really a
// mis-estimated roughness. Calibration is not optional garnish; it is the
// thing that decides whether the residual means anything.
//
// AND IT IS UNDER-DETERMINED, which is the part that gets skipped. A district
// with a hundred and forty pipes and five pressure sensors has five numbers to
// fit a hundred and forty parameters with. Fitting them individually will
// succeed -- the optimiser will report a beautiful match -- and the result
// will be meaningless, because a thousand different roughness sets fit equally
// well.
//
// So this calibrates GROUPS, reports how many independent directions the data
// can actually see, and refuses to pretend that a group the data cannot
// distinguish has been determined.

import { solveSteadyState } from '../hydraulics/gga.js';

/** Group pipes the way an asset register does: by material era and size. */
export function groupByDiameter(net, edges = [0.1, 0.2, 0.3]) {
  const groups = new Map();
  for (const l of net.links) {
    if (l.type !== 'pipe') continue;
    const band = edges.findIndex((e) => l.diameter <= e);
    const key = band === -1 ? `d>${edges[edges.length - 1]}` : `d<=${edges[band]}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l.index);
  }
  return [...groups.entries()].map(([id, links]) => ({ id, links }));
}

function withRoughness(net, groups, values) {
  const original = net.links.map((l) => l.roughness);
  groups.forEach((g, i) => {
    for (const idx of g.links) net.links[idx].roughness = values[i];
  });
  return () => {
    net.links.forEach((l, i) => {
      l.roughness = original[i];
    });
  };
}

/**
 * Fit group roughness to observed pressures by Gauss-Newton with a finite
 * difference Jacobian.
 *
 * The Jacobian is finite differenced rather than derived because roughness
 * enters through the resistance of every pipe in a group and the analytic form
 * is more code than it is worth for a handful of parameters. The step is
 * reported so the derivative can be checked.
 */
export function calibrateRoughness(net, {
  observations,        // [{ nodeId, pressure }]
  groups = null,
  initial = null,
  demands = null,
  bounds = [40, 160],
  iterations = 30,
  step = 1e-3,
  tolerance = 1e-8,
} = {}) {
  const g = groups ?? groupByDiameter(net);
  let values = initial ?? g.map((grp) => net.links[grp.links[0]].roughness);
  const targets = observations.map((o) => ({ index: net.node(o.nodeId).index, pressure: o.pressure, id: o.nodeId }));

  const residualsAt = (v) => {
    const restore = withRoughness(net, g, v);
    const r = solveSteadyState(net, demands ? { demands } : {});
    restore();
    if (!r.converged) return null;
    return targets.map((t) => r.pressure[t.index] - t.pressure);
  };

  const history = [];
  let residual = residualsAt(values);
  if (!residual) return { ok: false, why: 'the network did not solve at the initial roughness' };

  for (let it = 0; it < iterations; it += 1) {
    // Jacobian: rows are observations, columns are groups.
    const J = [];
    for (let c = 0; c < g.length; c += 1) {
      const bumped = values.slice();
      bumped[c] = values[c] * (1 + step);
      const rb = residualsAt(bumped);
      if (!rb) return { ok: false, why: `the network did not solve while differencing group ${g[c].id}` };
      J.push(rb.map((v, i) => (v - residual[i]) / (values[c] * step)));
    }

    // Normal equations with Levenberg damping, solved directly: there are only
    // as many parameters as groups.
    const p = g.length;
    const A = Array.from({ length: p }, () => new Float64Array(p));
    const b = new Float64Array(p);
    for (let i = 0; i < p; i += 1) {
      for (let j = 0; j < p; j += 1) A[i][j] = J[i].reduce((s, x, k) => s + x * J[j][k], 0);
      b[i] = -J[i].reduce((s, x, k) => s + x * residual[k], 0);
    }
    const lambda = 1e-6 * Math.max(...A.map((row, i) => Math.abs(row[i]))) || 1e-9;
    for (let i = 0; i < p; i += 1) A[i][i] += lambda;

    const delta = solveSmall(A, b, p);
    if (!delta) return { ok: false, why: 'the normal equations were singular: the groups are not separable by this data' };

    const next = values.map((v, i) => Math.min(bounds[1], Math.max(bounds[0], v + delta[i])));
    const nextResidual = residualsAt(next);
    if (!nextResidual) break;

    const before = rms(residual);
    const after = rms(nextResidual);
    history.push({ iteration: it + 1, rmsBefore: before, rmsAfter: after, values: next.slice() });
    values = next;
    residual = nextResidual;
    if (Math.abs(before - after) < tolerance) break;
  }

  // Identifiability: the singular values of the Jacobian say how many
  // independent directions the observations can actually see.
  const ident = identifiability(net, g, values, targets, { demands, step });

  return {
    ok: true,
    groups: g.map((grp, i) => ({ id: grp.id, pipes: grp.links.length, roughness: values[i] })),
    rms: rms(residual),
    residuals: targets.map((t, i) => ({ node: t.id, error: residual[i] })),
    history,
    identifiability: ident,
    why:
      `Fitted ${g.length} roughness group${g.length === 1 ? '' : 's'} to ${targets.length} pressure observations. ` +
      `Residual RMS ${rms(residual).toFixed(4)} m. ` +
      ident.why,
    caveat:
      'A good fit is not a correct model. With more groups than independent observations the optimiser will always ' +
      'produce a match, and the match will be one of infinitely many. Read the identifiability line before using ' +
      'these numbers for anything.',
  };
}

const rms = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);

function solveSmall(A, b, n) {
  const M = A.map((r, i) => Float64Array.from([...r, b[i]]));
  for (let k = 0; k < n; k += 1) {
    let piv = k;
    for (let i = k + 1; i < n; i += 1) if (Math.abs(M[i][k]) > Math.abs(M[piv][k])) piv = i;
    if (Math.abs(M[piv][k]) < 1e-300) return null;
    [M[k], M[piv]] = [M[piv], M[k]];
    for (let i = k + 1; i < n; i += 1) {
      const f = M[i][k] / M[k][k];
      for (let j = k; j <= n; j += 1) M[i][j] -= f * M[k][j];
    }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i -= 1) {
    let s = M[i][n];
    for (let j = i + 1; j < n; j += 1) s -= M[i][j] * x[j];
    x[i] = s / M[i][i];
  }
  return x;
}

/**
 * How many roughness directions can these observations actually see?
 *
 * The singular values of the Jacobian. A ratio between the largest and the
 * smallest above about a thousand means the smallest direction is being fitted
 * to noise.
 */
function identifiability(net, groups, values, targets, { demands, step }) {
  const residualsAt = (v) => {
    const restore = withRoughness(net, groups, v);
    const r = solveSteadyState(net, demands ? { demands } : {});
    restore();
    return r.converged ? targets.map((t) => r.pressure[t.index]) : null;
  };

  const base = residualsAt(values);
  if (!base) return { ok: false, why: 'could not evaluate identifiability' };

  const cols = [];
  for (let c = 0; c < groups.length; c += 1) {
    const bumped = values.slice();
    bumped[c] = values[c] * (1 + step);
    const rb = residualsAt(bumped);
    if (!rb) return { ok: false, why: 'could not evaluate identifiability' };
    cols.push(rb.map((v, i) => (v - base[i]) / (values[c] * step)));
  }

  // Gram matrix eigenvalues by Jacobi rotation: only a few parameters, so this
  // is exact enough and needs no library.
  const p = cols.length;
  const G = Array.from({ length: p }, (_, i) =>
    Float64Array.from({ length: p }, (_, j) => cols[i].reduce((s, x, k) => s + x * cols[j][k], 0)),
  );
  const eig = jacobiEigenvalues(G, p).sort((a, b) => b - a);
  const singular = eig.map((e) => Math.sqrt(Math.max(e, 0)));
  const ratio = singular[0] > 0 && singular[p - 1] > 0 ? singular[0] / singular[p - 1] : Infinity;
  const usable = singular.filter((s) => s > singular[0] / 1000).length;

  return {
    ok: true,
    singularValues: singular,
    conditionNumber: ratio,
    identifiableDirections: usable,
    groups: p,
    why:
      usable >= p
        ? `All ${p} groups are independently visible to these observations (condition number ${ratio.toFixed(0)}).`
        : `Only ${usable} of ${p} roughness directions are visible to these observations (condition number ` +
          `${ratio.toFixed(0)}). The remaining ${p - usable} are being fitted to noise, and their values should not ` +
          'be reported as calibrated. Merge groups or add observations.',
  };
}

function jacobiEigenvalues(matrix, n, sweeps = 60) {
  const A = matrix.map((r) => Float64Array.from(r));
  for (let s = 0; s < sweeps; s += 1) {
    let off = 0;
    for (let i = 0; i < n; i += 1) for (let j = i + 1; j < n; j += 1) off += A[i][j] ** 2;
    if (off < 1e-24) break;
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        if (Math.abs(A[i][j]) < 1e-30) continue;
        const theta = (A[j][j] - A[i][i]) / (2 * A[i][j]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const sn = t * c;
        for (let k = 0; k < n; k += 1) {
          const aik = A[i][k];
          const ajk = A[j][k];
          A[i][k] = c * aik - sn * ajk;
          A[j][k] = sn * aik + c * ajk;
        }
        for (let k = 0; k < n; k += 1) {
          const aki = A[k][i];
          const akj = A[k][j];
          A[k][i] = c * aki - sn * akj;
          A[k][j] = sn * aki + c * akj;
        }
      }
    }
  }
  return Array.from({ length: n }, (_, i) => A[i][i]);
}
