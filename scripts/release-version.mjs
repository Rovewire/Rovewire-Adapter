import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const root = join(import.meta.dirname, '..');
// Versions are unified on the complete numeric version. Components keep the
// launcher-compatible 1-6 digit bound and versions allow 1-6 components.
export const ADAPTER_VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/;
export const RELEASE_VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){5}$/;

// Accepts either git ls-remote --tags stdout or an array of tag names/refs.
export function normalizeTags(remoteTags = []) {
  const list = Array.isArray(remoteTags)
    ? remoteTags
    : String(remoteTags).split(/\r?\n/);
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const line = raw.trim();
    if (!line) continue;
    const ref = line.split(/\s+/).pop();
    const tag = ref.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '');
    if (tag) seen.add(tag);
  }
  return [...seen];
}

function shanghaiParts(now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = type => parts.find(p => p.type === type)?.value;
  const year = String(get('year')).padStart(2, '0').slice(-2);
  const month = String(get('month')).padStart(2, '0');
  const day = String(get('day')).padStart(2, '0');
  return { yy: year, mmdd: month + day };
}

export function deriveVersions({
  baseVersion,
  now = new Date(),
  remoteTags = [],
  overrideAdapterVersion,
}) {
  assert.equal(typeof baseVersion, 'string', 'baseVersion is required');
  assert.match(baseVersion, /^\d+\.\d+\.\d+$/, 'baseVersion must be three numeric segments');
  const { yy, mmdd } = shanghaiParts(now);
  if (overrideAdapterVersion !== undefined && overrideAdapterVersion !== null && overrideAdapterVersion !== '') {
    assert.match(overrideAdapterVersion, ADAPTER_VERSION_RE,
      'overrideAdapterVersion must have 1-6 numeric components of 1-6 digits each');
    // Accept a complete six-part release version or the legacy three-part
    // suffix (composed after baseVersion). In both cases adapter_version is the
    // complete release version, never a trailing fragment.
    const releaseVersion = overrideAdapterVersion.split('.').length === 6
      ? overrideAdapterVersion
      : baseVersion + '.' + overrideAdapterVersion;
    assert.match(releaseVersion, RELEASE_VERSION_RE,
      'derived releaseVersion must have six numeric components of 1-6 digits each');
    return {
      baseVersion,
      releaseVersion,
      adapterVersion: releaseVersion,
      yy,
      mmdd,
      n: Number(releaseVersion.split('.')[5]),
    };
  }
  // Adapter tags end in v<YY>.<MMDD>.<N>; six-part tags end in .<YY>.<MMDD>.<N>.
  const suffix = new RegExp('(?:^|[.v])' + yy + '\\.' + mmdd + '\\.(\\d+)$');
  let maxN = 0;
  for (const tag of normalizeTags(remoteTags)) {
    const m = tag.match(suffix);
    if (m) maxN = Math.max(maxN, Number(m[1]));
  }
  const n = maxN + 1;
  const releaseVersion = baseVersion + '.' + yy + '.' + mmdd + '.' + n;
  return {
    baseVersion,
    releaseVersion,
    adapterVersion: releaseVersion,
    yy,
    mmdd,
    n,
  };
}

export function listRemoteTags({ cwd = root, exec = execFileSync } = {}) {
  const stdout = exec('git', ['ls-remote', '--tags', 'origin'], { cwd, encoding: 'utf8' });
  return normalizeTags(stdout);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'github-output': { type: 'string' },
    'override-adapter-version': { type: 'string' },
    'tags-file': { type: 'string' },
    'config': { type: 'string', default: join(root, 'release.config.json') },
  } });
  const config = JSON.parse(readFileSync(values.config, 'utf8'));
  const override = values['override-adapter-version'] ?? process.env.OVERRIDE_ADAPTER_VERSION;
  const tags = values['tags-file'] ? readFileSync(values['tags-file'], 'utf8') : listRemoteTags();
  const result = deriveVersions({
    baseVersion: config.base_version,
    now: new Date(),
    remoteTags: tags,
    overrideAdapterVersion: override || undefined,
  });
  if (values['github-output']) {
    appendFileSync(values['github-output'],
      'release_version=' + result.releaseVersion + '\nadapter_version=' + result.adapterVersion + '\n');
  }
  console.log(JSON.stringify(result));
}
