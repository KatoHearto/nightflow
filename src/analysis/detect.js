// When did it start?
//
// Localisation answers "where". This answers "when", and it is the question
// that actually saves water, because a leak found on day two costs a fraction
// of the same leak found on day ninety. The industry term is awareness time,
// and it dominates the total volume lost far more than repair speed does.
//
// The signal is the inlet flow of a district, and it has three parts:
//   * a daily cycle, which is people
//   * a weekly cycle, which is also people
//   * a slow drift, which is pipes
//
// A burst is a STEP in the third part. So the detector removes the first two
// -- by comparing each hour with the same hour on previous days rather than
// with the hour before -- and then looks for a step in what is left.
//
// CUSUM is used rather than a threshold because the thing that matters is a
// small persistent shift, not a big transient one. A threshold catches the
// burst that everyone would have noticed anyway; CUSUM catches the 2 l/s that
// runs for a month.

/** Split a series into the same-hour-of-day groups a week apart. */
export function seasonalBaseline(series, { periodSeconds = 86400, historyPeriods = 7 } = {}) {
  const byPhase = new Map();
  for (const s of series) {
    const phase = Math.round((s.seconds % periodSeconds) / 60);
    if (!byPhase.has(phase)) byPhase.set(phase, []);
    byPhase.get(phase).push(s);
  }

  return series.map((s, i) => {
    const phase = Math.round((s.seconds % periodSeconds) / 60);
    const group = byPhase.get(phase) ?? [];
    const history = group.filter((g) => g.seconds < s.seconds).slice(-historyPeriods);
    if (history.length < 2) return { ...s, baseline: null, deviation: null, index: i };
    const values = history.map((g) => g.value);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(values.length - 1, 1));
    return { ...s, baseline: mean, sd, deviation: s.value - mean, index: i };
  });
}

/**
 * Two-sided CUSUM on the deviations.
 *
 * k is the slack, in units of the noise: shifts smaller than k are ignored.
 * h is the decision threshold. Both are in standard deviations, which is what
 * makes the tuning transferable between districts of different sizes.
 */
export function cusum(deviations, { k = 0.5, h = 5, sd = null } = {}) {
  const clean = deviations.filter((d) => d.deviation != null);
  if (clean.length < 4) {
    return { ok: false, why: 'not enough history to form a baseline; at least two full periods are needed' };
  }
  const scale =
    sd ?? Math.sqrt(clean.reduce((a, d) => a + d.deviation ** 2, 0) / clean.length) ?? 1;
  if (!(scale > 0)) return { ok: false, why: 'the deviations have no spread, so no shift can be detected' };

  let hi = 0;
  let lo = 0;
  const trail = [];
  let alarm = null;

  for (const d of clean) {
    const z = d.deviation / scale;
    hi = Math.max(0, hi + z - k);
    lo = Math.min(0, lo + z + k);
    trail.push({ seconds: d.seconds, z, hi, lo });
    if (alarm === null && hi > h) alarm = { seconds: d.seconds, direction: 'up', statistic: hi };
    if (alarm === null && -lo > h) alarm = { seconds: d.seconds, direction: 'down', statistic: -lo };
  }

  // Where did the shift actually begin? The change point is where the
  // accumulator last sat at zero before the alarm -- reporting the alarm time
  // as the start time overstates the awareness delay.
  let onset = null;
  if (alarm) {
    for (let i = trail.length - 1; i >= 0; i -= 1) {
      if (trail[i].seconds > alarm.seconds) continue;
      if ((alarm.direction === 'up' && trail[i].hi === 0) || (alarm.direction === 'down' && trail[i].lo === 0)) {
        onset = trail[i].seconds;
        break;
      }
    }
  }

  return {
    ok: true,
    alarm,
    onsetSeconds: onset,
    awarenessDelaySeconds: alarm && onset != null ? alarm.seconds - onset : null,
    scale,
    k,
    h,
    trail,
    why: alarm
      ? `A ${alarm.direction === 'up' ? 'rise' : 'fall'} was declared at ${(alarm.seconds / 3600).toFixed(1)} h. ` +
        (onset != null
          ? `The accumulator started climbing at ${(onset / 3600).toFixed(1)} h, so the shift began about ` +
            `${(((alarm.seconds - onset) / 3600)).toFixed(1)} hours before anyone could have known.`
          : 'No clean starting point was found, so the onset is unknown.')
      : `No shift larger than ${k} standard deviations persisted long enough to reach the threshold of ${h}. ` +
        'That is not the same as no leak: a leak that grew slowly enough is absorbed into the baseline it updates.',
  };
}

