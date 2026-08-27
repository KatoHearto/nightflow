// Where is it?
//
// A leak lowers the pressure everywhere, but not equally. The pattern of how
// much each sensor drops is a signature of WHERE the water is leaving, and the
// sensitivity matrix is the dictionary of signatures. Localisation is then a
// matching problem: which column of that dictionary best explains the observed
// drops?
//
// For a candidate with sensitivity column S_c and observed residual r, the
// best-fitting leak size is the least-squares projection
//
//     q* = max(0, (S_c . r) / (S_c . S_c))
//
// clamped at zero because a leak cannot be negative, and the goodness of fit
// is what is left over. Candidates are ranked by that leftover.
//
// THE HONEST PART. This ranking is meaningless on its own. The residual r is
// the difference between what the sensors read and what the MODEL says they
// should read, and the model's demands are estimates. A district where more
// people than usual are watering the garden produces a residual that looks
// exactly like a leak. So no ranking from this file should be believed until
// it has been through uncertainty.js, which perturbs the demands and asks
// whether the order survives.

/** Residual: how far each sensor is from where the model says it should be. */
export function pressureResidual({ measured, modelled, sensorNodeIds, net }) {
  return sensorNodeIds.map((id, i) => {
    const n = net.node(id);
    const m = Array.isArray(measured) ? measured[i] : measured[id];
    const mod = Array.isArray(modelled) ? modelled[i] : modelled[n.index];
    return m - mod;
  });
}

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const norm = (a) => Math.sqrt(dot(a, a));

/**
 * Rank candidates by how well a single leak there explains the residual.
 *
 * @param {object} sens sensitivity matrix from sensitivity.js
 * @param {number[]} residual metres, per sensor, measured minus modelled
 */
export function rankCandidates(sens, residual, { minLeakM3s = 0 } = {}) {
  const rNorm = norm(residual);
  const rows = sens.candidates.map((id, c) => {
    const column = sens.sensors.map((_, s) => sens.matrix[s][c]);
    const cc = dot(column, column);
    if (cc < 1e-30) {
      return {
        candidate: id,
        leakM3s: 0,
        misfit: rNorm,
        explained: 0,
        cosine: 0,
        blind: true,
      };
    }
    const q = Math.max(minLeakM3s, dot(column, residual) / cc);
    const fitted = column.map((v) => v * q);
    const left = residual.map((v, i) => v - fitted[i]);
    const misfit = norm(left);
    return {
      candidate: id,
      leakM3s: q,
      misfit,
      explained: rNorm > 0 ? 1 - misfit / rNorm : 0,
      cosine: dot(column, residual) / (norm(column) * (rNorm || 1)),
      blind: false,
    };
  });

  rows.sort((a, b) => a.misfit - b.misfit);
  const best = rows[0];
  const runnerUp = rows[1];

  return {
    ranking: rows,
    best,
    residualNorm: rNorm,
    /**
     * How much better the winner is than the next one. A margin near zero
     * means the sensors cannot tell those two apart, whatever the ranking says.
     */
    margin: runnerUp ? (runnerUp.misfit - best.misfit) / Math.max(rNorm, 1e-12) : Infinity,
    why:
      rNorm < 1e-9
        ? 'The sensors read exactly what the model predicts. There is nothing here to localise.'
        : `The best single-leak explanation is ${best.candidate} at ${(best.leakM3s * 1000).toFixed(2)} l/s, ` +
          `accounting for ${(best.explained * 100).toFixed(0)} % of the residual. ` +
          (runnerUp
            ? `The next candidate is ${runnerUp.candidate}, ${((runnerUp.misfit - best.misfit) / Math.max(rNorm, 1e-12) * 100).toFixed(1)} % of the residual behind.`
            : ''),
  };
}

/**
 * Two leaks at once.
 *
 * Utilities rarely have exactly one. Fitting pairs is O(n^2) columns, which is
 * affordable for a district and not for a city, so it runs over the top slice
 * of the single-leak ranking. That restriction is a real limitation and is
 * reported, not hidden: a pair whose members both rank poorly alone will not
 * be found this way.
 */
