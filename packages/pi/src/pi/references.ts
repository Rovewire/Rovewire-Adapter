import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { HostError } from '../errors.js';
import type { HostInputCandidate } from '../protocol.js';
const excludedDirectories = new Set(['node_modules', 'target', 'dist']);

function visiblePart(part: string): boolean {
  return part.length > 0 && !part.startsWith('.') && !/[\\:\u0000-\u001f\u007f]/.test(part);
}

export async function fileCandidates(workspace: string, query: string): Promise<HostInputCandidate[]> {
  const results: HostInputCandidate[] = [];
  const pending = [''];
  let scanned = 0;
  for (const directory of pending) {
    const entries = await readdir(join(workspace, directory), { withFileTypes: true }).catch((error) => {
      if (directory && ['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return [];
      throw new HostError('not_found', 'workspace files are unavailable');
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++scanned > 20_000) return results;
      if (!visiblePart(entry.name)) continue;
      const path = directory ? directory + '/' + entry.name : entry.name;
      if (Buffer.byteLength(path) > 512) continue;
      if (entry.isDirectory() && !excludedDirectories.has(entry.name)) pending.push(path);
      if (entry.isFile() && path.toLowerCase().includes(query)) {
        results.push({ id: path, label: path });
        if (results.length === 50) return results;
      }
    }
  }
  return results;
}
