// How much pressure a pipe eats, and how fast that changes with flow.
//
// Everything downstream is Newton's method on these two numbers. The headloss
// gives the residual; the gradient gives the step. Get the gradient wrong and
// the solver still converges to the right answer more slowly, or oscillates,
// or stops -- which is why they are computed together, from one place, and
// never separately.
//
// All formulas are in SI: head in metres, flow in cubic metres per second,
// length and diameter in metres. The SI constants are the ones that make those
// units work and they are written out, because a headloss formula with the
// wrong unit constant is wrong by a factor of a thousand and still looks
// entirely reasonable on a plot.

export const G = 9.81; // m/s^2

/**
 * Below this flow the resistance curve is replaced by its tangent through the
 * origin.
 *
 * Why it has to exist: for Hazen-Williams the gradient is n*r*|Q|^(n-1) with
 * n = 1.852, so as Q approaches zero the gradient approaches zero and the
 * Newton step -- which divides by it -- approaches infinity. A closed valve or
 * a dead-end branch would take the solver apart. EPANET does the same thing
 * for the same reason.
 */
export const Q_LINEAR = 1e-7; // m^3/s, a tenth of a millilitre per second

export const FORMULAS = {
  'hazen-williams': {
    id: 'hazen-williams',
    exponent: 1.852,
    /**
     * h = 10.667 L Q^1.852 / (C^1.852 d^4.871)
     * The SI constant 10.667 is what turns the empirical velocity form into a
     * flow form with metres and cubic metres per second.
     */
    resistance: ({ length, diameter, roughness }) =>
      (10.667 * length) / (roughness ** 1.852 * diameter ** 4.871),
    roughnessMeaning: 'the dimensionless C factor: about 150 for new plastic, 130 for new iron, 100 or less for old tuberculated iron',
  },
  'darcy-weisbach': {
    id: 'darcy-weisbach',
    exponent: 2,
    /**
     * h = 8 f L Q^2 / (pi^2 g d^5) = 0.08263 f L Q^2 / d^5
     * f depends on the flow, so the resistance is recomputed each iteration.
     */
    resistance: ({ length, diameter, roughness, flow = 0, viscosity = 1.0e-6 }) => {
      const f = frictionFactor({ diameter, roughness, flow, viscosity });
      return (8 * f * length) / (Math.PI ** 2 * G * diameter ** 5);
    },
    roughnessMeaning: 'absolute roughness in metres: 1.5e-6 for plastic, 2.6e-4 for cast iron, 3e-3 for badly tuberculated pipe',
    flowDependent: true,
  },
  'chezy-manning': {
    id: 'chezy-manning',
    exponent: 2,
    /** h = 10.294 n^2 L Q^2 / d^5.333 */
    resistance: ({ length, diameter, roughness }) =>
      (10.294 * roughness ** 2 * length) / diameter ** 5.333,
    roughnessMeaning: "Manning's n: about 0.011 for plastic, 0.013 for concrete, 0.015 and up for rough pipe",
  },
};

/**
 * Darcy friction factor.
 *
 * Laminar below Re 2000, Swamee-Jain (an explicit fit to Colebrook-White)
 * above 4000, and a cubic blend across the transition, because the transition
 * region has no formula and a discontinuity there stalls the Newton iteration.
 */
export function frictionFactor({ diameter, roughness, flow, viscosity = 1.0e-6 }) {
  const area = (Math.PI * diameter ** 2) / 4;
  const velocity = Math.abs(flow) / area;
  const re = (velocity * diameter) / viscosity;

  if (re < 1e-6) return 0.032; // no flow: any finite value, the gradient guard takes over
  if (re < 2000) return 64 / re;

  const swamee = (reynolds) => {
    const term = roughness / (3.7 * diameter) + 5.74 / reynolds ** 0.9;
    return 0.25 / Math.log10(term) ** 2;
  };

  if (re > 4000) return swamee(re);

  // Cubic interpolation between the laminar value at 2000 and Swamee-Jain at
  // 4000, matching value and slope at both ends.
  const t = (re - 2000) / 2000;
  const fLam = 64 / 2000;
  const fTurb = swamee(4000);
  return fLam + (fTurb - fLam) * (3 * t * t - 2 * t * t * t);
}

/** Minor-loss coefficient converted from velocity head to flow: m = 8K/(pi^2 g d^4). */
export function minorCoefficient(k, diameter) {
  if (!k) return 0;
  return (8 * k) / (Math.PI ** 2 * G * diameter ** 4);
}

