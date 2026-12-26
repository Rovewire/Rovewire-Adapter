import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { compiledIds, ids } from './adapter-ids.mjs';
import { ADAPTER_VERSION_RE, json, root } from './validate-contracts.mjs';

const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

export function versionFiles(dir) {
  return [
    ...ids.map(id => join(dir, 'packages', id, 'adapter.json')),
    ...compiledIds.map(id => join(dir, 'packages', id, 'package.json')),
  ];
}

export function bumpVersions({ dir = root, adapterVersion }) {
  assert.match(adapterVersion, ADAPTER_VERSION_RE,
    'adapterVersion must have 1-6 numeric components of 1-6 digits each');
  const changed = versionFiles(dir);
  const manifests = changed.map(json);
  const configPath = join(dir, 'release.config.json');
  const config = { ...json(configPath), last_release_version: adapterVersion };
  changed.forEach((path, i) => writeJson(path, { ...manifests[i], version: adapterVersion }));
  writeJson(configPath, config);
  changed.push(configPath);
  return { adapterVersion, releaseConfig: config, changed };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { 'adapter-version': { type: 'string' } } });
  const adapterVersion = values['adapter-version'] || process.env.ROVEWIRE_ADAPTER_VERSION ||
    process.env.ROVEWIRE_RELEASE_VERSION;
  assert.ok(adapterVersion,
    '--adapter-version, ROVEWIRE_ADAPTER_VERSION, or ROVEWIRE_RELEASE_VERSION is required');
  const result = bumpVersions({ dir: root, adapterVersion });
  console.log('Updated ' + result.changed.length + ' files to release version ' + adapterVersion);
}
