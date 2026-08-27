// The Two-Loop network of Alperovits and Shamir (1977).
//
// The oldest and most-reproduced benchmark in this field. Seven nodes, eight
// pipes, two loops, gravity-fed from a reservoir at 210 m. Every pipe is
// 1000 m long with a Hazen-Williams C of 130, and every node must keep at
// least 30 m of head above its own ground level.
//
// It is here because its ANSWER is published: the least-cost set of diameters
// that satisfies the pressure constraint is known, and any solver worth using
// must agree that those diameters do satisfy it. That is a check on this
// program from outside this program, which is the only kind worth having.
//
// Data as published: node demands in m3/h, all pipes 1000 m, C = 130,
// reservoir head 210 m, minimum head 30 m above ground.

import { buildNetwork } from '../hydraulics/network.js';

const M3H = 1 / 3600; // m3/h -> m3/s

export const TWO_LOOP_NODES = [
  { id: '1', type: 'reservoir', elevation: 210, head: 210, x: 0, y: 2 },
  { id: '2', type: 'junction', elevation: 150, demandM3h: 100, x: 1, y: 2 },
  { id: '3', type: 'junction', elevation: 160, demandM3h: 100, x: 2, y: 2 },
  { id: '4', type: 'junction', elevation: 155, demandM3h: 120, x: 1, y: 1 },
  { id: '5', type: 'junction', elevation: 150, demandM3h: 270, x: 2, y: 1 },
  { id: '6', type: 'junction', elevation: 165, demandM3h: 330, x: 1, y: 0 },
  { id: '7', type: 'junction', elevation: 160, demandM3h: 200, x: 2, y: 0 },
];

export const TWO_LOOP_PIPES = [
  { id: '1', from: '1', to: '2' },
  { id: '2', from: '2', to: '3' },
  { id: '3', from: '2', to: '4' },
  { id: '4', from: '4', to: '5' },
  { id: '5', from: '4', to: '6' },
  { id: '6', from: '6', to: '7' },
  { id: '7', from: '3', to: '5' },
  { id: '8', from: '5', to: '7' },
];

/** The published least-cost diameters, in millimetres, pipe 1 through 8. */
export const TWO_LOOP_OPTIMUM_MM = [457.2, 254, 406.4, 101.6, 406.4, 254, 254, 25.4];

/** The fourteen commercially available diameters the problem allows, in inches. */
export const TWO_LOOP_DIAMETERS_IN = [1, 2, 3, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24];

export const MINIMUM_HEAD_ABOVE_GROUND = 30;

/**
 * @param {number[]} diametersMm one per pipe, defaulting to the published optimum
 */
export function twoLoop(diametersMm = TWO_LOOP_OPTIMUM_MM) {
  if (diametersMm.length !== TWO_LOOP_PIPES.length) {
    throw new Error(`Two-Loop has ${TWO_LOOP_PIPES.length} pipes, got ${diametersMm.length} diameters`);
  }
  return buildNetwork({
    options: { headlossFormula: 'hazen-williams', accuracy: 1e-12, trials: 400 },
    nodes: TWO_LOOP_NODES.map((n) => ({
      ...n,
      demand: (n.demandM3h ?? 0) * M3H,
    })),
    links: TWO_LOOP_PIPES.map((p, i) => ({
      ...p,
      type: 'pipe',
      length: 1000,
      diameter: diametersMm[i] / 1000,
      roughness: 130,
    })),
  });
}

/** Does a solution meet the constraint the published optimum was chosen to meet? */
export function pressureCheck(net, result) {
  const rows = net.nodes
    .filter((n) => n.type === 'junction')
    .map((n) => {
      const head = result.head[n.index];
      const required = n.elevation + MINIMUM_HEAD_ABOVE_GROUND;
      return {
        id: n.id,
        head,
        pressure: head - n.elevation,
        required: MINIMUM_HEAD_ABOVE_GROUND,
        slack: head - required,
        ok: head >= required - 1e-9,
      };
    });
  return {
    rows,
    ok: rows.every((r) => r.ok),
    tightest: rows.reduce((a, b) => (a.slack <= b.slack ? a : b)),
  };
}

/** Cost model as published: unit cost per metre by diameter, for design work. */
export const TWO_LOOP_UNIT_COST = {
  1: 2, 2: 5, 3: 8, 4: 11, 6: 16, 8: 23, 10: 32, 12: 50,
  14: 60, 16: 90, 18: 130, 20: 170, 22: 300, 24: 550,
};

export function twoLoopCost(diametersMm) {
  return diametersMm.reduce((sum, mm) => {
    const inches = Math.round((mm / 25.4) * 10) / 10;
    const key = Object.keys(TWO_LOOP_UNIT_COST)
      .map(Number)
      .reduce((best, k) => (Math.abs(k - inches) < Math.abs(best - inches) ? k : best));
    return sum + TWO_LOOP_UNIT_COST[key] * 1000;
  }, 0);
}
