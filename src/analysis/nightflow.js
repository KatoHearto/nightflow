// The night, and what it tells you.
//
// Between two and four in the morning almost nobody uses water. Whatever is
// still flowing into a district then is mostly running into the ground. That
// single observation is how the industry has quantified leakage for forty
// years, and it needs one meter rather than a model.
//
// It has three parts, and skipping any of them is how a night-flow figure ends
// up wrong:
//
//   1. the MINIMUM NIGHT FLOW, read off the inlet meter
//   2. minus LEGITIMATE NIGHT USE, because some people really are awake, and
//      a bakery or a hospital never stops
//   3. times the NIGHT-DAY FACTOR, because pressure is highest at night, so
//      the leak is running at its fastest exactly when it is measured -- and
//      that factor depends on the FAVAD exponent, which is why N1 keeps
//      turning up
//
// A tool that reports step one as "the leakage" overstates it by the second
// term and understates the daily total by the third.

import { N1 } from '../leak/models.js';

/**
 * Minimum night flow: the lowest sustained inlet flow in the night window.
 *
 * Sustained, not instantaneous. A single low sample is noise; the standard
 * practice is the lowest average over a window of about an hour, and the
 * function returns both so the difference is visible.
 */
export function minimumNightFlow(series, { fromHour = 2, toHour = 4, windowSeconds = 3600 } = {}) {
  const night = series.filter((s) => {
    const h = (s.seconds / 3600) % 24;
    return h >= fromHour && h < toHour;
  });
  if (!night.length) {
    return { ok: false, why: `no samples between ${fromHour}:00 and ${toHour}:00` };
  }

  const instantaneous = night.reduce((a, b) => (a.value <= b.value ? a : b));

  // Rolling mean over the window.
  //
  // A window has to be FULL to count. The first version of this accepted a
  // window containing a single reading, which meant that one bad sample --
  // exactly the thing a sustained average exists to reject -- became the
  // minimum night flow. The window must hold at least half the readings that
  // its length can contain at this series' own sampling interval.
  const gaps = night.slice(1).map((s, i) => s.seconds - night[i].seconds).filter((g) => g > 0).sort((a, b) => a - b);
  const interval = gaps.length ? gaps[Math.floor(gaps.length / 2)] : windowSeconds;
  const required = Math.max(2, Math.ceil((windowSeconds / interval) * 0.5));

  let best = null;
  let rejected = 0;
  for (let i = 0; i < night.length; i += 1) {
    const window = night.filter(
      (s) => s.seconds >= night[i].seconds && s.seconds < night[i].seconds + windowSeconds,
    );
    if (window.length < required) {
      rejected += 1;
      continue;
    }
    const mean = window.reduce((s, x) => s + x.value, 0) / window.length;
    if (!best || mean < best.mean) best = { mean, from: night[i].seconds, samples: window.length };
  }

  return {
    ok: true,
    mnf: best ? best.mean : instantaneous.value,
    mnfInstantaneous: instantaneous.value,
    atSeconds: best ? best.from : instantaneous.seconds,
    windowSeconds,
    samples: night.length,
    windowsRejected: rejected,
    samplesRequiredPerWindow: required,
    why:
      `The lowest ${Math.round(windowSeconds / 60)}-minute average inflow between ${fromHour}:00 and ${toHour}:00 ` +
      `was ${(best ? best.mean : instantaneous.value * 1000).toFixed(2)} in the units supplied. ` +
      'The single lowest sample is reported separately because a dip of one reading is a meter, not a district.' +
      (rejected
        ? ` ${rejected} window${rejected === 1 ? '' : 's'} were rejected for holding fewer than ${required} readings.`
        : ''),
  };
}

/**
 * Legitimate night use.
 *
 * The household figure is the one people argue about. UK practice has long
 * used about 1.7 litres per property per hour at night, on the basis that
 * roughly 6 % of households use about 10 litres in the hour. It is an average
 * over a large sample and it is wrong for any individual district; the
 * function carries the assumption rather than hiding it.
 */
