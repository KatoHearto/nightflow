// Does the answer survive being wrong about the demand?
//
// This is the file the rest of the system exists to serve.
//
// A localisation compares what the sensors read with what the model says they
// should read. The model's demands are estimates -- somebody's allocation of a
// district's billed consumption across its nodes, scaled by a pattern that was
// fitted to a different week. The true demand at 03:00 on a given Tuesday is
// not known to better than tens of per cent at the node level.
//
// So the residual that localisation treats as "the leak signal" contains an
// unknown amount of "people used water differently today". If the ranking
// flips when the demands are nudged by their own uncertainty, then the ranking
// was sorting noise, and saying so is the single most useful thing this
// program can do.
//
// THE CHEAP TRICK THAT MAKES IT AFFORDABLE. Perturbing demands and re-solving
// the network is one full hydraulic solve per draw. But the same inverse that
// gives the leak sensitivity gives the demand sensitivity, because they are
// the same derivative: an extra outflow and an extra demand are the same
// thing to the mass balance. So a thousand draws cost a thousand matrix-vector
// products, not a thousand simulations.

import { rankCandidates, plausibleSet } from './localise.js';

/** A deterministic normal generator, so a run can be reproduced exactly. */
function gaussian(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s >>> 8) / 16777216;
  };
  return () => {
    const u = Math.max(next(), 1e-12);
    const v = next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

/**
 * Perturb the demands, propagate to the sensors, re-rank, and count.
 *
 * @param {object} sensAll sensitivity of every sensor to every JUNCTION, which
 *        is the same matrix used for leaks -- build it with
 *        candidateNodeIds = all junctions.
 * @param {object} sensCandidates sensitivity to the leak candidates.
 * @param {number[]} residual the measured minus modelled pressures.
 * @param {number[]} baseDemands per junction, in the order of sensAll.candidates
 */
export function demandStressTest({
  sensAll,
  sensCandidates,
  residual,
  baseDemands,
  relativeSigma = 0.15,
  absoluteSigmaM3s = 0,
  draws = 500,
  seed = 20260828,
  confidence = 0.9,
  sensorNoiseM = 0.02,
}) {
  const base = rankCandidates(sensCandidates, residual);
  const target = base.best.candidate;
  const randn = gaussian(seed);

  const nJ = sensAll.candidates.length;
  const nS = sensAll.sensors.length;
  const counts = new Map();
  const ranks = [];
  const leakSizes = [];
  let topUnchanged = 0;

  for (let d = 0; d < draws; d += 1) {
    // A draw of "what the demands might really have been".
    const delta = new Float64Array(nJ);
    for (let j = 0; j < nJ; j += 1) {
      const sigma = relativeSigma * Math.abs(baseDemands[j] ?? 0) + absoluteSigmaM3s;
      delta[j] = sigma * randn();
    }

    // The pressure the sensors would have read under those demands. Extra
    // demand and extra leak are the same thing to the mass balance, so the
    // leak sensitivity matrix propagates both.
    const shifted = residual.slice();
    for (let s = 0; s < nS; s += 1) {
      let acc = 0;
      for (let j = 0; j < nJ; j += 1) acc += sensAll.matrix[s][j] * delta[j];
      // The model would have predicted a different pressure, so the residual
      // moves by the opposite of that.
      shifted[s] -= acc;
    }

    const r = rankCandidates(sensCandidates, shifted);
    counts.set(r.best.candidate, (counts.get(r.best.candidate) ?? 0) + 1);
    leakSizes.push(r.best.leakM3s);
    if (r.best.candidate === target) topUnchanged += 1;
    ranks.push(r.ranking.findIndex((x) => x.candidate === target) + 1);
  }

  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const set = [];
  let covered = 0;
  for (const [id, n] of ordered) {
    set.push({ candidate: id, share: n / draws });
    covered += n / draws;
    if (covered >= confidence) break;
  }

  const sortedRanks = ranks.slice().sort((a, b) => a - b);
  const medianRank = sortedRanks[Math.floor(sortedRanks.length / 2)];
  const rank90 = sortedRanks[Math.floor(sortedRanks.length * 0.9)];
  const sortedLeaks = leakSizes.slice().sort((a, b) => a - b);

  const stability = topUnchanged / draws;
  const plausible = plausibleSet(sensCandidates, residual, { noiseM: sensorNoiseM });
  const verdict = classify(stability, set.length, sensCandidates.candidates.length, {
    plausibleSize: plausible.size,
    margin: base.margin,
  });

  return {
    unperturbedBest: target,
    draws,
    relativeSigma,
    stability,
    confidenceSet: set,
    confidence,
    medianRankOfUnperturbedBest: medianRank,
    rank90OfUnperturbedBest: rank90,
    leakSizeM3s: {
      p05: sortedLeaks[Math.floor(draws * 0.05)],
      median: sortedLeaks[Math.floor(draws * 0.5)],
      p95: sortedLeaks[Math.floor(draws * 0.95)],
    },
    verdict: verdict.id,
    survives: verdict.survives,
    margin: base.margin,
    plausibleSet: plausible,
    stabilityIsNotCorrectness:
      'This stability figure says the answer does not MOVE when the demands are nudged. It does not say the ' +
      'answer is right. A ranking that is consistently one node off is perfectly stable, and that is the ' +
      'failure this program was measured making. Read it beside the plausible set and the benchmark accuracy.',
    why:
      `With demands uncertain by ${(relativeSigma * 100).toFixed(0)} %, the top candidate stayed ${target} in ` +
      `${(stability * 100).toFixed(0)} % of ${draws} draws. Covering ${(confidence * 100).toFixed(0)} % of the draws ` +
      `takes ${set.length} candidate${set.length === 1 ? '' : 's'} out of ${sensCandidates.candidates.length}. ` +
      verdict.why,
  };
}

/**
 * The verdict.
 *
 * The first version of this function looked only at STABILITY -- whether
 * perturbing the demands changed the top candidate -- and it was wrong in the
 * most dangerous available way. Measured on a synthetic town with the leak
 * planted at a known node, the ranking put the neighbouring node first and the
 * stress test called it "localised" with 100 % stability over four hundred
 * draws. Both were true. A biased estimate does not move.
 *
 * So stability is necessary and nowhere near sufficient, and the verdict now
 * requires three things: the answer must be stable, it must be clear of the
 * NOISE BAND (candidates whose misfit differs by less than the sensor noise
 * are not distinguishable at all), and it must win by a MARGIN. Any of the
 * three failing turns a location into a search area, which is what the
 * benchmark in evaluate.js says the method usually produces.
 */
function classify(stability, setSize, total, { plausibleSize = null, margin = null } = {}) {
  const clear = plausibleSize == null ? setSize : Math.max(setSize, plausibleSize);
  const decisive = margin == null || margin >= 0.05;

  if (stability >= 0.8 && clear <= 3 && decisive) {
    return {
      id: 'localised',
      survives: true,
      why:
        'The answer is stable under demand uncertainty, stands clear of the sensor noise, and wins by a margin. ' +
        'It is worth sending a crew to the first entry.',
    };
  }
  if (stability >= 0.8 && clear <= 3 && !decisive) {
    return {
      id: 'tied',
      survives: true,
      why:
        `The top candidate is stable, but it beats the next one by only ${(margin * 100).toFixed(1)} % of the residual. ` +
        'A stable estimate can be a consistently wrong one -- this is the case where the ranking has picked a ' +
        'neighbour. Treat the first few entries as one location.',
    };
  }
  if (stability >= 0.5 || clear <= Math.max(5, total * 0.05)) {
    return {
      id: 'narrowed',
      survives: true,
      why:
        'The search area is genuinely smaller than the district, but it is an area. Treat the set as the ' +
        'itinerary, never the first entry as the answer.',
    };
  }
  return {
    id: 'not-localised',
    survives: false,
    why:
      'The ranking does not survive ordinary demand variation. Whatever the first row says, this is a sorted list ' +
      'of noise. More sensors, a longer averaging window, or a night-time measurement would help; reading the top ' +
      'row would not.',
  };
}

/**
 * How large a leak has to be before it can be seen at all.
 *
 * Given the sensor noise, the smallest leak at each candidate whose signature
 * rises above it. This is the answer to "why did we not find it sooner", and
 * it is a property of the sensor layout rather than of the crew.
 */
export function detectionThreshold(sens, { noiseM = 0.05, snr = 3 } = {}) {
  const rows = sens.candidates.map((id, c) => {
    const column = sens.sensors.map((_, s) => sens.matrix[s][c]);
    const magnitude = Math.sqrt(column.reduce((a, x) => a + x * x, 0));
    const minLeak = magnitude > 1e-30 ? (snr * noiseM * Math.sqrt(sens.sensors.length)) / magnitude : Infinity;
    return { candidate: id, minimumDetectableM3s: minLeak, minimumDetectableLps: minLeak * 1000 };
  });
  rows.sort((a, b) => a.minimumDetectableM3s - b.minimumDetectableM3s);

  const finite = rows.filter((r) => Number.isFinite(r.minimumDetectableM3s));
  const median = finite.length ? finite[Math.floor(finite.length / 2)].minimumDetectableLps : NaN;

  return {
    rows,
    bestPlace: rows[0],
    worstPlace: rows[rows.length - 1],
    medianLps: median,
    noiseM,
    snr,
    why:
      `With ${noiseM * 100} cm of sensor noise and a signal-to-noise requirement of ${snr}, the median candidate ` +
      `needs a leak of ${median?.toFixed(2)} l/s before it can be seen at all. Anything smaller is invisible to ` +
      'this layout no matter how the data are processed.',
  };
}

/**
 * Sensor noise, separately from demand uncertainty.
 *
 * Demand uncertainty is structured -- it moves whole neighbourhoods together.
 * Instrument noise is not. They break a localisation in different ways and
 * mixing them into one number hides which one is the problem.
 */
export function noiseStressTest({ sensCandidates, residual, noiseM = 0.05, draws = 500, seed = 7 }) {
  const base = rankCandidates(sensCandidates, residual);
  const target = base.best.candidate;
  const randn = gaussian(seed);
  let unchanged = 0;
  const counts = new Map();

  for (let d = 0; d < draws; d += 1) {
    const shifted = residual.map((v) => v + noiseM * randn());
    const r = rankCandidates(sensCandidates, shifted);
    if (r.best.candidate === target) unchanged += 1;
    counts.set(r.best.candidate, (counts.get(r.best.candidate) ?? 0) + 1);
  }

  return {
    stability: unchanged / draws,
    distinct: counts.size,
    noiseM,
    draws,
    why:
      `Instrument noise alone of ${(noiseM * 100).toFixed(0)} cm moved the top candidate in ` +
      `${(100 - (unchanged / draws) * 100).toFixed(0)} % of draws, across ${counts.size} different locations. ` +
      'Compare this with the demand stress test: if the demand figure is much worse, better sensors will not help.',
  };
}
