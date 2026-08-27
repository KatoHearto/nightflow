// Units.
//
// This file exists because unit errors in hydraulics are silent. A network
// read with gallons where litres were meant still solves, still balances mass,
// still produces a plausible-looking pressure map, and is wrong by a factor of
// 3.785. Nothing downstream can detect it. So the conversion happens once, at
// the boundary, and everything inside the program is strictly SI:
//
//     length, elevation, head   metres
//     diameter                  metres
//     flow                      cubic metres per second
//     pressure                  metres of head
//     time                      seconds
//
// EPANET decides ALL of its units from the single FLOW UNITS setting: choose a
// US flow unit and lengths become feet and diameters become inches, whether
// you wanted that or not. That coupling is the commonest way an imported model
// comes out wrong, so it is implemented explicitly here rather than assumed.

export const FLOW_UNITS = {
  // US customary. Choosing any of these makes the whole file US customary.
  CFS: { toM3s: 0.0283168466, system: 'us', label: 'cubic feet per second' },
  GPM: { toM3s: 6.30901964e-5, system: 'us', label: 'US gallons per minute' },
  MGD: { toM3s: 0.0438126364, system: 'us', label: 'million US gallons per day' },
  IMGD: { toM3s: 0.0526168, system: 'us', label: 'million Imperial gallons per day' },
  AFD: { toM3s: 0.0142764, system: 'us', label: 'acre-feet per day' },
  // SI.
  LPS: { toM3s: 1e-3, system: 'si', label: 'litres per second' },
  LPM: { toM3s: 1.66666667e-5, system: 'si', label: 'litres per minute' },
  MLD: { toM3s: 0.0115740741, system: 'si', label: 'megalitres per day' },
  CMH: { toM3s: 2.77777778e-4, system: 'si', label: 'cubic metres per hour' },
  CMD: { toM3s: 1.15740741e-5, system: 'si', label: 'cubic metres per day' },
};

export const FOOT = 0.3048;
export const INCH = 0.0254;
export const PSI_PER_METRE = 1.42197; // for water at 4 C, which is EPANET's convention

/** Everything the rest of the program needs to convert one file's numbers. */
export function unitSystem(flowUnitName) {
  const key = String(flowUnitName || 'LPS').toUpperCase();
  const flow = FLOW_UNITS[key];
  if (!flow) throw new Error(`unknown flow unit: ${flowUnitName}`);
  const us = flow.system === 'us';
  return {
    name: key,
    label: flow.label,
    system: flow.system,
    flowToM3s: flow.toM3s,
    lengthToM: us ? FOOT : 1,
    diameterToM: us ? INCH : 1e-3, // inches or millimetres
    tankDiameterToM: us ? FOOT : 1, // tanks are in feet or metres, not inches
    pressureFromM: us ? PSI_PER_METRE : 1,
    pressureLabel: us ? 'psi' : 'm',
    // Roughness: Darcy-Weisbach absolute roughness is in millifeet or
    // millimetres. Hazen-Williams C and Manning n are dimensionless.
    dwRoughnessToM: us ? FOOT / 1000 : 1e-3,
    note: us
      ? 'US customary: lengths in feet, diameters in inches, pressure in psi. Chosen by the flow unit alone.'
      : 'SI: lengths in metres, diameters in millimetres, pressure in metres of head.',
  };
}

export const toM3s = (v, u) => v * u.flowToM3s;
export const fromM3s = (v, u) => v / u.flowToM3s;
export const lps = (m3s) => m3s * 1000;
export const m3h = (m3s) => m3s * 3600;
export const m3d = (m3s) => m3s * 86400;

/** Seconds from an EPANET time string: "24:00", "6:30:00", "2 HOURS", "90 MIN". */
export function parseDuration(text) {
  const s = String(text).trim().toUpperCase();
  const clock = s.match(/^(\d+):(\d+)(?::(\d+))?$/);
  if (clock) {
    return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3] ?? 0);
  }
  const withUnit = s.match(/^([\d.]+)\s*(SEC|SECONDS?|MIN|MINUTES?|HR|HOURS?|DAY|DAYS?)?$/);
  if (withUnit) {
    const value = Number(withUnit[1]);
    const unit = withUnit[2] ?? 'HOURS';
    if (unit.startsWith('SEC')) return value;
    if (unit.startsWith('MIN')) return value * 60;
    if (unit.startsWith('DAY')) return value * 86400;
    return value * 3600;
  }
  const am = s.match(/^([\d.]+)(?::(\d+))?\s*(AM|PM)$/);
  if (am) {
    let h = Number(am[1]) % 12;
    if (am[3] === 'PM') h += 12;
    return h * 3600 + Number(am[2] ?? 0) * 60;
  }
  return NaN;
}

/** "07:30" from 27000 seconds. */
export function clock(seconds) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Litres per connection per hour, the unit leakage work is actually done in.
 * Night-flow benchmarks are quoted this way because it is the only figure that
 * compares a village with a city.
 */
export function litresPerConnectionPerHour(m3s, connections) {
  if (!(connections > 0)) return null;
  return (m3s * 3600 * 1000) / connections;
}
