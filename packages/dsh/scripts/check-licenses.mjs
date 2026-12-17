import { readFile } from 'node:fs/promises';

const allowed = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'Python-2.0',
  'Unicode-3.0',
  'Unlicense',
  'Zlib',
]);

const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));

function expressionAllowed(expression) {
  const tokens = expression.replaceAll('(', ' ( ').replaceAll(')', ' ) ').trim().split(/\s+/);
  let index = 0;
  const peek = () => tokens[index];
  const take = () => tokens[index++];

  function primary() {
    if (peek() === '(') {
      take();
      const value = disjunction();
      if (take() !== ')') throw new Error(`Unbalanced license expression: ${expression}`);
      return value;
    }
    const identifier = take();
    if (!identifier || ['AND', 'OR', 'WITH', ')'].includes(identifier)) {
      throw new Error('Missing license identifier in ' + expression);
    }
    if (peek() === 'WITH') {
      throw new Error('Unreviewed license exception in ' + expression);
    }
    return allowed.has(identifier);
  }

  function conjunction() {
    let value = primary();
    while (peek() === 'AND') {
      take();
      const next = primary();
      value = value && next;
    }
    return value;
  }

  function disjunction() {
    let value = conjunction();
    while (peek() === 'OR') {
      take();
      const next = conjunction();
      value = value || next;
    }
    return value;
  }

  const value = disjunction();
  if (index !== tokens.length) throw new Error(`Unsupported license expression: ${expression}`);
  return value;
}

const packages = Object.entries(lock.packages ?? {}).filter(([path, entry]) => path && !entry.link);
if (!packages.length) throw new Error('No dependencies found in package-lock.json');
const violations = [];
for (const [path, entry] of packages) {
  if (typeof entry.license !== 'string' || entry.license.length === 0) {
    violations.push(`${path}: missing license`);
  } else if (!expressionAllowed(entry.license)) {
    violations.push(`${path}: ${entry.license}`);
  }
}

if (violations.length > 0) {
  console.error('Disallowed dependency licenses:');
  for (const violation of violations) console.error(`  ${violation}`);
  process.exitCode = 1;
} else {
  console.log(`Checked ${packages.length} dependencies; all licenses are allowed.`);
}
