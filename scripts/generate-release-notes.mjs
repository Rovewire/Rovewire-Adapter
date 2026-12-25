import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_REPOSITORY = 'Rovewire/Rovewire-Adapter';
const TYPES = ['feat', 'fix', 'perf', 'docs', 'refactor', 'chore', 'build', 'ci', 'test', 'style', 'revert'];
const HEADINGS = [
  '## Features',
  '## Bug Fixes',
  '## Performance',
  '## Documentation',
  '## Other Changes',
];

function headingFor(type) {
  if (type === 'feat') return '## Features';
  if (type === 'fix') return '## Bug Fixes';
  if (type === 'perf') return '## Performance';
  if (type === 'docs') return '## Documentation';
  return '## Other Changes';
}

function extractPr(subject, body = '') {
  for (const text of [subject, body]) {
    const m = text.match(/\(#(\d+)\)/) || text.match(/Merge pull request #(\d+)/) || text.match(/#(\d+)\b/);
    if (m) return Number(m[1]);
  }
  return null;
}

export function groupCommits(commits, { repository = DEFAULT_REPOSITORY } = {}) {
  const groups = {};
  for (const heading of HEADINGS) groups[heading] = [];
  for (const commit of commits) {
    const subject = String(commit.subject || '').trim();
    if (!subject) continue;
    const body = commit.body ? String(commit.body) : '';
    const match = subject.match(/^([a-z]+)(\([^)]+\))?(!)?:\s*(.+)$/i);
    const type = match && TYPES.includes(match[1].toLowerCase()) ? match[1].toLowerCase() : null;
    let cleanSubject = match ? match[4].trim() : subject;
    cleanSubject = cleanSubject.replace(/\s*\(#\d+\)\s*$/, '').trim() || subject;
    const pr = extractPr(subject, body);
    const shortHash = String(commit.hash || '').slice(0, 7);
    const heading = headingFor(type);
    const prPart = pr
      ? ' ([PR #' + pr + '](https://github.com/' + repository + '/pull/' + pr + '))'
      : '';
    groups[heading].push({
      hash: String(commit.hash || ''),
      shortHash,
      subject,
      cleanSubject,
      type,
      pr,
      line: '- ' + cleanSubject + ' (' + shortHash + ')' + prPart,
    });
  }
  const result = {};
  for (const heading of HEADINGS) {
    if (groups[heading].length > 0) result[heading] = groups[heading];
  }
  return result;
}

export function buildEnglishNotes({
  commits,
  releaseVersion,
  repository = DEFAULT_REPOSITORY,
}) {
  const groups = groupCommits(commits, { repository });
  const sections = [];
  for (const heading of HEADINGS) {
    if (groups[heading]) sections.push('### ' + heading.slice(3) + '\n\n' + groups[heading].map(i => i.line).join('\n'));
  }
  return sections.length ? sections.join('\n\n') : '_No commits included._';
}

export function isReleaseTag(tag) {
  return /^adapters-v/.test(tag) || /^v\d+\.\d+\.\d+(\.|$)/.test(tag);
}

function gitLines(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\n').map(l => l.trim()).filter(Boolean);
}

export function findPreviousTag({
  repository = DEFAULT_REPOSITORY,
  cwd = rootDir,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
} = {}) {
  if (token) {
    try {
      const raw = execFileSync('gh', ['api', 'repos/' + repository + '/releases?per_page=50'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const releases = JSON.parse(raw);
      const found = releases.find(r => !r.draft && !r.prerelease && isReleaseTag(r.tag_name));
      if (found) return found.tag_name;
    } catch {
      // Fall back to local git tags below.
    }
  }
  return gitLines(['tag', '--sort=-version:refname'], cwd).find(isReleaseTag) || null;
}

const rootDir = join(import.meta.dirname, '..');

export function collectCommits({ prevTag, cwd = rootDir, limit = 200 } = {}) {
  const args = prevTag
    ? ['log', prevTag + '..HEAD', '--max-count=' + limit, '--format=%H%x09%s']
    : ['log', '-n', '100', 'HEAD', '--format=%H%x09%s'];
  return gitLines(args, cwd).map(line => {
    const tab = line.indexOf('\t');
    return tab === -1 ? { hash: '', subject: line } : { hash: line.slice(0, tab), subject: line.slice(tab + 1) };
  }).filter(c => c.hash || c.subject);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'release-version': { type: 'string' },
    'out-dir': { type: 'string' },
    'prev-tag': { type: 'string' },
    'commits-json': { type: 'string' },
    'repository': { type: 'string', default: DEFAULT_REPOSITORY },
  } });
  assert.ok(values['release-version'] && values['out-dir'], '--release-version and --out-dir are required');
  const repository = values.repository;
  let commits;
  if (values['commits-json']) {
    commits = JSON.parse(readFileSync(values['commits-json'], 'utf8'));
  } else {
    const prevTag = values['prev-tag'] || findPreviousTag({ repository });
    commits = collectCommits({ prevTag });
  }
  const enBody = buildEnglishNotes({ commits, repository });
  const outDir = values['out-dir'];
  mkdirSync(outDir, { recursive: true });
  const notes = 'Platform: Windows AMD64 (x64)\n\n' + enBody + '\n';
  writeFileSync(join(outDir, 'CHANGELOG.md'), notes);
  writeFileSync(join(outDir, 'release-notes.md'), notes);
  console.log('Generated English release notes for ' + values['release-version']);
}
