import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const root = join(import.meta.dirname, '..');
export const ids = ['codex', 'claude-code', 'antigravity', 'dsh', 'pi'];
export const ADAPTER_VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/;
export const RELEASE_VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){5}$/;
export const json = file => JSON.parse(readFileSync(file, 'utf8'));

export function adapterVersion() {
  const adapter = process.env.ROVEWIRE_ADAPTER_VERSION;
  const release = process.env.ROVEWIRE_RELEASE_VERSION;
  if (adapter) {
    assert.match(adapter, ADAPTER_VERSION_RE,
      'ROVEWIRE_ADAPTER_VERSION must have 1-6 numeric components of 1-6 digits each');
  }
  if (release) {
    assert.match(release, RELEASE_VERSION_RE,
      'ROVEWIRE_RELEASE_VERSION must have six numeric components of 1-6 digits each');
  }
  if (adapter && release) {
    assert.equal(adapter, release, 'ROVEWIRE_ADAPTER_VERSION and ROVEWIRE_RELEASE_VERSION must match');
  }
  if (adapter) return adapter;
  if (release) return release;
  return json(join(root, 'packages', 'codex', 'adapter.json')).version || '0.0.1';
}

export function releaseVersion() {
  const v = process.env.ROVEWIRE_RELEASE_VERSION;
  if (!v) return undefined;
  assert.match(v, RELEASE_VERSION_RE, 'ROVEWIRE_RELEASE_VERSION must be six numeric segments');
  return v;
}

export const filename = (id, version = adapterVersion()) => id + '-windows-x64-v' + version + '.zip';
// Six-part versions are public release versions with immutable aggregate tags
// v<version>. The checked-in 0.0.1 development baseline keeps its legacy
// adapters-v0.0.1 URLs so ordinary PR builds still match frozen catalog.json.
export const releaseURL = (id, version = adapterVersion()) => {
  assert.match(version, ADAPTER_VERSION_RE,
    'version must have 1-6 numeric components of 1-6 digits each');
  const tag = RELEASE_VERSION_RE.test(version) ? 'v' + version : 'adapters-v' + version;
  return 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/' + tag + '/' + filename(id, version);
};

const schemas = Object.fromEntries(['adapter', 'discovery', 'catalog'].map(name =>
  [name, json(join(root, 'schemas', name + '.schema.json'))]));

// Only the vocabulary used by our three checked-in 2020-12 schemas.
function matches(schema, value, rootSchema = schema) {
  const test = (child, item) => matches(child, item, rootSchema);
  if (schema.$ref) return test(rootSchema.$defs[schema.$ref.slice(8)], value);
  if ('const' in schema) return isDeepStrictEqual(schema.const, value);
  if (schema.enum) return schema.enum.includes(value);
  if (schema.oneOf) return schema.oneOf.filter(item => test(item, value)).length === 1;
  switch (schema.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        schema.required.every(key => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, item]) =>
          Object.hasOwn(schema.properties, key) && test(schema.properties[key], item));
    case 'array':
      return Array.isArray(value) && value.length >= schema.minItems &&
        value.every((item, i) => test(schema.items, item) &&
          (!schema.uniqueItems || !value.slice(0, i).some(other => isDeepStrictEqual(item, other))));
    case 'integer':
      return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
    case 'string':
      return typeof value === 'string' && value.length >= (schema.minLength ?? 0) &&
        (!schema.pattern || new RegExp(schema.pattern).test(value));
    default:
      throw new Error('Unsupported schema ' + JSON.stringify(schema));
  }
}

export function validateDiscovery(id, rule) {
  assert.ok(matches(schemas.discovery, rule), id + ': discovery schema');
  assert.equal(rule.agent_id, id);
  assert.equal(rule.platforms.length, 1);
  const [target] = rule.platforms;
  assert.deepEqual([target.os, target.arch, target.runtime_env], ['windows', 'x64', 'native']);
}

export function validateAdapter(id, adapter) {
  assert.ok(matches(schemas.adapter, adapter), id + ': adapter schema');
  assert.equal(adapter.agent_id, id);
  assert.equal(adapter.adapter_id, id);
  assert.deepEqual([adapter.platform, adapter.arch], ['windows', 'x64']);
  if (adapter.min_node_version !== undefined) {
    assert.equal(adapter.min_node_version, id === 'dsh' ? '24.9.0' : '22.19.0');
  }
  assert.equal(adapter.entry, 'launch.mjs');
}

export function readAdapter(id) {
  assert.ok(ids.includes(id), 'Unknown adapter');
  const dir = join(root, 'packages', id);
  const adapter = json(join(dir, 'adapter.json'));
  validateAdapter(id, adapter);
  assert.equal(adapter.version, json(join(dir, 'package.json')).version);
  return adapter;
}

export function validateCatalog(catalog, { urlFor = id => releaseURL(id) } = {}) {
  assert.ok(matches(schemas.catalog, catalog), 'catalog schema');
  for (const id of ids) {
    const { artifacts, qualification } = catalog.adapters[id];
    assert.equal(artifacts.length, 1);
    const [artifact] = artifacts;
    const adapter = readAdapter(id);
    assert.equal(catalog.catalog_version, adapter.version);
    assert.deepEqual([artifact.os, artifact.arch, artifact.runtime_env, artifact.entry, artifact.url],
      [adapter.platform, adapter.arch, 'native', adapter.entry, urlFor(id)], id);
    if (qualification.status === 'release_qualified') {
      assert.ok(qualification.supported_installations.length, id + ': missing qualified installations');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { catalog: { type: 'string' } } });
  for (const id of ids) {
    validateDiscovery(id, json(join(root, 'packages', id, 'discovery.json')));
    readAdapter(id);
  }
  validateCatalog(json(values.catalog ?? join(root, 'catalog.json')));
  console.log('Verified five discovery rules, adapter manifests and catalog');
}
