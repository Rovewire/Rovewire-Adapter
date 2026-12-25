import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildEnglishNotes,
  groupCommits,
  isReleaseTag,
} from './generate-release-notes.mjs';
import { root } from './validate-contracts.mjs';

const commits = [
  { hash: 'abcdef1234567890', subject: 'feat(core): add gateway reconnect (#123)' },
  { hash: '1111111222222222', subject: 'fix(ui)!: fix window focus crash (#124)' },
  { hash: '2222222333333333', subject: 'perf: speed up startup (#125)' },
  { hash: '3333333444444444', subject: 'docs: update README (#126)' },
  { hash: '4444444555555555', subject: 'chore: bump deps (#127)' },
  { hash: '5555555666666666', subject: 'test: cover edge case', body: 'Closes #128' },
  { hash: '6666666777777777', subject: 'Merge pull request #129 from Rovewire/topic' },
];


test('groupCommits groups conventional prefixes and buildEnglishNotes uses inner H3 sections', () => {
  const groups = groupCommits(commits, { repository: 'Rovewire/Rovewire-Adapter' });
  assert.deepEqual(Object.keys(groups), [
    '## Features', '## Bug Fixes', '## Performance', '## Documentation', '## Other Changes',
  ]);
  assert.equal(groups['## Features'][0].line,
    '- add gateway reconnect (abcdef1) ([PR #123](https://github.com/Rovewire/Rovewire-Adapter/pull/123))');
  assert.equal(groups['## Bug Fixes'][0].pr, 124);
  assert.equal(groups['## Other Changes'].length, 3);
  assert.equal(groups['## Other Changes'][1].pr, 128);
  assert.equal(groups['## Other Changes'][2].pr, 129);
  assert.equal(groupCommits([{ hash: 'abc1234', subject: 'feat: only' }])['## Bug Fixes'], undefined);
  assert.deepEqual(Object.keys(groupCommits([{ hash: 'abc1234', subject: 'docs: x' }])), ['## Documentation']);
  const en = buildEnglishNotes({ commits, releaseVersion: '0.0.1.26.1224.1' });
  assert.ok(en.includes('### Features'));
  assert.ok(en.includes('### Bug Fixes'));
  assert.ok(!en.includes('<details>'));
});

test('only version releases are baselines', () => {
  assert.ok(isReleaseTag('v0.0.1.26.1224.1'));
  assert.ok(!isReleaseTag('adapter-pi-v0.0.1.26.1224.1'));
  assert.ok(!isReleaseTag('adapter-index-v1'));
});

test('CLI emits only the English body and changelog with hashes and links', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'commits.json');
  writeFileSync(input, JSON.stringify(commits));
  const out = join(dir, 'out');
  execFileSync(process.execPath, [join(import.meta.dirname, 'generate-release-notes.mjs'),
    '--release-version', '0.0.1.26.1225.1', '--commits-json', input, '--out-dir', out]);
  assert.deepEqual(readdirSync(out).sort(), ['CHANGELOG.md', 'release-notes.md']);
  for (const name of readdirSync(out)) {
    assert.equal(readFileSync(join(out, name), 'utf8'),
      'Platform: Windows AMD64 (x64)\n\n' + buildEnglishNotes({ commits }) + '\n');
  }
});