export function legitimateNightUse({
  properties = 0,
  litresPerPropertyPerHour = 1.7,
  nonHouseholdM3s = 0,
} = {}) {
  const household = (properties * litresPerPropertyPerHour) / 1000 / 3600;
  return {
    householdM3s: household,
    nonHouseholdM3s,
    totalM3s: household + nonHouseholdM3s,
    assumption:
      `${litresPerPropertyPerHour} litres per property per hour across ${properties} properties. ` +
      'This is a large-sample average. In a district with a laundry, a hospital or a leaking supply pipe on a ' +
      'customer site, it is the number most likely to be wrong, and it enters the answer by subtraction.',
  };
}

/**
 * Night-day factor.
 *
 * Leakage follows pressure as Q = C h^N1, and pressure is highest at night.
 * So a leak measured at 03:00 is running faster than its daily average, and
 * multiplying the night flow by 24 overstates the day. The factor is the sum
 * over the day of (P_t / P_night)^N1, in hours.
 *
 * With N1 = 1.15 and a typical pressure swing the factor lands well below 24,
 * which is exactly the correction people forget.
 */
export function nightDayFactor(pressureSeries, { n1 = N1.typical, nightSeconds = null } = {}) {
  if (!pressureSeries.length) return { ok: false, why: 'no pressure series supplied' };
  const positive = pressureSeries.filter((s) => s.value > 0);
  if (!positive.length) return { ok: false, why: 'every pressure sample was zero or negative' };

  const night = nightSeconds != null
    ? positive.find((s) => s.seconds === nightSeconds) ?? positive.reduce((a, b) => (a.value >= b.value ? a : b))
    : positive.reduce((a, b) => (a.value >= b.value ? a : b));

  const stepHours = positive.length > 1 ? (positive[1].seconds - positive[0].seconds) / 3600 : 1;
  const ndf = positive.reduce((s, x) => s + (x.value / night.value) ** n1 * stepHours, 0);

  return {
    ok: true,
    ndf,
    n1,
    referencePressure: night.value,
    referenceSeconds: night.seconds,
    hoursCovered: positive.length * stepHours,
    why:
      `Pressure peaks at ${night.value.toFixed(1)} m at ${(night.seconds / 3600).toFixed(0)}:00. ` +
      `With N1 = ${n1}, a leak running at that pressure for an hour is worth ${(24 / ndf).toFixed(2)} times an average hour, ` +
      `so the night flow converts to a day with a factor of ${ndf.toFixed(2)} rather than 24.`,
  };
}

/** The whole night-flow calculation, with every assumption attached to its number. */
export function nightFlowAnalysis({
  inletSeries,
  pressureSeries = null,
  properties = 0,
  litresPerPropertyPerHour = 1.7,
  nonHouseholdM3s = 0,
  n1 = N1.typical,
  fromHour = 2,
  toHour = 4,
}) {
  const mnf = minimumNightFlow(inletSeries, { fromHour, toHour });
  if (!mnf.ok) return { ok: false, why: mnf.why };

  const legit = legitimateNightUse({ properties, litresPerPropertyPerHour, nonHouseholdM3s });
  const netNight = mnf.mnf - legit.totalM3s;

  const ndf = pressureSeries ? nightDayFactor(pressureSeries, { n1, nightSeconds: mnf.atSeconds }) : null;
  const dailyLeakage = ndf?.ok ? netNight * ndf.ndf * 3600 : netNight * 86400;

  const share = legit.totalM3s / Math.max(mnf.mnf, 1e-12);

  return {
    ok: true,
    mnfM3s: mnf.mnf,
    mnfAtSeconds: mnf.atSeconds,
    legitimateM3s: legit.totalM3s,
    netNightFlowM3s: netNight,
    negativeNetNight: netNight < 0,
    nightDayFactor: ndf?.ok ? ndf.ndf : null,
    dailyLeakageM3: dailyLeakage,
    dailyLeakageLps: dailyLeakage / 86400 * 1000,
    assumptions: [legit.assumption, ndf?.why].filter(Boolean),
    caveat:
      netNight < 0
        ? 'The assumed legitimate night use is larger than the measured night flow, which means the assumption is ' +
          'wrong for this district, or the meter is. No leakage figure should be taken from this.'
        : share > 0.5
          ? `Legitimate night use accounts for ${(share * 100).toFixed(0)} % of the measured night flow. ` +
            'The leakage figure is then mostly a statement about the assumed night use, not about the district. ' +
            'Measure the night use before believing the leakage.'
          : ndf?.ok
            ? null
            : 'No pressure series was supplied, so the night flow was multiplied by 24 hours. That ignores the ' +
              'fact that pressure -- and therefore the leak -- is highest at night, and overstates the daily total.',
  };
}

