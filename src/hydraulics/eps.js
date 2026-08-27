// Extended period simulation: a day in the life of a network.
//
// A steady state is a photograph. Leakage work needs the film, because the
// whole method rests on comparing three in the morning with three in the
// afternoon. So this runs a sequence of steady states, carrying three things
// between them:
//
//   * demand patterns, which is why the network looks different at 03:00
//   * tank levels, which integrate the flow imbalance and are the only real
//     memory the system has
//   * link statuses set by controls, which is why a pump starts at all
//
// Leaks are pressure-dependent, so they are not an input to a time step but a
// fixed point within it: the leak draws water, the water lowers the pressure,
// the lower pressure shrinks the leak. Two or three passes settle it, and the
// simulator reports how many it needed rather than assuming one is enough.

import { solveSteadyState } from './gga.js';
import { symbolic } from '../core/linalg.js';
import { applyLeaks } from '../leak/models.js';

const TANK_AREA = (n) => Math.PI * ((n.diameter ?? 0) / 2) ** 2;

/** Demand multiplier for a node at a given time. */
export function patternValue(net, patternId, seconds) {
  if (!patternId) return 1;
  const values = net.patterns.get(patternId);
  if (!values || !values.length) return 1;
  const step = net.options.patternTimestepSeconds || 3600;
  const start = net.options.patternStartSeconds ?? 0;
  const idx = Math.floor((seconds + start) / step) % values.length;
  return values[idx];
}

/**
 * Simple controls: LINK x OPEN/CLOSED IF NODE y ABOVE/BELOW z, or AT TIME t.
 * Rule-based controls are not applied, and the reader says so.
 */
function applyControls(net, settings, head, seconds) {
  let changed = false;
  for (const c of net.controls ?? []) {
    const l = net.link(c.link);
    if (!l) continue;
    let fire = false;
    if (c.kind === 'time') fire = seconds >= c.atSeconds;
    else if (c.kind === 'level') {
      const n = net.node(c.node);
      if (!n) continue;
      const level = head[n.index] - n.elevation;
      fire = c.above ? level > c.threshold : level < c.threshold;
    }
    if (!fire) continue;
    const want = c.status === 'closed' ? 'closed' : 'open';
    if (settings.status[l.index] !== want) {
      settings.status[l.index] = want;
      changed = true;
    }
    if (c.setting != null) settings.setting[l.index] = c.setting;
  }
  return changed;
}

/**
 * @param {Network} net
 * @param {object} opts
 *   durationSeconds, stepSeconds, leaks, demandMultiplier, extraOutflow
 */
