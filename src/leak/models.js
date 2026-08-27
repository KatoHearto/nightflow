// What a leak actually is, hydraulically.
//
// A hole in a pipe is an orifice: Q = Cd A sqrt(2 g h). If the hole had a
// fixed area that would be the end of it, and leakage would go as the square
// root of pressure. It does not. Pipes are elastic and cracks open as the
// pressure rises, so the AREA is itself a function of head. Substituting a
// linear head-area relation into the orifice equation gives FAVAD:
//
//     Q = Cd sqrt(2g) ( A0 sqrt(h) + m h^1.5 )
//
// which behaves like h^0.5 for a rigid hole and like h^1.5 for a crack that
// opens. Field studies put the effective exponent N1 between 0.5 and 2.79 with
// a median around 1.15, and the same physical leak shows different exponents
// when measured at different pressures.
//
// This matters for more than accuracy. It is the entire basis of pressure
// management: if leakage goes as h^1.15, then a 10 % pressure reduction is an
// 11.5 % leakage reduction, achieved by turning a valve rather than by digging
// up a street. A model that assumes h^0.5 understates that by half.

import { G } from '../hydraulics/headloss.js';

/** Published range for the leakage exponent, and where it comes from. */
export const N1 = {
  rigidOrifice: 0.5,
  typical: 1.15,
  fullyElastic: 1.5,
  observedMin: 0.5,
  observedMax: 2.79,
  source:
    'Field studies collected in the FAVAD literature report N1 between 0.5 and 2.79 with a median near 1.15. ' +
    'The same leak gives different exponents at different pressures, so a single number is a summary and not a property.',
};

/** Rigid orifice: the textbook case, and the wrong one for most real leaks. */
export function orificeFlow({ area, head, dischargeCoefficient = 0.65 }) {
  if (head <= 0) return 0;
  return dischargeCoefficient * area * Math.sqrt(2 * G * head);
}

/**
 * FAVAD: fixed area plus an area that grows with head.
 * @param {number} area0 area at zero pressure, m^2
 * @param {number} headAreaSlope m, in m^2 per metre of head
 */
export function favadFlow({ area0, headAreaSlope, head, dischargeCoefficient = 0.65 }) {
  if (head <= 0) return 0;
  const k = dischargeCoefficient * Math.sqrt(2 * G);
  return k * (area0 * Math.sqrt(head) + headAreaSlope * head ** 1.5);
}

/** The power form utilities actually use: Q = C h^N1. */
export function powerLeak({ coefficient, exponent = N1.typical, head }) {
  if (head <= 0) return 0;
  return coefficient * head ** exponent;
}

/**
 * The effective exponent of a FAVAD leak AT a given head.
 *
 * N1 = dlnQ/dlnh. It is not a constant, and reporting it as one without
 * saying at what pressure it was measured is the commonest error in leakage
 * reporting.
 */
export function effectiveExponent({ area0, headAreaSlope, head }) {
  if (head <= 0) return NaN;
  const a = area0 * Math.sqrt(head);
  const b = headAreaSlope * head ** 1.5;
  if (a + b === 0) return NaN;
  return (0.5 * a + 1.5 * b) / (a + b);
}

/**
 * Fit C and N1 from a pressure step test: the standard field procedure.
 * Close a district down to one inlet, lower the pressure, measure the flow
 * before and after, and two points determine a power law.
 */
export function fitFromPressureStep({ headBefore, flowBefore, headAfter, flowAfter }) {
  if (!(headBefore > 0 && headAfter > 0 && flowBefore > 0 && flowAfter > 0)) {
    return { ok: false, why: 'a pressure step needs two positive head and flow pairs' };
  }
  if (Math.abs(headBefore - headAfter) < 1e-9) {
    return { ok: false, why: 'the two heads are the same, so nothing was stepped' };
  }
  const exponent = Math.log(flowAfter / flowBefore) / Math.log(headAfter / headBefore);
  const coefficient = flowBefore / headBefore ** exponent;
  const plausible = exponent >= N1.observedMin - 0.2 && exponent <= N1.observedMax + 0.5;
  return {
    ok: true,
    exponent,
    coefficient,
    plausible,
    why: plausible
      ? `A step from ${headBefore.toFixed(1)} m to ${headAfter.toFixed(1)} m implies N1 = ${exponent.toFixed(2)}.`
      : `The step implies N1 = ${exponent.toFixed(2)}, which is outside the range field studies report (${N1.observedMin} to ${N1.observedMax}). ` +
        'That usually means legitimate demand changed during the test, not that the pipes are unusual.',
  };
}

