// A gate, because a reminder was not enough.
//
// Twice now a repository built to be published under a pseudonym has carried
// its author's real name into it: once in a saved test log full of absolute
// Windows paths, once in a design document that thanked someone by name. Both
// were caught by hand, seconds before a push. The second time is when a
// reminder stops being a mechanism and has to become a check that fails.
//
//   node tools/prepublish.mjs                 patterns below, plus .publishguard
//   node tools/prepublish.mjs surname handle  those strings as well
//
// THE FIRST VERSION OF THIS FILE WAS BROKEN, and it caught itself saying so.
// It held the names to look for in a literal list -- inside the very file that
// was about to be published. A gate that ships the secret it is guarding is
// not a gate. So the built-in rules are PATTERNS that describe the shape of a
// personal path without naming anyone, and any actual names live in
// `.publishguard`, which is git-ignored and never leaves the machine.

import { execSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

/** Shapes that reveal a machine or an account without naming one here. */
const PATTERNS = [
  { id: 'windows-home', re: /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`,)]+/g, why: 'an absolute Windows path carries the account name' },
  { id: 'unix-home', re: /\/(?:home|Users)\/[^/\s"'`,)]+/g, why: 'an absolute home path carries the account name' },
  { id: 'email', re: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, why: 'an address identifies a person' },
  { id: 'unc-share', re: /\\\\[\w.-]+\\[\w$.-]+/g, why: 'a network share names a host' },
];

/** Extra literal strings: from .publishguard, one per line, and from argv. */
function extraNeedles() {
  const fromFile = existsSync('.publishguard')
    ? readFileSync('.publishguard', 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    : [];
  return [...fromFile, ...process.argv.slice(2)];
}

const sh = (cmd) => {
  try {
    return execSync(cmd, { encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

const TEXT = /\.(md|txt|js|mjs|cjs|json|ya?ml|html|css|sh|ps1|py|toml|ini|cfg|svg)$/i;
const SELF = 'tools/prepublish.mjs';

const needles = extraNeedles();
let hits = 0;

const files = [...new Set([...sh('git ls-files'), ...sh('git ls-files --others --exclude-standard')])];

for (const file of files) {
  // The gate's own source is exempt: it necessarily contains the patterns. It
  // no longer contains any names, which is the point of the rewrite.
  if (file === SELF || !TEXT.test(file) || !existsSync(file)) continue;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const p of PATTERNS) {
      p.re.lastIndex = 0;
      const m = p.re.exec(line);
      if (m) {
        console.error(`${file}:${i + 1}  [${p.id}] ${p.why}`);
        console.error(`    ${m[0].slice(0, 100)}`);
        hits += 1;
      }
    }
    for (const needle of needles) {
      if (line.toLowerCase().includes(needle.toLowerCase())) {
        console.error(`${file}:${i + 1}  [name] matches an entry in .publishguard`);
        hits += 1;
      }
    }
  });
}

// A clean working tree over a dirty history is not clean: a published history
// cannot be quietly edited afterwards.
const revs = sh('git rev-list --all');
if (revs.length) {
  for (const needle of needles) {
    const found = sh(`git grep -l -i -F -e ${JSON.stringify(needle)} ${revs.join(' ')} --`);
    if (found.length) {
      console.error(`history: a .publishguard entry appears in ${found.length} blob(s), e.g. ${found[0]}`);
      hits += 1;
    }
  }
}

if (hits) {
  console.error(`\n${hits} place${hits === 1 ? '' : 's'} reveal a person or a machine. Fix them before publishing.`);
  console.error('Nothing here is redactable after a push, so this exits non-zero on purpose.');
  process.exit(1);
}
console.log(
  `clean: ${files.length} files checked against ${PATTERNS.length} shape rules` +
    `${needles.length ? ` and ${needles.length} private name(s)` : ' (no .publishguard found, so names were not checked)'}.`,
);