export function simulate(net, opts = {}) {
  const duration = opts.durationSeconds ?? net.options.durationSeconds ?? 86400;
  const step = opts.stepSeconds ?? net.options.hydraulicTimestepSeconds ?? 3600;
  const leaks = opts.leaks ?? [];
  const globalMultiplier = opts.demandMultiplier ?? net.options.demandMultiplier ?? 1;

  const { pattern } = net.headPattern();
  const sym = symbolic(pattern);

  const tanks = net.nodes.filter((n) => n.type === 'tank');
  const level = new Float64Array(net.nodes.length);
  for (const t of tanks) level[t.index] = t.initLevel ?? 0;

  const settings = null; // built by the first solve, then carried
  let carriedSettings = settings;
  let flows = null;
  let heads = null;

  const times = [];
  const results = [];
  const warnings = [];

  for (let t = 0; t <= duration; t += step) {
    // Demands for this instant.
    const demands = net.nodes.map((n) => {
      if (n.type !== 'junction') return 0;
      return n.demand * patternValue(net, n.pattern, t) * globalMultiplier;
    });

    // Tank heads are fixed within the step and updated after it.
    const fixedHeads = net.nodes.map((n) =>
      n.type === 'tank' ? n.elevation + level[n.index] : n.type === 'reservoir' ? (n.head ?? n.elevation) : null,
    );

    if (carriedSettings) applyControls(net, carriedSettings, heads ?? fixedHeads.map((h) => h ?? 0), t);

    // Leak fixed point: the leak draws water, the water lowers the pressure,
    // the lower pressure shrinks the leak.
    //
    // A CORRECTION TO AN EARLIER DIAGNOSIS IN THIS FILE. When a leak worth a
    // third of the night flow failed to settle within twelve passes, I read it
    // as oscillation and added under-relaxation. Measured properly afterwards,
    // across four damping factors and two iteration caps:
    //
    //     relax 1.0 -> 12 passes      relax 0.6 -> 23 passes
    //     relax 0.8 -> 13 passes      relax 0.4 -> 40 passes
    //
    // Undamped is the FASTEST. It was never oscillating; the cap was simply
    // too low, and the damping I added to "fix" it made it twice as slow. So
    // the default is now no damping, the cap is generous, and the parameter
    // stays for a network that genuinely does oscillate -- with the note that
    // this one did not.
    const relax = opts.leakRelaxation ?? 1.0;
    let guess = heads ?? net.nodes.map((n, i) => fixedHeads[i] ?? n.elevation + 30);
    let result = null;
    let leakDetail = [];
    // Counted inside the body, not by the loop variable. Reading the loop
    // variable after the loop reports one more pass than were executed, which
    // is how a run capped at a single pass reported two.
    let passes = 0;
    let leakChange = Infinity;
    let extra = applyLeaks(net, leaks, guess, t).extra;
    const maxPasses = leaks.length ? (opts.maxLeakPasses ?? 40) : 1;

    for (let attempt = 1; attempt <= maxPasses; attempt += 1) {
      passes = attempt;
      const applied = { extra, detail: applyLeaks(net, leaks, guess, t).detail };
      const feed = Float64Array.from(extra);
      if (opts.extraOutflow) for (let i = 0; i < feed.length; i += 1) feed[i] += opts.extraOutflow[i] ?? 0;

      result = solveSteadyState(net, {
        demands,
        heads: fixedHeads,
        extraOutflow: feed,
        flows,
        headGuess: guess,
        symbolic: sym,
        settings: carriedSettings ?? undefined,
      });
      if (!result.converged) break;

      const wanted = applyLeaks(net, leaks, result.head, t);
      leakDetail = wanted.detail;

      let change = 0;
      let scale = 0;
      const next = new Float64Array(extra.length);
      for (let i = 0; i < extra.length; i += 1) {
        next[i] = extra[i] + relax * (wanted.extra[i] - extra[i]);
        change += Math.abs(wanted.extra[i] - extra[i]);
        scale += Math.abs(wanted.extra[i]);
      }
      leakChange = scale > 0 ? change / scale : 0;
      extra = next;
      guess = result.head;
      void applied;
      if (!leaks.length || leakChange < 1e-10) break;
    }
    if (leaks.length && leakChange >= 1e-10) {
      warnings.push({
        seconds: t,
        why:
          `The leak flow and the pressure it causes did not settle: ${leakChange.toExponential(2)} relative change ` +
          `after ${passes} passes. The leak is large enough relative to supply that the two chase each other. ` +
          'Lower leakRelaxation, or read this step as approximate.',
      });
    }

    if (!result.converged) {
      warnings.push({ seconds: t, why: result.why ?? 'the hydraulic solve did not converge' });
      break;
    }

    carriedSettings = result.settings;
    flows = result.flow;
    heads = result.head;

    const leakTotal = leakDetail.reduce((s, d) => s + d.flow, 0);
    const supply = result.balance.supply.reduce((s, x) => s + x.outflow, 0);
    const demandTotal = demands.reduce((s, d) => s + d, 0);

    times.push(t);
    results.push({
      seconds: t,
      head: result.head,
      flow: result.flow,
      pressure: result.pressure,
      demandTotal,
      leakTotal,
      supply,
      leakDetail,
      tankLevels: tanks.map((n) => ({ id: n.id, level: level[n.index] })),
      iterations: result.iterations,
      leakPasses: passes,
      leakFixedPointError: leaks.length ? leakChange : 0,
      massError: result.balance.worst,
    });

    // Integrate the tanks forward.
    const inc = net.incidence();
    for (const tank of tanks) {
      const netIn = inc[tank.index].reduce((s, { link, sign }) => s + sign * result.flow[link], 0);
      const area = TANK_AREA(tank);
      if (!(area > 0)) {
        warnings.push({ seconds: t, why: `tank ${tank.id} has no diameter, so its level cannot change` });
        continue;
      }
      let next = level[tank.index] + (netIn * step) / area;
      const min = tank.minLevel ?? 0;
      const max = tank.maxLevel ?? Infinity;
      if (next < min) {
        warnings.push({ seconds: t, why: `tank ${tank.id} would have emptied below its minimum level` });
        next = min;
      }
      if (next > max) {
        warnings.push({ seconds: t, why: `tank ${tank.id} would have overflowed` });
        next = max;
      }
      level[tank.index] = next;
    }
  }

  return {
    times,
    steps: results,
    warnings,
    stepSeconds: step,
    durationSeconds: duration,
    complete: times.length > 0 && times[times.length - 1] >= duration - 1e-9,
    summary: summarise(results),
  };
}

function summarise(steps) {
  if (!steps.length) return null;
  const supply = steps.map((s) => s.supply);
  const leak = steps.map((s) => s.leakTotal);
  const demand = steps.map((s) => s.demandTotal);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  return {
    steps: steps.length,
    supplyMeanLps: (sum(supply) / supply.length) * 1000,
    demandMeanLps: (sum(demand) / demand.length) * 1000,
    leakMeanLps: (sum(leak) / leak.length) * 1000,
    leakShare: sum(supply) > 0 ? sum(leak) / sum(supply) : 0,
    minSupplyLps: Math.min(...supply) * 1000,
    maxSupplyLps: Math.max(...supply) * 1000,
    worstMassError: Math.max(...steps.map((s) => Math.abs(s.massError))),
    maxLeakPasses: Math.max(...steps.map((s) => s.leakPasses)),
  };
}

/** A time series of one quantity at one place, which is what a sensor gives. */
export function series(run, kind, index) {
  return run.steps.map((s) => ({
    seconds: s.seconds,
    value:
      kind === 'pressure' ? s.pressure[index]
        : kind === 'head' ? s.head[index]
          : kind === 'flow' ? s.flow[index]
            : NaN,
  }));
}

/** The classic residential demand pattern: two peaks and a deep night trough. */
export function diurnalPattern(steps = 24) {
  // Shape after typical published residential curves: minimum around 03:00,
  // a morning peak near 07:00 and an evening peak near 19:00.
  const base = [
    0.42, 0.34, 0.30, 0.29, 0.32, 0.50, 0.90, 1.35, 1.48, 1.32, 1.20, 1.15,
    1.18, 1.12, 1.05, 1.05, 1.15, 1.35, 1.52, 1.45, 1.25, 1.02, 0.78, 0.55,
  ];
  if (steps === 24) return base;
  const out = [];
  for (let i = 0; i < steps; i += 1) {
    const x = (i / steps) * 24;
    const lo = Math.floor(x) % 24;
    const hi = (lo + 1) % 24;
    const f = x - Math.floor(x);
    out.push(base[lo] * (1 - f) + base[hi] * f);
  }
  return out;
}
