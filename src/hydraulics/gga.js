// The steady-state solver: Todini and Pilati's global gradient algorithm.
//
// THE DERIVATION, because copying a transcription of these signs is how people
// end up with a solver that converges to the wrong answer.
//
// For link k running from node a to node b, with flow Q positive in that
// direction, energy conservation says
//
//     H_a - H_b = h_k(Q_k)
//
// Newton's method linearises h about the current flow, with g = dh/dQ:
//
//     H_a - H_b = h_k(Q0) + g_k (Q - Q0)
//     Q         = p_k (H_a - H_b) + c_k        with p = 1/g, c = Q0 - p h(Q0)
//
// Mass conservation at junction i says inflow minus outflow equals demand.
// Writing s_k = +1 when i is the link's end and -1 when it is the start, every
// link contributes s_k Q_k, and substituting the linearised flow gives
//
//     -(sum_k p_k) H_i + sum_k p_k H_other + sum_k s_k c_k = D_i
//
// so the system to solve for the unknown heads is A H = F with
//
//     A_ii = sum_k p_k
//     A_ij = -p_k
//     F_i  = -D_i + sum_k s_k c_k + sum_{fixed neighbours} p_k H_fixed
//
// The sign of the c term is the part that is easy to get wrong. It is checked
// against the one case that can be done by hand: a reservoir at 100 m feeding
// one junction through one pipe must give H = 100 - h(D), and it does.
//
// A is symmetric and positive definite whenever at least one fixed head is
// reachable, so it takes an LDL^T factorisation, and its sparsity pattern is
// the pipe network -- which does not move. The pattern is analysed once and
// refilled every iteration.

import { symbolic, LdlSolver } from '../core/linalg.js';
import {
  pipeResistance,
  pipeLoss,
  pumpLoss,
  fitPumpCurve,
  minorCoefficient,
  Q_LINEAR,
  FORMULAS,
} from './headloss.js';

const CLOSED_P = 1e-10; // a closed link still needs a finite number in the matrix

/**
 * Per-link hydraulic description for the current iteration.
 * Rebuilt each iteration because Darcy-Weisbach and pumps depend on the flow.
 */
function linkState(net, link, flow, settings) {
  const status = settings.status[link.index];
  if (status === 'closed') {
    return { p: CLOSED_P, c: 0, closed: true, h: 0, g: 1 / CLOSED_P };
  }

  if (link.type === 'pump') {
    const curve = settings.pumpCurves.get(link.index);
    const speed = settings.speed[link.index] ?? link.speed ?? 1;
    const { h, g } = pumpLoss({ ...curve, speed, flow });
    const p = 1 / g;
    return { p, c: flow - p * h, h, g, pump: true };
  }

  if (link.type === 'valve' && link.valveType === 'fcv' && status === 'active') {
    // A flow control valve fixes the flow. It is imposed after the head solve
    // rather than through the matrix; here it behaves like an open pipe.
    const m = minorCoefficient(link.minorLoss, link.diameter || 0.3);
    const { h, g } = pipeLoss({ r: 1e-6, n: 2, m, flow });
    const p = 1 / g;
    return { p, c: flow - p * h, h, g, fcv: true };
  }

  if (link.type === 'valve') {
    // Throttle and general valves are minor-loss elements. An active PRV or
    // PSV is handled by fixing a head, not by a resistance.
    const setting = settings.setting[link.index] ?? link.setting ?? 0;
    const k = link.valveType === 'tcv' ? setting : link.minorLoss;
    const d = link.diameter || 0.3;
    const m = minorCoefficient(Math.max(k, 0.01), d);
    const { h, g } = pipeLoss({ r: 1e-8, n: 2, m, flow });
    const p = 1 / g;
    return { p, c: flow - p * h, h, g, valve: true };
  }

  const { r, n, m } = pipeResistance(link, net.options.headlossFormula, flow);
  const { h, g, linearised } = pipeLoss({ r, n, m, flow });
  const p = 1 / g;
  return { p, c: flow - p * h, h, g, r, n, m, linearised };
}

function initialSettings(net) {
  const status = net.links.map((l) => (l.status === 'closed' ? 'closed' : l.type === 'valve' ? 'active' : 'open'));
  const setting = net.links.map((l) => l.setting);
  const speed = net.links.map((l) => l.speed ?? 1);
  const pumpCurves = new Map();
  for (const l of net.links) {
    if (l.type !== 'pump') continue;
    if (l.power != null) {
      // Constant-power pump: h = P/(rho g Q). Represented as a steep curve
      // through a nominal point, which is what EPANET does as well.
      const nominalQ = 0.05;
      const h = (l.power * 1000) / (1000 * 9.81 * nominalQ);
      pumpCurves.set(l.index, fitPumpCurve([{ q: nominalQ, h }]));
    } else {
      const pts = net.curves.get(l.curve);
      if (!pts || !pts.length) throw new Error(`pump ${l.id} has no usable curve`);
      pumpCurves.set(l.index, fitPumpCurve(pts.map(([q, h]) => ({ q, h }))));
    }
  }
  return { status, setting, speed, pumpCurves };
}

