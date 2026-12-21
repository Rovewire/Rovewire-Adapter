import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function checkPath(name, seen) {
  for (const part of name.split('/')) {
    assert.ok(/^[A-Za-z0-9_@.-]+$/.test(part) && !part.endsWith('.') &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part), 'Unsafe ZIP path: ' + name);
  }
  assert.ok(!seen.has(name.toLowerCase()), 'Duplicate ZIP path: ' + name);
  seen.add(name.toLowerCase());
}

// One reproducible ZIP32 profile across Windows and Unix: STORE, ASCII paths,
// DOS 2000-01-01, regular files only. No extra fields, descriptors or comments.
export function pack(files) {
  const local = [], central = [], seen = new Set();
  let offset = 0;
  for (const name of [...files.keys()].sort()) {
    checkPath(name, seen);
    const data = files.get(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x2821, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE(0o100644 * 65536, 38);
    record.writeUInt32LE(offset, 42);
    local.push(header, Buffer.from(name), data);
    central.push(record, Buffer.from(name));
    offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export function inspect(bytes, required) {
  const files = new Map();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const start = offset + 30;
    const data = start + bytes.readUInt16LE(offset + 26);
    const name = bytes.toString('utf8', start, data);
    offset = data + bytes.readUInt32LE(offset + 18);
    assert.ok(offset <= bytes.length && !files.has(name), 'Invalid ZIP member');
    files.set(name, bytes.subarray(data, offset));
  }
  // Reconstruct before extraction. Any altered attributes (including symlinks),
  // disagreeing directory paths, offsets, sizes, CRCs or trailing data fail.
  assert.ok(pack(files).equals(bytes), 'Noncanonical or corrupt ZIP');
  for (const name of required) assert.ok(files.get(name)?.length, 'Missing ZIP entry: ' + name);
  return files;
}

// Call only with a fresh directory and members returned by inspect().
export function extract(files, directory) {
  mkdirSync(directory);
  for (const [name, data] of files) {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { flag: 'wx' });
  }
}

export function publish(output, name, bytes) {
  const digest = sha256(bytes) + '  ' + name;
  writeFileSync(join(output, name), bytes);
  writeFileSync(join(output, name + '.sha256'), digest + '\n');
  console.log(digest);
}