/**
 * The whole detection chain on an inlet flow series.
 *
 * Returns the estimated size of the step as well as when it happened, because
 * an operator needs to know whether the thing that changed is worth a van.
 */
export function detectStep(series, opts = {}) {
  const dev = seasonalBaseline(series, opts);
  const c = cusum(dev, opts);
  if (!c.ok) return c;

  let stepM3s = null;
  if (c.alarm && c.onsetSeconds != null) {
    const before = dev.filter((d) => d.deviation != null && d.seconds < c.onsetSeconds);
    const after = dev.filter((d) => d.deviation != null && d.seconds >= c.alarm.seconds);
    if (before.length && after.length) {
      const mean = (a) => a.reduce((s, x) => s + x.value, 0) / a.length;
      stepM3s = mean(after) - mean(before);
    }
  }

  return {
    ...c,
    deviations: dev,
    stepM3s,
    stepLps: stepM3s == null ? null : stepM3s * 1000,
    caveat:
      'A seasonal baseline built from recent history ABSORBS a leak that grows slowly. This detector finds steps. ' +
      'Background leakage that creeps up over a year is invisible to it, and is what the night-flow trend is for.',
  };
}

/**
 * The night-flow trend, which catches what the step detector cannot.
 *
 * One number per day -- the minimum night flow -- fitted with a straight line.
 * A rising trend is leakage growing; the slope in litres per second per month
 * is the number that decides whether a district needs a survey.
 */
export function nightFlowTrend(dailyMnf) {
  const points = dailyMnf.filter((d) => Number.isFinite(d.value));
  if (points.length < 3) return { ok: false, why: 'at least three nights are needed for a trend' };

  const n = points.length;
  const meanX = points.reduce((s, p) => s + p.seconds, 0) / n;
  const meanY = points.reduce((s, p) => s + p.value, 0) / n;
  const sxx = points.reduce((s, p) => s + (p.seconds - meanX) ** 2, 0);
  const sxy = points.reduce((s, p) => s + (p.seconds - meanX) * (p.value - meanY), 0);
  if (sxx === 0) return { ok: false, why: 'all the nights are at the same time' };

  const slope = sxy / sxx; // m3/s per second
  const intercept = meanY - slope * meanX;
  const residuals = points.map((p) => p.value - (intercept + slope * p.seconds));
  const rss = residuals.reduce((s, r) => s + r * r, 0);
  const tss = points.reduce((s, p) => s + (p.value - meanY) ** 2, 0);
  const se = Math.sqrt(rss / Math.max(n - 2, 1) / sxx);

  const perMonth = slope * 86400 * 30;
  return {
    ok: true,
    slopeLpsPerMonth: perMonth * 1000,
    r2: tss > 0 ? 1 - rss / tss : 0,
    standardError: se,
    significant: Math.abs(slope) > 2 * se,
    nights: n,
    why:
      `The night flow is moving by ${(perMonth * 1000).toFixed(2)} l/s per month over ${n} nights ` +
      `(R2 = ${(tss > 0 ? 1 - rss / tss : 0).toFixed(2)}). ` +
      (Math.abs(slope) > 2 * se
        ? 'That is larger than twice its own standard error, so it is a trend rather than a run of weather.'
        : 'That is within twice its own standard error, so it is not distinguishable from noise yet.'),
  };
}
