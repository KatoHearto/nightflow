// Reading and writing EPANET INP files.
//
// This is the format every water utility's model is already in, so a tool that
// cannot read it is a tool nobody can use on their own network. It is also a
// format with no schema, plenty of dialects, and a habit of failing quietly.
//
// So the reader keeps a LEDGER. Every section it does not understand, every
// line it could not parse, and every option it ignored is recorded with its
// line number and returned alongside the network. A reader that silently drops
// a [RULES] section and then reports a confident pressure map is worse than
// one that refuses, because the number it produces looks exactly like a right
// one.

import { Network } from '../hydraulics/network.js';
import { unitSystem, parseDuration } from '../core/units.js';

const SECTION = /^\s*\[([A-Z_]+)\]/i;

const KNOWN_SECTIONS = new Set([
  'TITLE', 'JUNCTIONS', 'RESERVOIRS', 'TANKS', 'PIPES', 'PUMPS', 'VALVES',
  'EMITTERS', 'PATTERNS', 'CURVES', 'DEMANDS', 'STATUS', 'CONTROLS',
  'COORDINATES', 'VERTICES', 'TIMES', 'OPTIONS', 'TAGS', 'END', 'LABELS',
  'BACKDROP', 'REPORT', 'ENERGY', 'QUALITY', 'REACTIONS', 'SOURCES', 'MIXING',
  'RULES',
]);

/** Sections this program models. Anything else is recorded as ignored. */
const USED_SECTIONS = new Set([
  'TITLE', 'JUNCTIONS', 'RESERVOIRS', 'TANKS', 'PIPES', 'PUMPS', 'VALVES',
  'EMITTERS', 'PATTERNS', 'CURVES', 'DEMANDS', 'STATUS', 'COORDINATES',
  'TIMES', 'OPTIONS', 'END',
]);

function strip(line) {
  const i = line.indexOf(';');
  return (i === -1 ? line : line.slice(0, i)).trim();
}

const num = (s) => {
  const v = Number(s);
  return Number.isFinite(v) ? v : NaN;
};