/**
 * Headloss and its derivative for one link, in one call.
 *
 * h = r |Q|^(n-1) Q + m |Q| Q     (signed, so it reverses with the flow)
 * g = dh/dQ = n r |Q|^(n-1) + 2 m |Q|
 */
export function pipeLoss({ r, n, m = 0, flow }) {
  const q = Math.abs(flow);
  const sign = flow < 0 ? -1 : 1;

  if (q < Q_LINEAR) {
    // Tangent through the origin at Q_LINEAR: continuous, never zero.
    const g = n * r * Q_LINEAR ** (n - 1) + 2 * m * Q_LINEAR;
    return { h: g * flow, g, linearised: true };
  }

  const h = sign * (r * q ** n + m * q * q);
  const g = n * r * q ** (n - 1) + 2 * m * q;
  return { h, g, linearised: false };
}

/**
 * Resistance of a pipe under the chosen formula.
 * Darcy-Weisbach depends on the current flow, so it is passed in.
 */
export function pipeResistance(pipe, formulaId, flow = 0) {
  const f = FORMULAS[formulaId];
  if (!f) throw new Error(`unknown headloss formula: ${formulaId}`);
  return {
    r: f.resistance({ ...pipe, flow }),
    n: f.exponent,
    m: minorCoefficient(pipe.minorLoss ?? 0, pipe.diameter),
  };
}

/**
 * A pump adds head instead of eating it: h = -(h0 - r Q^n) for a three-point
 * or single-point curve, scaled by the square of the speed setting.
 *
 * The sign convention is the same as a pipe's: h is the head LOST going from
 * the start node to the end node, so a pump has a negative one.
 */
export function pumpLoss({ h0, r, n, speed = 1, flow }) {
  const w = speed;
  if (w <= 0) return { h: 0, g: 1e10, off: true };
  const q = Math.max(Math.abs(flow), Q_LINEAR) / w;
  const sign = flow < 0 ? -1 : 1;
  const h = -w * w * (h0 - r * q ** n);
  const g = w * n * r * q ** (n - 1);
  return { h: sign < 0 ? -h : h, g: Math.max(g, 1e-6), off: false };
}

/**
 * Fit a pump curve h = h0 - r Q^n to points.
 * One point implies the classic 133 % / 0 % shutoff-and-runout assumption;
 * three points are fitted exactly.
 */
export function fitPumpCurve(points) {
  if (points.length === 1) {
    const [{ q, h }] = points;
    // EPANET's single-point convention: shutoff head is 133 % of the design
    // head and maximum flow is twice the design flow.
    const h0 = 1.33333 * h;
    const q2 = 2 * q;
    const r = (h0 - h) / q ** 2;
    void q2;
    return { h0, r, n: 2, from: 'single point, using the 133 % shutoff convention' };
  }
  if (points.length >= 3) {
    const [a, b, c] = points;
    // Solve h = h0 - r q^n through three points by bisection on n.
    const f = (n) => {
      const h0 = (a.h * b.q ** n - b.h * a.q ** n) / (b.q ** n - a.q ** n);
      const r = (h0 - a.h) / a.q ** n;
      return h0 - r * c.q ** n - c.h;
    };
    let lo = 0.1;
    let hi = 20;
    if (f(lo) * f(hi) > 0) {
      const h0 = a.h;
      const r = (h0 - c.h) / c.q ** 2;
      return { h0, r, n: 2, from: 'three points did not admit a power fit; a quadratic was used' };
    }
    for (let i = 0; i < 200; i += 1) {
      const mid = (lo + hi) / 2;
      if (f(lo) * f(mid) <= 0) hi = mid;
      else lo = mid;
    }
    const n = (lo + hi) / 2;
    const h0 = (a.h * b.q ** n - b.h * a.q ** n) / (b.q ** n - a.q ** n);
    const r = (h0 - a.h) / a.q ** n;
    return { h0, r, n, from: 'exact fit through three points' };
  }
  throw new Error('a pump curve needs one point or at least three');
}

/** Velocity in a pipe, m/s. Reported because operators think in velocities. */
export function velocity(flow, diameter) {
  return Math.abs(flow) / ((Math.PI * diameter ** 2) / 4);
}

/** Reynolds number, for reporting which flow regime a pipe is actually in. */
export function reynolds(flow, diameter, viscosity = 1.0e-6) {
  return (velocity(flow, diameter) * diameter) / viscosity;
}
