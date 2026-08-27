// The network: a graph with physics attached.
//
// Nodes are junctions (unknown head, known demand), reservoirs (known head,
// unknown inflow) and tanks (known head within a time step, level changes
// between them). Links are pipes, pumps and valves.
//
// The model is deliberately explicit about which quantities are KNOWN and
// which are SOLVED FOR, because that division is the whole structure of the
// solver, and because most of the mistakes in this field come from treating a
// measured number and a computed number as the same kind of thing.

import { SymPattern } from '../core/linalg.js';

export const NODE_TYPES = ['junction', 'reservoir', 'tank'];
export const LINK_TYPES = ['pipe', 'pump', 'valve'];
export const VALVE_TYPES = ['prv', 'psv', 'pbv', 'fcv', 'tcv', 'gpv'];
export const STATUSES = ['open', 'closed', 'active'];

export class Network {
  constructor(options = {}) {
    this.nodes = [];
    this.links = [];
    this.patterns = new Map();
    this.curves = new Map();
    this.controls = [];
    this.nodeIndex = new Map();
    this.linkIndex = new Map();
    this.options = {
      headlossFormula: 'hazen-williams',
      viscosity: 1.0e-6,
      specificGravity: 1.0,
      demandMultiplier: 1.0,
      emitterExponent: 0.5,
      trials: 200,
      accuracy: 1e-8,
      damping: 1.0,
      hydraulicTimestepSeconds: 3600,
      patternTimestepSeconds: 3600,
      durationSeconds: 0,
      ...options,
    };
    this.warnings = [];
  }

  addNode(node) {
    if (!NODE_TYPES.includes(node.type)) throw new Error(`unknown node type: ${node.type}`);
    if (this.nodeIndex.has(node.id)) throw new Error(`duplicate node id: ${node.id}`);
    const record = {
      id: node.id,
      type: node.type,
      elevation: node.elevation ?? 0,
      demand: node.demand ?? 0,
      pattern: node.pattern ?? null,
      emitter: node.emitter ?? null,
      head: node.head ?? null, // reservoirs
      initLevel: node.initLevel ?? null, // tanks
      minLevel: node.minLevel ?? 0,
      maxLevel: node.maxLevel ?? null,
      diameter: node.diameter ?? null, // tanks
      minVolume: node.minVolume ?? 0,
      x: node.x ?? null,
      y: node.y ?? null,
      // Carried through because the leakage figures that let one utility
      // compare itself with another are all per connection.
      connections: node.connections ?? null,
      index: this.nodes.length,
    };
    this.nodes.push(record);
    this.nodeIndex.set(node.id, record.index);
    return record;
  }

  addLink(link) {
    if (!LINK_TYPES.includes(link.type)) throw new Error(`unknown link type: ${link.type}`);
    if (this.linkIndex.has(link.id)) throw new Error(`duplicate link id: ${link.id}`);
    const from = this.nodeIndex.get(link.from);
    const to = this.nodeIndex.get(link.to);
    if (from === undefined) throw new Error(`link ${link.id} starts at unknown node ${link.from}`);
    if (to === undefined) throw new Error(`link ${link.id} ends at unknown node ${link.to}`);
    const record = {
      id: link.id,
      type: link.type,
      from,
      to,
      fromId: link.from,
      toId: link.to,
      length: link.length ?? 0,
      diameter: link.diameter ?? 0,
      roughness: link.roughness ?? 100,
      minorLoss: link.minorLoss ?? 0,
      status: link.status ?? 'open',
      valveType: link.valveType ?? null,
      setting: link.setting ?? null,
      curve: link.curve ?? null,
      power: link.power ?? null,
      speed: link.speed ?? 1,
      index: this.links.length,
    };
    this.links.push(record);
    this.linkIndex.set(link.id, record.index);
    return record;
  }

  node(id) {
    const i = this.nodeIndex.get(id);
    return i === undefined ? null : this.nodes[i];
  }

  link(id) {
    const i = this.linkIndex.get(id);
    return i === undefined ? null : this.links[i];
  }

  get junctions() {
    return this.nodes.filter((n) => n.type === 'junction');
  }

  get fixedHeadNodes() {
    return this.nodes.filter((n) => n.type !== 'junction');
  }