export function readInp(text) {
  const lines = String(text).split(/\r?\n/);
  const ledger = {
    unknownSections: [],
    ignoredSections: [],
    unparsedLines: [],
    ignoredOptions: [],
    notes: [],
  };

  // First pass: find the flow units, because they decide every other unit in
  // the file and the [OPTIONS] section is usually at the bottom.
  let flowUnits = 'LPS';
  let headloss = 'H-W';
  {
    let section = null;
    for (const raw of lines) {
      const m = raw.match(SECTION);
      if (m) {
        section = m[1].toUpperCase();
        continue;
      }
      if (section !== 'OPTIONS') continue;
      const t = strip(raw).split(/\s+/);
      if (!t[0]) continue;
      const key = t[0].toUpperCase();
      if (key === 'UNITS') flowUnits = t[1];
      if (key === 'HEADLOSS') headloss = t[1];
    }
  }

  const u = unitSystem(flowUnits);
  const formula = { 'H-W': 'hazen-williams', 'D-W': 'darcy-weisbach', 'C-M': 'chezy-manning' }[
    String(headloss).toUpperCase()
  ] ?? 'hazen-williams';

  const net = new Network({ headlossFormula: formula });
  net.units = u;
  net.title = [];

  const pendingDemands = [];
  const pendingStatus = [];
  const pendingEmitters = [];
  const coordinates = new Map();

  let section = null;
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const m = raw.match(SECTION);
    if (m) {
      section = m[1].toUpperCase();
      if (!KNOWN_SECTIONS.has(section)) {
        ledger.unknownSections.push({ section, line: lineNo });
      } else if (!USED_SECTIONS.has(section)) {
        if (!ledger.ignoredSections.some((s) => s.section === section)) {
          ledger.ignoredSections.push({
            section,
            line: lineNo,
            why: ignoreReason(section),
          });
        }
      }
      return;
    }
    const line = strip(raw);
    if (!line) return;
    const t = line.split(/\s+/);

    try {
      switch (section) {
        case 'TITLE':
          net.title.push(line);
          break;

        case 'JUNCTIONS':
          net.addNode({
            id: t[0],
            type: 'junction',
            elevation: num(t[1]) * u.lengthToM,
            demand: (num(t[2]) || 0) * u.flowToM3s,
            pattern: t[3] ?? null,
          });
          break;

        case 'RESERVOIRS':
          net.addNode({
            id: t[0],
            type: 'reservoir',
            elevation: num(t[1]) * u.lengthToM,
            head: num(t[1]) * u.lengthToM,
            pattern: t[2] ?? null,
          });
          break;

        case 'TANKS':
          net.addNode({
            id: t[0],
            type: 'tank',
            elevation: num(t[1]) * u.lengthToM,
            initLevel: num(t[2]) * u.lengthToM,
            minLevel: num(t[3]) * u.lengthToM,
            maxLevel: num(t[4]) * u.lengthToM,
            diameter: num(t[5]) * u.tankDiameterToM,
            minVolume: (num(t[6]) || 0) * u.lengthToM ** 3,
          });
          break;

        case 'PIPES': {
          const status = (t[7] ?? 'Open').toLowerCase();
          net.addLink({
            id: t[0],
            type: 'pipe',
            from: t[1],
            to: t[2],
            length: num(t[3]) * u.lengthToM,
            diameter: num(t[4]) * u.diameterToM,
            roughness: formula === 'darcy-weisbach' ? num(t[5]) * u.dwRoughnessToM : num(t[5]),
            minorLoss: num(t[6]) || 0,
            status: status === 'cv' ? 'cv' : status === 'closed' ? 'closed' : 'open',
          });
          break;
        }

        case 'PUMPS': {
          const rest = t.slice(3).join(' ');
          const head = rest.match(/HEAD\s+(\S+)/i);
          const power = rest.match(/POWER\s+(\S+)/i);
          const speed = rest.match(/SPEED\s+(\S+)/i);
          net.addLink({
            id: t[0],
            type: 'pump',
            from: t[1],
            to: t[2],
            curve: head ? head[1] : null,
            power: power ? num(power[1]) : null,
            speed: speed ? num(speed[1]) : 1,
          });
          break;
        }

        case 'VALVES': {
          const vt = String(t[4]).toLowerCase();
          const setting = num(t[5]);
          net.addLink({
            id: t[0],
            type: 'valve',
            from: t[1],
            to: t[2],
            diameter: num(t[3]) * u.diameterToM,
            valveType: vt,
            // PRV, PSV and PBV settings are pressures; FCV is a flow; TCV is a
            // loss coefficient. Converting all of them the same way is a
            // classic import bug.
            setting:
              vt === 'fcv' ? setting * u.flowToM3s
                : vt === 'tcv' || vt === 'gpv' ? setting
                  : setting * (u.system === 'us' ? 1 / u.pressureFromM : 1),
            minorLoss: num(t[6]) || 0,
          });
          break;
        }

        case 'EMITTERS':
          pendingEmitters.push({ node: t[0], coefficient: num(t[1]), line: lineNo });
          break;

        case 'DEMANDS':
          pendingDemands.push({ node: t[0], demand: num(t[1]) * u.flowToM3s, pattern: t[2] ?? null });
          break;

        case 'STATUS':
          pendingStatus.push({ link: t[0], value: t[1], line: lineNo });
          break;

        case 'PATTERNS': {
          const id = t[0];
          const values = t.slice(1).map(num).filter((v) => Number.isFinite(v));
          const existing = net.patterns.get(id) ?? [];
          net.patterns.set(id, existing.concat(values));
          break;
        }

        case 'CURVES': {
          const id = t[0];
          const existing = net.curves.get(id) ?? [];
          existing.push([num(t[1]) * u.flowToM3s, num(t[2]) * u.lengthToM]);
          net.curves.set(id, existing);
          break;
        }

        case 'COORDINATES':
          coordinates.set(t[0], { x: num(t[1]), y: num(t[2]) });
          break;

        case 'TIMES': {
          const key = t.slice(0, 2).join(' ').toUpperCase();
          if (key.startsWith('DURATION')) net.options.durationSeconds = parseDuration(t[1]);
          else if (key.startsWith('HYDRAULIC TIMESTEP')) net.options.hydraulicTimestepSeconds = parseDuration(t[2]);
          else if (key.startsWith('PATTERN TIMESTEP')) net.options.patternTimestepSeconds = parseDuration(t[2]);
          else if (key.startsWith('REPORT TIMESTEP')) net.options.reportTimestepSeconds = parseDuration(t[2]);
          else if (key.startsWith('PATTERN START')) net.options.patternStartSeconds = parseDuration(t[2]);
          break;
        }

        case 'OPTIONS': {
          const key = t[0].toUpperCase();
          if (key === 'UNITS' || key === 'HEADLOSS') break; // already read
          if (key === 'VISCOSITY') net.options.viscosity = num(t[1]) * 1.0e-6;
          else if (key === 'SPECIFIC' || key === 'GRAVITY') net.options.specificGravity = num(t[t.length - 1]);
          else if (key === 'TRIALS') net.options.trials = num(t[1]);
          else if (key === 'ACCURACY') net.options.accuracy = num(t[1]);
          else if (key === 'DEMAND' && t[1]?.toUpperCase() === 'MULTIPLIER') net.options.demandMultiplier = num(t[2]);
          else if (key === 'EMITTER') net.options.emitterExponent = 1 / (num(t[2]) || 2);
          else ledger.ignoredOptions.push({ option: line, line: lineNo });
          break;
        }

        default:
          break;
      }
    } catch (err) {
      ledger.unparsedLines.push({ line: lineNo, text: line, section, why: err.message });
    }
  });

  // Deferred sections, which reference things declared earlier.
  for (const d of pendingDemands) {
    const n = net.node(d.node);
    if (!n) {
      ledger.unparsedLines.push({ text: `demand for unknown node ${d.node}`, why: 'no such node' });
      continue;
    }
    n.demand += d.demand;
    if (d.pattern) n.pattern = d.pattern;
  }
  for (const e of pendingEmitters) {
    const n = net.node(e.node);
    if (!n) {
      ledger.unparsedLines.push({ line: e.line, text: `emitter on unknown node ${e.node}`, why: 'no such node' });
      continue;
    }
    n.emitter = { coefficient: e.coefficient * u.flowToM3s, exponent: net.options.emitterExponent };
  }
  for (const s of pendingStatus) {
    const l = net.link(s.link);
    if (!l) {
      ledger.unparsedLines.push({ line: s.line, text: `status for unknown link ${s.link}`, why: 'no such link' });
      continue;
    }
    const v = String(s.value).toLowerCase();
    if (v === 'closed') l.status = 'closed';
    else if (v === 'open') l.status = 'open';
    else if (Number.isFinite(Number(v))) l.setting = Number(v);
  }
  for (const [id, xy] of coordinates) {
    const n = net.node(id);
    if (n) {
      n.x = xy.x;
      n.y = xy.y;
    }
  }

  if (ledger.ignoredSections.length || ledger.unknownSections.length || ledger.unparsedLines.length) {
    ledger.notes.push(
      'This model was not read in full. What was skipped is listed above with line numbers. ' +
        'Results computed from a partially read model can be perfectly self-consistent and still wrong.',
    );
  }

  return { network: net, ledger, units: u };
}