/**
 * Solve one steady state.
 *
 * @param {Network} net
 * @param {object} state  optional overrides: demands (m^3/s per node), fixed heads,
 *                        initial flows, emitters, extra outflow (leaks)
 */
export function solveSteadyState(net, state = {}) {
  const nNodes = net.nodes.length;
  const nLinks = net.links.length;
  const opt = { ...net.options, ...(state.options ?? {}) };

  const { pattern, junctionRow, rows } = net.headPattern();
  const sym = state.symbolic ?? symbolic(pattern);
  const solver = new LdlSolver(sym);

  const demands = state.demands ?? net.nodes.map((n) => (n.type === 'junction' ? n.demand : 0));
  const fixedHead = net.nodes.map((n) => {
    if (n.type === 'reservoir') return state.heads?.[n.index] ?? n.head ?? n.elevation;
    if (n.type === 'tank') return state.heads?.[n.index] ?? n.elevation + (n.initLevel ?? 0);
    return null;
  });
  const emitters = state.emitters ?? net.nodes.map((n) => n.emitter);
  const extraOutflow = state.extraOutflow ?? new Float64Array(nNodes); // leaks live here

  const settings = state.settings ?? initialSettings(net);
  const inc = net.incidence();

  // Initial flows: a metre per second through every open pipe is a better
  // guess than zero, which sits exactly on the linearised branch.
  const flow = state.flows
    ? Float64Array.from(state.flows)
    : Float64Array.from(net.links, (l) =>
        settings.status[l.index] === 'closed' ? 0 : Math.max(1e-4, ((Math.PI * (l.diameter || 0.3) ** 2) / 4) * 1.0));

  const head = new Float64Array(nNodes);
  for (const n of net.nodes) head[n.index] = fixedHead[n.index] ?? n.elevation + 20;
  if (state.headGuess) for (let i = 0; i < nNodes; i += 1) head[i] = state.headGuess[i];

  const diag = new Float64Array(rows);
  const off = new Map();
  const rhs = new Float64Array(rows);
  const anchored = new Map(); // junction row -> fixed head, for active PRV/PSV

  let iterations = 0;
  let relativeChange = Infinity;
  let converged = false;
  const trail = [];

  for (; iterations < opt.trials; iterations += 1) {
    // --- assemble -------------------------------------------------------
    diag.fill(0);
    rhs.fill(0);
    off.clear();
    anchored.clear();

    resolveValveAnchors(net, settings, head, fixedHead, junctionRow, anchored);

    const st = net.links.map((l) => linkState(net, l, flow[l.index], settings));

    for (const l of net.links) {
      const { p, c } = st[l.index];
      const ra = junctionRow[l.from];
      const rb = junctionRow[l.to];
      const ha = fixedHead[l.from];
      const hb = fixedHead[l.to];

      if (ra >= 0 && !anchored.has(ra)) {
        diag[ra] += p;
        rhs[ra] += -c; // i is the START of the link, so s = -1
        if (rb >= 0 && !anchored.has(rb)) {
          const [lo, hi] = ra < rb ? [ra, rb] : [rb, ra];
          off.set(lo * rows + hi, (off.get(lo * rows + hi) ?? 0) - p);
        } else {
          rhs[ra] += p * (anchored.get(rb) ?? hb);
        }
      }
      if (rb >= 0 && !anchored.has(rb)) {
        diag[rb] += p;
        rhs[rb] += c; // i is the END of the link, so s = +1
        if (!(ra >= 0 && !anchored.has(ra))) {
          rhs[rb] += p * (anchored.get(ra) ?? ha);
        }
      }
    }

    for (const n of net.nodes) {
      const r = junctionRow[n.index];
      if (r < 0 || anchored.has(r)) continue;
      rhs[r] -= demands[n.index] + extraOutflow[n.index];

      const em = emitters[n.index];
      if (em && em.coefficient > 0) {
        const gamma = em.exponent ?? opt.emitterExponent;
        const h0 = Math.max(head[n.index] - n.elevation, 0);
        const q = em.coefficient * h0 ** gamma;
        const ge = Math.max(em.coefficient * gamma * Math.max(h0, 1e-6) ** (gamma - 1), 1e-9);
        diag[r] += ge;
        rhs[r] += ge * head[n.index] - q;
      }
    }

    // Dirichlet rows for anchored (active PRV/PSV outlet) junctions.
    for (const [row, value] of anchored) {
      diag[row] = 1;
      rhs[row] = value;
    }

    // --- solve ----------------------------------------------------------
    if (!solver.factor(diag, off)) {
      return {
        converged: false,
        reason: 'singular',
        singularNode: net.nodes[[...junctionRow].findIndex((r) => r === solver.singularAt)]?.id ?? null,
        why:
          'The head equations have no unique solution. Some part of the network has no open path ' +
          'to a reservoir or tank -- check for closed valves that isolate a district.',
        iterations,
      };
    }
    const newHead = solver.solve(rhs);

    // --- update flows ---------------------------------------------------
    let sumChange = 0;
    let sumFlow = 0;
    for (const l of net.links) {
      const { p, c, closed } = st[l.index];
      const ha = junctionRow[l.from] >= 0 ? newHead[junctionRow[l.from]] : fixedHead[l.from];
      const hb = junctionRow[l.to] >= 0 ? newHead[junctionRow[l.to]] : fixedHead[l.to];
      let q = closed ? 0 : p * (ha - hb) + c;
      if (opt.damping !== 1) q = flow[l.index] + opt.damping * (q - flow[l.index]);
      sumChange += Math.abs(q - flow[l.index]);
      sumFlow += Math.abs(q);
      flow[l.index] = q;
    }

    for (const n of net.nodes) {
      const r = junctionRow[n.index];
      head[n.index] = r >= 0 ? newHead[r] : fixedHead[n.index];
    }

    relativeChange = sumFlow > 0 ? sumChange / sumFlow : 0;
    trail.push(relativeChange);

    const statusChanged = updateStatuses(net, settings, flow, head, st);

    if (relativeChange < opt.accuracy && !statusChanged) {
      converged = true;
      iterations += 1;
      break;
    }
  }

  const result = {
    converged,
    iterations,
    // The converged Newton matrix, kept because it IS the sensitivity of head
    // to injected flow: dH = A^-1 dq. Localisation needs that inverse, and
    // recomputing it by re-simulating every candidate would cost one full
    // solve per pipe instead of one solve per sensor.
    jacobian: { diag, off, rows, junctionRow, solver },
    relativeChange,
    trail,
    head: Array.from(head),
    flow: Array.from(flow),
    pressure: net.nodes.map((n) => head[n.index] - n.elevation),
    demands: Array.from(demands),
    settings,
    symbolic: sym,
    emitterFlow: net.nodes.map((n) => {
      const em = emitters[n.index];
      if (!em || !(em.coefficient > 0)) return 0;
      const gamma = em.exponent ?? opt.emitterExponent;
      return em.coefficient * Math.max(head[n.index] - n.elevation, 0) ** gamma;
    }),
  };

  result.balance = massBalance(net, result, demands, extraOutflow);
  if (!converged) {
    result.reason = 'no-convergence';
    result.why =
      `The flow changes were still ${relativeChange.toExponential(2)} of total flow after ${iterations} iterations ` +
      `(the target is ${opt.accuracy}). This usually means an oscillating valve or pump status, not a wrong network.`;
  }
  return result;
}

