import { join } from 'node:path';
import { sessionHostIds } from './adapter-ids.mjs';
import { commonPackage, runtimeEntries, runtimePackage, sessionHostSources, sourceBytes } from './adapter-archive.mjs';
import { encode, pack, publish } from './archive.mjs';
import { filename, readAdapter, root } from './validate-contracts.mjs';

// Distribution tests exercise metadata, ZIP membership and byte preservation
// without installing a compiler. The isolated builder tests the real imports.
export function fixtureFiles(adapter) {
  const prefix = 'node_modules/@rovewire-labs/common/';
  const common = commonPackage();
  const files = new Map([
    ['adapter.json', encode(adapter)],
    ['package.json', encode(runtimePackage(adapter))],
    ['launch.mjs', sourceBytes(join(root, 'scripts/launch.mjs'))],
    ['licenses/Apache-2.0.txt', sourceBytes(join(root, 'LICENSE'))],
    [prefix + 'package.json', encode(common)],
  ]);
  for (const file of Object.values(common.exports)) {
    files.set(prefix + file.slice(2), Buffer.from('export {};\n'));
  }
  if (sessionHostIds.includes(adapter.agent_id)) {
    for (const [name, bytes] of sessionHostSources()) files.set(name, bytes);
  } else {
    for (const file of runtimeEntries(adapter.agent_id)) files.set(file, Buffer.from('export {};\n'));
  }
  return files;
}

export function writeSourceZip(dir, id) {
  const adapter = readAdapter(id);
  publish(dir, filename(id, adapter.version), pack(fixtureFiles(adapter)));
  return adapter;
}
