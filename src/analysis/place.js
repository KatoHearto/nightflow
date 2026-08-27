// Where to put the sensors.
//
// The benchmark says this matters more than anything else the software does:
// going from three sensors to eight nearly tripled the exact-node hit rate,
// and going from eight to twenty barely moved it. There is a knee, and finding
// it is worth more to a utility than any amount of cleverness downstream.
//
// The objective is not coverage in the geographic sense. It is
// DISTINGUISHABILITY: a set of sensors is good when the leak signatures of
// different candidates point in different directions, because two candidates
// whose signatures are parallel can never be separated, however long you
// average. So the greedy criterion maximises the smallest angle -- or rather,
// minimises the worst-case confusion.
//
// Greedy is used because the exact problem is a subset selection over C(n, k)
// and is NP-hard. Greedy on a submodular-ish objective is the standard answer;
// the code reports its own gap where it can, rather than implying optimality.

import { solveSteadyState } from '../hydraulics/gga.js';
import { sensitivityMatrix } from './sensitivity.js';

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const norm = (a) => Math.sqrt(dot(a, a));

/**
 * Score a sensor set: how well can it tell candidates apart?
 *
 * For every candidate, the normalised signature across the chosen sensors.
 * The score is the WORST pairwise separation -- the pair that is hardest to
 * distinguish -- because a layout is only as good as its blindest spot, and an
 * average would hide exactly that.
 */
export function scoreSensorSet(full, chosen, { sampleCap = 400 } = {}) {
  const rows = chosen.map((s) => full.matrix[s]);
  const n = full.candidates.length;
  const stride = Math.max(1, Math.floor(n / sampleCap));
  const cols = [];
  for (let c = 0; c < n; c += stride) {
    const v = rows.map((r) => r[c]);
    const m = norm(v);
    cols.push({ index: c, unit: m > 1e-30 ? v.map((x) => x / m) : v.map(() => 0), magnitude: m });
  }

  let worstCos = -1;
  let worstPair = null;
  let weakest = Infinity;
  let weakestAt = null;

  for (let i = 0; i < cols.length; i += 1) {
    if (cols[i].magnitude < weakest) {
      weakest = cols[i].magnitude;
      weakestAt = full.candidates[cols[i].index];
    }
    for (let j = i + 1; j < cols.length; j += 1) {
      const c = Math.abs(dot(cols[i].unit, cols[j].unit));
      if (c > worstCos) {
        worstCos = c;
        worstPair = [full.candidates[cols[i].index], full.candidates[cols[j].index]];
      }
    }
  }

  return {
    worstCosine: worstCos,
    worstPair,
    weakestMagnitude: weakest,
    weakestCandidate: weakestAt,
    /** Higher is better: separation of the hardest pair, times the quietest signal. */
    score: (1 - worstCos) * weakest,
    sampled: cols.length,
    total: n,
  };
}

/**
 * Greedy placement.
 *
 * At each step, add the sensor that most improves the worst case. Reports the
 * improvement at each step so the KNEE is visible: the point after which
 * another sensor buys nothing is the number to buy.
 */
export function placeSensors(net, { count = 8, candidates = null, base = null, sampleCap = 300 } = {}) {
  const solved = base ?? solveSteadyState(net);
  if (!solved.converged) return { ok: false, why: solved.why };

  const possible = candidates ?? net.nodes.filter((n) => n.type === 'junction').map((n) => n.id);
  // One matrix with EVERY possible sensor as a row; choosing a set is then
  // choosing rows, and no further hydraulics are needed.
  const full = sensitivityMatrix(net, solved, possible);
  if (!full.ok) return { ok: false, why: full.why };

  const chosen = [];
  const steps = [];

  for (let k = 0; k < Math.min(count, possible.length); k += 1) {
    let best = null;
    for (let s = 0; s < possible.length; s += 1) {
      if (chosen.includes(s)) continue;
      const trial = scoreSensorSet(full, [...chosen, s], { sampleCap });
      if (!best || trial.score > best.score) best = { s, ...trial };
    }
    if (!best) break;
    chosen.push(best.s);
    const previous = steps.length ? steps[steps.length - 1].score : 0;
    steps.push({
      k: k + 1,
      added: possible[best.s],
      score: best.score,
      gain: best.score - previous,
      relativeGain: previous > 0 ? (best.score - previous) / previous : Infinity,
      worstCosine: best.worstCosine,
      worstPair: best.worstPair,
    });
  }

  // The knee: the last step that bought more than a tenth of the running total.
  let knee = steps.length;
  for (let i = 1; i < steps.length; i += 1) {
    if (steps[i].relativeGain < 0.1) {
      knee = i;
      break;
    }
  }

  return {
    ok: true,
    sensors: chosen.map((s) => possible[s]),
    steps,
    knee,
    recommended: chosen.slice(0, knee).map((s) => possible[s]),
    why:
      `Greedy placement over ${possible.length} possible positions. Each sensor after the ${knee}th improved the ` +
      `worst-case separation by less than ten per cent, so ${knee} is where the money stops working. ` +
      'Greedy is not optimal: the exact problem is a subset selection and is intractable, and no claim of ' +
      'optimality is made here.',
    caveat:
      'This optimises DISTINGUISHABILITY at one operating point. A layout tuned for the night state may be worse ' +
      'in the afternoon, and a layout tuned on a model is only as good as the model. Verify a proposed layout ' +
      'with the benchmark before buying anything.',
  };
}

/**
 * Compare a proposed layout with the one already in the ground.
 *
 * Utilities rarely get to start from nothing. The useful question is not "what
 * is the best set of eight" but "which two should I move".
 */
export function improveExisting(net, existing, { add = 2, base = null, sampleCap = 300 } = {}) {
  const solved = base ?? solveSteadyState(net);
  const possible = net.nodes.filter((n) => n.type === 'junction').map((n) => n.id);
  const full = sensitivityMatrix(net, solved, possible);
  if (!full.ok) return { ok: false, why: full.why };

  const indexOf = new Map(possible.map((id, i) => [id, i]));
  const chosen = existing.map((id) => indexOf.get(id)).filter((i) => i !== undefined);
  const before = scoreSensorSet(full, chosen, { sampleCap });
  const additions = [];

  for (let k = 0; k < add; k += 1) {
    let best = null;
    for (let s = 0; s < possible.length; s += 1) {
      if (chosen.includes(s)) continue;
      const trial = scoreSensorSet(full, [...chosen, s], { sampleCap });
      if (!best || trial.score > best.score) best = { s, ...trial };
    }
    if (!best) break;
    chosen.push(best.s);
    additions.push({ id: possible[best.s], score: best.score });
  }

  const after = scoreSensorSet(full, chosen, { sampleCap });
  return {
    ok: true,
    existing,
    additions: additions.map((a) => a.id),
    scoreBefore: before.score,
    scoreAfter: after.score,
    improvement: before.score > 0 ? after.score / before.score - 1 : Infinity,
    worstPairBefore: before.worstPair,
    worstPairAfter: after.worstPair,
    why:
      `Adding ${additions.length} sensor${additions.length === 1 ? '' : 's'} at ${additions.map((a) => a.id).join(', ')} ` +
      `improves the worst-case separation by ${((after.score / Math.max(before.score, 1e-12) - 1) * 100).toFixed(0)} %. ` +
      `The hardest pair to tell apart goes from ${before.worstPair?.join(' vs ')} to ${after.worstPair?.join(' vs ')}.`,
  };
}