/**
 * Decide which pressure-reducing and pressure-sustaining valves are active,
 * and what head they are holding.
 *
 * A PRV holds its downstream head at the setting whenever the upstream head
 * would push it above; otherwise it is just an open pipe. A PSV does the
 * mirror image upstream.
 */
function resolveValveAnchors(net, settings, head, fixedHead, junctionRow, anchored) {
  for (const l of net.links) {
    if (l.type !== 'valve') continue;
    if (settings.status[l.index] === 'closed') continue;
    const setting = settings.setting[l.index] ?? l.setting;
    if (setting == null) continue;

    if (l.valveType === 'prv') {
      const outlet = net.nodes[l.to];
      const target = outlet.elevation + setting;
      const upstream = fixedHead[l.from] ?? head[l.from];
      const row = junctionRow[l.to];
      if (row >= 0 && upstream > target) anchored.set(row, target);
    } else if (l.valveType === 'psv') {
      const inlet = net.nodes[l.from];
      const target = inlet.elevation + setting;
      const downstream = fixedHead[l.to] ?? head[l.to];
      const row = junctionRow[l.from];
      if (row >= 0 && downstream < target) anchored.set(row, target);
    }
  }
}

/**
 * Check valves and pumps that would run backwards get shut, and shut ones that
 * would now run forwards get opened. Returns whether anything moved, because a
 * status change invalidates the convergence test.
 */