/**
 * A leak somewhere ALONG a pipe, expressed as the two node demands that carry
 * it.
 *
 * This is how a leak is put into a nodal solver, and the approximation is
 * worth stating: splitting the leak between the pipe's two ends by distance
 * conserves mass exactly but shifts the headloss slightly, because the real
 * leak takes its water out in the middle rather than at the ends. For
 * localisation the error is small compared with demand uncertainty; for a
 * single very long pipe it is not, and the function says so.
 */
export function leakAsNodalDemand({ link, position = 0.5, flow }) {
  const p = Math.min(Math.max(position, 0), 1);
  return {
    fromShare: flow * (1 - p),
    toShare: flow * p,
    exact: p === 0 || p === 1,
    note:
      p === 0 || p === 1
        ? 'The leak is at a node, so this is exact.'
        : `The leak is ${(p * 100).toFixed(0)} % along the pipe and is split between its ends by distance. ` +
          'Mass is exact; the headloss along this one pipe is slightly misplaced.',
  };
}

/** A leak scenario the simulator can apply. */
export class Leak {
  constructor({ id, linkId = null, nodeId = null, position = 0.5, coefficient, exponent = N1.typical, startSeconds = 0, endSeconds = Infinity }) {
    Object.assign(this, { id, linkId, nodeId, position, coefficient, exponent, startSeconds, endSeconds });
  }

  activeAt(seconds) {
    return seconds >= this.startSeconds && seconds < this.endSeconds;
  }

  flowAt(head) {
    return powerLeak({ coefficient: this.coefficient, exponent: this.exponent, head });
  }
}

/**
 * Turn a set of leaks into the extra outflow vector the solver takes.
 * Pressure-dependent, so it is recomputed from the heads of the previous
 * iteration and converges with everything else.
 */
export function applyLeaks(net, leaks, head, seconds = 0) {
  const extra = new Float64Array(net.nodes.length);
  const detail = [];

  for (const leak of leaks) {
    if (!leak.activeAt(seconds)) continue;

    if (leak.nodeId != null) {
      const n = net.node(leak.nodeId);
      if (!n) continue;
      const h = Math.max(head[n.index] - n.elevation, 0);
      const q = leak.flowAt(h);
      extra[n.index] += q;
      detail.push({ id: leak.id, at: n.id, kind: 'node', head: h, flow: q });
      continue;
    }

    const l = net.link(leak.linkId);
    if (!l) continue;
    const a = net.nodes[l.from];
    const b = net.nodes[l.to];
    const ha = Math.max(head[l.from] - a.elevation, 0);
    const hb = Math.max(head[l.to] - b.elevation, 0);
    const h = ha + (hb - ha) * leak.position;
    const q = leak.flowAt(Math.max(h, 0));
    const split = leakAsNodalDemand({ link: l, position: leak.position, flow: q });
    extra[l.from] += split.fromShare;
    extra[l.to] += split.toShare;
    detail.push({ id: leak.id, at: l.id, kind: 'pipe', position: leak.position, head: h, flow: q });
  }

  return { extra, detail, total: detail.reduce((s, d) => s + d.flow, 0) };
}

/**
 * Background leakage: not a hole but the sum of thousands of seeps, present in
 * every network and impossible to find one at a time.
 *
 * Distributed over pipes by length, with an exponent near 1.5 because these
 * are mostly the elastic kind.
 */
export function backgroundLeakage(net, { litresPerKmPerHourAt50m = 20, exponent = 1.5 } = {}) {
  const leaks = [];
  for (const l of net.links) {
    if (l.type !== 'pipe' || !(l.length > 0)) continue;
    const atReference = (litresPerKmPerHourAt50m * (l.length / 1000)) / 1000 / 3600; // m3/s at 50 m
    const coefficient = atReference / 50 ** exponent;
    leaks.push(
      new Leak({
        id: `bg-${l.id}`,
        linkId: l.id,
        position: 0.5,
        coefficient,
        exponent,
      }),
    );
  }
  return leaks;
}
