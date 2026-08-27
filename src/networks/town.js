// A town, generated rather than copied.
//
// Real utility models are confidential and the published benchmarks are either
// tiny or designed for a different question. So this builds a town from a
// seed: a reservoir on a hill, a trunk main down into a grid of streets, a
// service tank on the other side, and demands that vary the way a town's do.
//
// It is SYNTHETIC and says so everywhere. Its value is that it is
// reproducible, that its topology has the properties that make localisation
// hard (loops, similar parallel paths, a long low-pressure tail), and that the
// true leak is known -- which no real dataset gives you.

import { buildNetwork } from '../hydraulics/network.js';
import { diurnalPattern } from '../hydraulics/eps.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s >>> 8) / 16777216;
  };
}

/**
 * @param {object} o
 *   blocks: streets across and down
 *   spacing: metres between junctions
 *   seed: everything else follows from it
 */
export function town({
  blocksX = 10,
  blocksY = 8,
  spacing = 120,
  seed = 20260828,
  connectionsPerNode = 28,
  withTank = true,
} = {}) {
  const rand = rng(seed);
  const nodes = [];
  const links = [];
  const id = (x, y) => `J${x}-${y}`;

  // The hill and the source.
  nodes.push({ id: 'SRC', type: 'reservoir', elevation: 92, head: 92, x: -2 * spacing, y: (blocksY * spacing) / 2 });

  // Ground falls away from the source, with a rise in one corner so that some
  // streets are always the low-pressure ones.
  for (let y = 0; y < blocksY; y += 1) {
    for (let x = 0; x < blocksX; x += 1) {
      const ridge = 8 * Math.exp(-(((x - blocksX * 0.75) ** 2 + (y - blocksY * 0.2) ** 2) / 6));
      const elevation = 42 - x * 0.9 - y * 0.35 + ridge + rand() * 1.2;
      // Demand per node: a base household load plus the occasional larger user.
      const big = rand() < 0.06 ? 4 + rand() * 8 : 0;
      const demandLps = 0.35 + rand() * 0.5 + big;
      nodes.push({
        id: id(x, y),
        type: 'junction',
        elevation,
        demand: demandLps / 1000,
        pattern: 'town',
        connections: Math.round(connectionsPerNode * (0.6 + rand() * 0.8)),
        x: x * spacing,
        y: y * spacing,
      });
    }
  }

  if (withTank) {
    nodes.push({
      id: 'TANK',
      type: 'tank',
      elevation: 55,
      initLevel: 4.0,
      minLevel: 0.6,
      maxLevel: 6.5,
      diameter: 22,
      x: (blocksX + 1) * spacing,
      y: (blocksY * spacing) / 2,
    });
  }

  // Trunk main from the source into the middle of the west edge.
  links.push({
    id: 'TRUNK', type: 'pipe', from: 'SRC', to: id(0, Math.floor(blocksY / 2)),
    length: 2 * spacing, diameter: 0.5, roughness: 135,
  });

  // Street mains. Diameters taper away from the trunk, which is what makes the
  // far corner the interesting one.
  const taper = (x) => {
    const d = 0.35 - 0.02 * x;
    return Math.max(0.08, Math.round(d * 1000) / 1000);
  };

  for (let y = 0; y < blocksY; y += 1) {
    for (let x = 0; x < blocksX; x += 1) {
      if (x + 1 < blocksX) {
        links.push({
          id: `E${x}-${y}`, type: 'pipe', from: id(x, y), to: id(x + 1, y),
          length: spacing, diameter: taper(x), roughness: 100 + Math.round(rand() * 40),
        });
      }
      if (y + 1 < blocksY) {
        // Every third cross street is a smaller connector, which creates the
        // near-parallel paths that make two candidates indistinguishable.
        const small = (x + y) % 3 === 0;
        links.push({
          id: `N${x}-${y}`, type: 'pipe', from: id(x, y), to: id(x, y + 1),
          length: spacing, diameter: small ? Math.max(0.08, taper(x) - 0.06) : taper(x),
          roughness: 100 + Math.round(rand() * 40),
        });
      }
    }
  }

  if (withTank) {
    links.push({
      id: 'TANKMAIN', type: 'pipe', from: id(blocksX - 1, Math.floor(blocksY / 2)), to: 'TANK',
      length: spacing * 1.5, diameter: 0.3, roughness: 130,
    });
  }

  const net = buildNetwork({
    options: {
      headlossFormula: 'hazen-williams',
      accuracy: 1e-10,
      trials: 400,
      durationSeconds: 24 * 3600,
      hydraulicTimestepSeconds: 900,
      patternTimestepSeconds: 3600,
    },
    nodes,
    links,
    patterns: { town: diurnalPattern() },
  });

  net.synthetic = {
    seed,
    blocksX,
    blocksY,
    spacing,
    note:
      'This town is generated from a seed, not copied from a utility. It is reproducible and its true leak is ' +
      'known, which is exactly what a real dataset cannot give you and exactly why results measured on it are ' +
      'a lower bound on difficulty rather than a claim about any real network.',
  };
  return net;
}

/** Total connections, for the leakage-per-connection figures. */
export function connectionCount(net) {
  return net.nodes.reduce((s, n) => s + (n.connections ?? 0), 0);
}

/** Mains length in kilometres, for the ILI. */
export function mainsLengthKm(net) {
  return net.links.filter((l) => l.type === 'pipe').reduce((s, l) => s + l.length, 0) / 1000;
}

/**
 * Sensors placed the way a utility usually does it before anyone optimises:
 * at the inlet, at the far end, and spread over the middle.
 */
export function defaultSensors(net, count = 5) {
  const junctions = net.nodes.filter((n) => n.type === 'junction');
  const byX = junctions.slice().sort((a, b) => a.x - b.x);
  const picks = [byX[0], byX[byX.length - 1]];
  for (let i = 1; i < count - 1; i += 1) {
    picks.push(byX[Math.floor((i * byX.length) / (count - 1))]);
  }
  return [...new Set(picks.filter(Boolean).map((n) => n.id))].slice(0, count);
}