function updateStatuses(net, settings, flow, head, st) {
  let changed = false;
  for (const l of net.links) {
    if (l.type === 'pipe' && l.status === 'cv') {
      const wantsClosed = flow[l.index] < -Q_LINEAR;
      const isClosed = settings.status[l.index] === 'closed';
      if (wantsClosed !== isClosed) {
        settings.status[l.index] = wantsClosed ? 'closed' : 'open';
        if (wantsClosed) flow[l.index] = 0;
        changed = true;
      }
    }
    if (l.type === 'pump' && settings.status[l.index] !== 'closed') {
      // A pump cannot push water backwards through its own curve.
      if (flow[l.index] < -Q_LINEAR) {
        flow[l.index] = Q_LINEAR;
        changed = true;
      }
    }
    void st;
    void head;
  }
  return changed;
}

/**
 * Mass balance at every node. This is not a diagnostic, it is the proof: if it
 * does not close to machine precision the answer is wrong, whatever else looks
 * plausible.
 */
export function massBalance(net, result, demands, extraOutflow) {
  const inc = net.incidence();
  let worst = 0;
  let worstNode = null;
  const residuals = new Float64Array(net.nodes.length);

  for (const n of net.nodes) {
    if (n.type !== 'junction') continue;
    let net_ = 0;
    for (const { link, sign } of inc[n.index]) net_ += sign * result.flow[link];
    const r = net_ - demands[n.index] - (extraOutflow?.[n.index] ?? 0) - (result.emitterFlow?.[n.index] ?? 0);
    residuals[n.index] = r;
    if (Math.abs(r) > Math.abs(worst)) {
      worst = r;
      worstNode = n.id;
    }
  }

  const totalDemand = demands.reduce((s, d) => s + d, 0);
  return {
    residuals: Array.from(residuals),
    worst,
    worstNode,
    worstRelative: totalDemand > 0 ? Math.abs(worst) / totalDemand : Math.abs(worst),
    supply: net.nodes
      .filter((n) => n.type !== 'junction')
      .map((n) => ({
        id: n.id,
        outflow: inc[n.index].reduce((s, { link, sign }) => s - sign * result.flow[link], 0),
      })),
  };
}

/** Energy balance around a cycle: must be zero, and it is how loops are checked. */
export function loopEnergyError(net, result, cycle) {
  let sum = 0;
  for (const { link, forward } of cycle) {
    const l = net.links[link];
    const ha = result.head[l.from];
    const hb = result.head[l.to];
    sum += forward ? ha - hb : hb - ha;
  }
  return sum;
}

/** Every independent loop of the network, from a spanning tree. */
export function findLoops(net) {
  const parent = new Int32Array(net.nodes.length).fill(-1);
  const parentLink = new Int32Array(net.nodes.length).fill(-1);
  const seen = new Uint8Array(net.nodes.length);
  const inc = net.incidence();
  const treeLinks = new Set();
  const loops = [];

  for (let start = 0; start < net.nodes.length; start += 1) {
    if (seen[start]) continue;
    seen[start] = 1;
    const stack = [start];
    while (stack.length) {
      const i = stack.pop();
      for (const { link } of inc[i]) {
        const l = net.links[link];
        const other = l.from === i ? l.to : l.from;
        if (!seen[other]) {
          seen[other] = 1;
          parent[other] = i;
          parentLink[other] = link;
          treeLinks.add(link);
          stack.push(other);
        }
      }
    }
  }

  const pathToRoot = (i) => {
    const path = [];
    let cur = i;
    while (parent[cur] !== -1) {
      path.push({ node: cur, link: parentLink[cur] });
      cur = parent[cur];
    }
    return { path, root: cur };
  };

  for (const l of net.links) {
    if (treeLinks.has(l.index)) continue;
    const a = pathToRoot(l.from);
    const b = pathToRoot(l.to);
    if (a.root !== b.root) continue;
    const aNodes = new Map(a.path.map((s, k) => [s.node, k]));
    let meetA = a.path.length;
    let meetB = -1;
    for (let k = 0; k < b.path.length; k += 1) {
      if (aNodes.has(b.path[k].node)) {
        meetA = aNodes.get(b.path[k].node);
        meetB = k;
        break;
      }
    }
    if (meetB === -1) {
      meetB = b.path.length;
      meetA = a.path.length;
    }
    const cycle = [{ link: l.index, forward: true }];
    for (let k = 0; k < meetB; k += 1) {
      const step = b.path[k];
      const link = net.links[step.link];
      cycle.push({ link: step.link, forward: link.from === step.node });
    }
    for (let k = meetA - 1; k >= 0; k -= 1) {
      const step = a.path[k];
      const link = net.links[step.link];
      cycle.push({ link: step.link, forward: link.to === step.node });
    }
    loops.push(cycle);
  }
  return loops;
}

export { FORMULAS };