  /** Links touching each node, with the sign of the flow as seen from it. */
  incidence() {
    if (this._incidence) return this._incidence;
    const inc = this.nodes.map(() => []);
    for (const l of this.links) {
      inc[l.from].push({ link: l.index, sign: -1 }); // flow leaves the start node
      inc[l.to].push({ link: l.index, sign: +1 });
    }
    this._incidence = inc;
    return inc;
  }

  /** The sparsity pattern of the head equations: one row per junction. */
  headPattern() {
    const junctionRow = new Int32Array(this.nodes.length).fill(-1);
    let rows = 0;
    for (const n of this.nodes) if (n.type === 'junction') junctionRow[n.index] = rows++;

    const pattern = new SymPattern(rows);
    for (const l of this.links) {
      const a = junctionRow[l.from];
      const b = junctionRow[l.to];
      if (a >= 0 && b >= 0) pattern.link(a, b);
    }
    return { pattern, junctionRow, rows };
  }

  /**
   * Structural checks that must pass before any arithmetic is worth doing.
   * A hydraulic solver handed a disconnected network returns numbers; the
   * numbers are meaningless, and the failure is silent unless someone looks.
   */
  validate() {
    const problems = [];
    if (!this.nodes.length) problems.push({ kind: 'empty', why: 'the network has no nodes' });
    if (!this.fixedHeadNodes.length) {
      problems.push({
        kind: 'no-source',
        why: 'no reservoir or tank: with no fixed head anywhere, the head equations have no unique solution',
      });
    }

    for (const l of this.links) {
      if (l.type === 'pipe') {
        if (!(l.diameter > 0)) problems.push({ kind: 'geometry', where: l.id, why: `pipe ${l.id} has diameter ${l.diameter}` });
        if (!(l.length > 0)) problems.push({ kind: 'geometry', where: l.id, why: `pipe ${l.id} has length ${l.length}` });
        if (!(l.roughness > 0)) problems.push({ kind: 'geometry', where: l.id, why: `pipe ${l.id} has roughness ${l.roughness}` });
      }
      if (l.from === l.to) problems.push({ kind: 'loop', where: l.id, why: `link ${l.id} starts and ends at the same node` });
    }

    // Connectivity to a source, over OPEN links only.
    const seen = new Uint8Array(this.nodes.length);
    const stack = this.fixedHeadNodes.map((n) => n.index);
    for (const s of stack) seen[s] = 1;
    const inc = this.incidence();
    while (stack.length) {
      const i = stack.pop();
      for (const { link } of inc[i]) {
        const l = this.links[link];
        if (l.status === 'closed') continue;
        const other = l.from === i ? l.to : l.from;
        if (!seen[other]) {
          seen[other] = 1;
          stack.push(other);
        }
      }
    }
    const orphans = this.nodes.filter((n) => !seen[n.index] && n.type === 'junction');
    if (orphans.length) {
      problems.push({
        kind: 'disconnected',
        where: orphans.map((n) => n.id),
        why:
          `${orphans.length} junction${orphans.length === 1 ? '' : 's'} have no open path to any reservoir or tank. ` +
          'A solver will still return heads for them; the heads will mean nothing.',
      });
    }

    return { ok: problems.length === 0, problems };
  }

  /** Total demand at base multiplier, for water-balance work. */
  totalBaseDemand() {
    return this.nodes.reduce((s, n) => s + (n.type === 'junction' ? n.demand : 0), 0);
  }

  summary() {
    const byType = (arr) =>
      arr.reduce((m, x) => ({ ...m, [x.type]: (m[x.type] ?? 0) + 1 }), {});
    const pipeLength = this.links
      .filter((l) => l.type === 'pipe')
      .reduce((s, l) => s + l.length, 0);
    return {
      nodes: this.nodes.length,
      links: this.links.length,
      nodeTypes: byType(this.nodes),
      linkTypes: byType(this.links),
      pipeLengthKm: pipeLength / 1000,
      baseDemandLps: this.totalBaseDemand() * 1000,
      formula: this.options.headlossFormula,
    };
  }
}

/** A small builder, because assembling a test network by hand is otherwise noise. */
export function buildNetwork(spec) {
  const net = new Network(spec.options ?? {});
  for (const n of spec.nodes ?? []) net.addNode(n);
  for (const l of spec.links ?? []) net.addLink(l);
  for (const [id, values] of Object.entries(spec.patterns ?? {})) net.patterns.set(id, values);
  for (const [id, points] of Object.entries(spec.curves ?? {})) net.curves.set(id, points);
  net.controls = spec.controls ?? [];
  return net;
}