export function rankPairs(sens, residual, { topN = 40 } = {}) {
  const single = rankCandidates(sens, residual);
  const pool = single.ranking.slice(0, Math.min(topN, single.ranking.length));
  const index = new Map(sens.candidates.map((id, i) => [id, i]));
  const rNorm = norm(residual);
  const out = [];

  for (let i = 0; i < pool.length; i += 1) {
    for (let j = i + 1; j < pool.length; j += 1) {
      const ci = index.get(pool[i].candidate);
      const cj = index.get(pool[j].candidate);
      const a = sens.sensors.map((_, s) => sens.matrix[s][ci]);
      const b = sens.sensors.map((_, s) => sens.matrix[s][cj]);

      // Two-variable non-negative least squares, solved directly.
      const aa = dot(a, a);
      const bb = dot(b, b);
      const ab = dot(a, b);
      const ar = dot(a, residual);
      const br = dot(b, residual);
      const det = aa * bb - ab * ab;
      if (Math.abs(det) < 1e-30) continue;
      let qa = (bb * ar - ab * br) / det;
      let qb = (aa * br - ab * ar) / det;
      if (qa < 0) {
        qa = 0;
        qb = Math.max(0, br / bb);
      }
      if (qb < 0) {
        qb = 0;
        qa = Math.max(0, ar / aa);
      }
      const left = residual.map((v, s) => v - a[s] * qa - b[s] * qb);
      out.push({
        candidates: [pool[i].candidate, pool[j].candidate],
        leaksM3s: [qa, qb],
        misfit: norm(left),
        explained: rNorm > 0 ? 1 - norm(left) / rNorm : 0,
      });
    }
  }

  out.sort((a, b) => a.misfit - b.misfit);
  return {
    pairs: out.slice(0, 20),
    best: out[0] ?? null,
    searchedFrom: pool.length,
    limitation:
      `Pairs were searched only among the ${pool.length} best single-leak candidates. A genuine pair whose ` +
      'members each look poor alone -- which happens when two leaks partly cancel at the sensors -- would not ' +
      'appear in this list at all.',
  };
}

/**
 * Convert a nodal ranking into a walk-order for a crew.
 *
 * The output of a localisation is not a pipe, it is an itinerary: the order in
 * which to open covers, with an estimate of how much of the residual each stop
 * would explain. Presenting a single pipe as "the answer" is how these systems
 * lose the confidence of the people who have to dig.
 */
export function searchPlan(ranking, { coverage = 0.9, maxStops = 12 } = {}) {
  const stops = [];
  let cumulative = 0;
  const total = ranking.ranking.reduce((s, r) => s + Math.max(r.explained, 0), 0) || 1;

  for (const r of ranking.ranking) {
    if (stops.length >= maxStops) break;
    if (r.explained <= 0) continue;
    cumulative += r.explained / total;
    stops.push({
      order: stops.length + 1,
      candidate: r.candidate,
      leakLps: r.leakM3s * 1000,
      explains: r.explained,
      cumulativeShare: cumulative,
    });
    if (cumulative >= coverage) break;
  }

  return {
    stops,
    why:
      stops.length === 0
        ? 'No candidate explains any part of the residual. Either there is no leak, or it is somewhere the sensors cannot see.'
        : `Visiting ${stops.length} location${stops.length === 1 ? '' : 's'} in this order covers ` +
          `${(cumulative * 100).toFixed(0)} % of the candidates weighted by how much of the signal each explains.`,
  };
}

/**
 * Every candidate that fits within the noise.
 *
 * The ranking sorts by misfit, but a misfit difference smaller than the
 * measurement noise is not a difference. This returns the set of candidates
 * that cannot be told apart from the winner given the noise -- which is the
 * honest answer to "where is it", and is usually a great deal larger than one.
 *
 * The band is the norm of a typical noise vector, sigma * sqrt(number of
 * sensors): if two candidates' misfits differ by less than that, swapping the
 * noise realisation could swap their order.
 */
export function plausibleSet(sens, residual, { noiseM = 0.02 } = {}) {
  const ranking = rankCandidates(sens, residual).ranking;
  const band = noiseM * Math.sqrt(sens.sensors.length);
  const best = ranking[0].misfit;
  const inside = ranking.filter((r) => r.misfit - best <= band);

  return {
    band,
    noiseM,
    members: inside,
    size: inside.length,
    total: sens.candidates.length,
    fraction: inside.length / sens.candidates.length,
    why:
      `With ${(noiseM * 100).toFixed(0)} cm of sensor noise, ${inside.length} of ${sens.candidates.length} candidates ` +
      `fit the measurements equally well to within ${band.toFixed(3)} m. ` +
      (inside.length === 1
        ? 'One candidate stands clear of the noise.'
        : inside.length <= 5
          ? 'The answer is that short list, not its first entry.'
          : 'That is a search area, not a location. Reporting the first row as the leak would be a claim the data does not carry.'),
  };
}