/**
 * The IWA water balance.
 *
 * The standard table. Its value is not arithmetic, it is that it forces
 * apparent losses (meter error, theft) to be separated from real losses (water
 * in the ground), because the two need completely different responses and are
 * routinely added together.
 */
export function waterBalance({
  systemInputM3,
  billedMeteredM3 = 0,
  billedUnmeteredM3 = 0,
  unbilledMeteredM3 = 0,
  unbilledUnmeteredM3 = 0,
  unauthorisedM3 = 0,
  meteringErrorM3 = 0,
}) {
  const billedAuthorised = billedMeteredM3 + billedUnmeteredM3;
  const unbilledAuthorised = unbilledMeteredM3 + unbilledUnmeteredM3;
  const authorised = billedAuthorised + unbilledAuthorised;
  const losses = systemInputM3 - authorised;
  const apparent = unauthorisedM3 + meteringErrorM3;
  const real = losses - apparent;
  const nrw = systemInputM3 - billedAuthorised;

  return {
    systemInputM3,
    authorisedM3: authorised,
    billedAuthorisedM3: billedAuthorised,
    unbilledAuthorisedM3: unbilledAuthorised,
    waterLossesM3: losses,
    apparentLossesM3: apparent,
    realLossesM3: real,
    nonRevenueWaterM3: nrw,
    nrwShare: systemInputM3 > 0 ? nrw / systemInputM3 : NaN,
    realLossShare: systemInputM3 > 0 ? real / systemInputM3 : NaN,
    consistent: real >= -1e-9,
    why:
      real < 0
        ? 'The apparent losses claimed are larger than the total losses, so the balance does not close. ' +
          'Usually the metering error estimate is too large or the system input meter is under-reading.'
        : `Non-revenue water is ${((nrw / systemInputM3) * 100).toFixed(1)} % of system input, of which ` +
          `${((real / Math.max(losses, 1e-9)) * 100).toFixed(0)} % is water in the ground and the rest is ` +
          'water that was delivered but not paid for. Only the first can be found with a pressure sensor.',
  };
}

/**
 * Infrastructure Leakage Index: real losses divided by the unavoidable
 * minimum for a network of that size at that pressure.
 *
 * The point of it is comparability. Litres per connection per day says nothing
 * without knowing the pressure and the length of main; ILI is dimensionless
 * and a value of 1 means a network is already at the technical minimum.
 *
 * UARL = (18 Lm + 0.8 Nc + 25 Lp) P litres per day, the IWA formula.
 */
export function infrastructureLeakageIndex({
  realLossesM3PerDay,
  mainsLengthKm,
  connections,
  privatePipeLengthKm = 0,
  averagePressureM,
}) {
  const uarlLitresPerDay =
    (18 * mainsLengthKm + 0.8 * connections + 25 * privatePipeLengthKm) * averagePressureM;
  const carlLitresPerDay = realLossesM3PerDay * 1000;
  const ili = uarlLitresPerDay > 0 ? carlLitresPerDay / uarlLitresPerDay : NaN;

  return {
    ili,
    uarlM3PerDay: uarlLitresPerDay / 1000,
    carlM3PerDay: realLossesM3PerDay,
    band:
      ili < 1 ? 'below the theoretical minimum, which means an input is wrong'
        : ili < 2 ? 'already close to the technical minimum for this network'
          : ili < 4 ? 'ordinary for a well-run system'
            : ili < 8 ? 'poor: there is a lot to find'
              : 'very poor: leakage dominates the water balance',
    caveat:
      ili < 1
        ? 'An ILI below 1 is not an achievement. It means the real-loss figure, the pressure, or the connection ' +
          'count is wrong, because the formula describes losses that are unavoidable.'
        : 'The unavoidable-loss formula was fitted to well-managed systems and is least reliable for very small ' +
          'districts and for systems below about 25 m of pressure.',
  };
}