function ignoreReason(section) {
  return {
    RULES: 'Rule-based controls change link status during a simulation. They are not applied, so a model that depends on them will behave differently here.',
    CONTROLS: 'Simple controls are read by the time-series simulator separately; they are not applied to a single steady state.',
    QUALITY: 'Water quality transport is not modelled by this program.',
    REACTIONS: 'Water quality reactions are not modelled by this program.',
    SOURCES: 'Water quality sources are not modelled by this program.',
    MIXING: 'Tank mixing models affect quality, not hydraulics.',
    ENERGY: 'Pump energy costing is not modelled.',
    REPORT: 'Report formatting has no effect on the hydraulics.',
    TAGS: 'Tags are labels only.',
    LABELS: 'Map labels are cosmetic.',
    BACKDROP: 'Map backdrops are cosmetic.',
    VERTICES: 'Pipe vertices are cosmetic; the topology comes from the node pairs.',
  }[section] ?? 'Not modelled by this program.';
}

/** Write an INP file back out, in SI with litres per second. */
export function writeInp(net, { title = 'written by nightflow' } = {}) {
  const out = [];
  // Nine decimals on litres per second, not six. At six a demand of
  // 100 m3/h round-trips with an error of 2e-10 m3/s, which is harmless here
  // and is exactly the kind of thing that is not harmless somewhere else.
  const lps = (q) => (q * 1000).toFixed(9);

  out.push('[TITLE]', title, '');
  out.push('[JUNCTIONS]', ';ID              Elev        Demand      Pattern');
  for (const n of net.nodes) {
    if (n.type !== 'junction') continue;
    out.push(` ${n.id.padEnd(16)}${n.elevation.toFixed(4).padEnd(12)}${lps(n.demand).padEnd(12)}${n.pattern ?? ''}`);
  }
  out.push('', '[RESERVOIRS]', ';ID              Head        Pattern');
  for (const n of net.nodes) {
    if (n.type !== 'reservoir') continue;
    out.push(` ${n.id.padEnd(16)}${(n.head ?? n.elevation).toFixed(4).padEnd(12)}${n.pattern ?? ''}`);
  }
  out.push('', '[TANKS]', ';ID              Elev        InitLvl     MinLvl      MaxLvl      Diam        MinVol');
  for (const n of net.nodes) {
    if (n.type !== 'tank') continue;
    out.push(
      ` ${n.id.padEnd(16)}${n.elevation.toFixed(4).padEnd(12)}${(n.initLevel ?? 0).toFixed(4).padEnd(12)}` +
        `${(n.minLevel ?? 0).toFixed(4).padEnd(12)}${(n.maxLevel ?? 0).toFixed(4).padEnd(12)}` +
        `${(n.diameter ?? 0).toFixed(4).padEnd(12)}${(n.minVolume ?? 0).toFixed(4)}`,
    );
  }
  out.push('', '[PIPES]', ';ID              Node1           Node2           Length      Diam        Rough       MLoss       Status');
  for (const l of net.links) {
    if (l.type !== 'pipe') continue;
    out.push(
      ` ${l.id.padEnd(16)}${l.fromId.padEnd(16)}${l.toId.padEnd(16)}${l.length.toFixed(4).padEnd(12)}` +
        `${(l.diameter * 1000).toFixed(4).padEnd(12)}${l.roughness.toFixed(4).padEnd(12)}` +
        `${(l.minorLoss ?? 0).toFixed(4).padEnd(12)}${(l.status ?? 'open').toUpperCase()}`,
    );
  }
  out.push('', '[PUMPS]', ';ID              Node1           Node2           Parameters');
  for (const l of net.links) {
    if (l.type !== 'pump') continue;
    const params = l.curve ? `HEAD ${l.curve}` : `POWER ${l.power}`;
    out.push(` ${l.id.padEnd(16)}${l.fromId.padEnd(16)}${l.toId.padEnd(16)}${params}`);
  }
  out.push('', '[VALVES]', ';ID              Node1           Node2           Diam        Type    Setting     MLoss');
  for (const l of net.links) {
    if (l.type !== 'valve') continue;
    const setting = l.valveType === 'fcv' ? l.setting * 1000 : l.setting;
    out.push(
      ` ${l.id.padEnd(16)}${l.fromId.padEnd(16)}${l.toId.padEnd(16)}${((l.diameter ?? 0) * 1000).toFixed(2).padEnd(12)}` +
        `${String(l.valveType ?? '').toUpperCase().padEnd(8)}${Number(setting ?? 0).toFixed(4).padEnd(12)}${(l.minorLoss ?? 0).toFixed(2)}`,
    );
  }
  out.push('', '[EMITTERS]', ';Junction        Coefficient');
  for (const n of net.nodes) {
    if (!n.emitter) continue;
    out.push(` ${n.id.padEnd(16)}${(n.emitter.coefficient * 1000).toFixed(6)}`);
  }
  out.push('', '[PATTERNS]', ';ID              Multipliers');
  for (const [id, values] of net.patterns) {
    for (let i = 0; i < values.length; i += 6) {
      out.push(` ${id.padEnd(16)}${values.slice(i, i + 6).map((v) => v.toFixed(4)).join(' ')}`);
    }
  }
  out.push('', '[CURVES]', ';ID              X           Y');
  for (const [id, points] of net.curves) {
    for (const [q, h] of points) out.push(` ${id.padEnd(16)}${lps(q).padEnd(12)}${h.toFixed(4)}`);
  }
  out.push('', '[COORDINATES]', ';Node            X           Y');
  for (const n of net.nodes) {
    if (n.x == null) continue;
    out.push(` ${n.id.padEnd(16)}${Number(n.x).toFixed(4).padEnd(12)}${Number(n.y).toFixed(4)}`);
  }
  out.push('', '[TIMES]');
  out.push(` Duration            ${Math.round((net.options.durationSeconds ?? 0) / 3600)}:00`);
  out.push(` Hydraulic Timestep  ${Math.round((net.options.hydraulicTimestepSeconds ?? 3600) / 60)} MIN`);
  out.push(` Pattern Timestep    ${Math.round((net.options.patternTimestepSeconds ?? 3600) / 60)} MIN`);
  out.push('', '[OPTIONS]');
  out.push(' Units               LPS');
  out.push(
    ` Headloss            ${{ 'hazen-williams': 'H-W', 'darcy-weisbach': 'D-W', 'chezy-manning': 'C-M' }[net.options.headlossFormula]}`,
  );
  out.push(` Trials              ${net.options.trials}`);
  out.push(` Accuracy            ${net.options.accuracy}`);
  out.push('', '[END]', '');
  return out.join('\n');
}
