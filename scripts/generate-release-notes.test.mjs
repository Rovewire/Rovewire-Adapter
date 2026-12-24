import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildEnglishNotes,
  formatReleaseBody,
  generateReleaseNotes,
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

test('groupCommits groups conventional prefixes and links PR numbers with short hashes', () => {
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
  assert.ok(en.includes('## 0.0.1.26.1224.1'));
  assert.ok(en.includes('## Features'));
});

test('generateReleaseNotes uses GitHub Models on 200 and returns bilingual body', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '## 新功能\n\n- 支持断线重连 (#123)' } }] }),
    };
  };
  const r = await generateReleaseNotes({ commits, releaseVersion: '0.0.1.26.1224.1', token: 'tok_secret', fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://models.github.ai/inference/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok_secret');
  assert.equal(JSON.parse(calls[0].init.body).temperature, 0.2);
  assert.equal(r.source, 'model');
  assert.equal(r.releaseBody,
    '## 中文更新说明\n\n## 新功能\n\n- 支持断线重连 (#123)\n\n<details>\n<summary>English release notes (full commit list)</summary>\n\n' + r.enBody + '\n\n</details>\n');
});

test('generateReleaseNotes falls back non-blockingly on HTTP 500, thrown fetch, empty content, and missing token', async () => {
  const expectedFallbackSections = ['## 新功能', '## 问题修复', '## 其他改动'];
  const scenarios = [
    { token: 'secret-token-xyz', fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) },
    { token: 'secret-token-xyz', fetchImpl: async () => { throw new Error('network down'); } },
    { token: 'secret-token-xyz', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '   ' } }] }) }) },
  ];
  for (const s of scenarios) {
    const warnings = [];
    const r = await generateReleaseNotes({
      commits, releaseVersion: '0.0.1.26.1224.1', ...s, warn: m => warnings.push(m),
    });
    assert.equal(r.source, 'fallback');
    for (const h of expectedFallbackSections) assert.ok(r.zhBody.includes(h), 'missing heading ' + h);
    assert.ok(r.zhBody.includes('add gateway reconnect'));
    assert.ok(r.zhBody.includes('fix window focus crash'));
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0].includes('secret-token-xyz'));
    assert.ok(r.releaseBody.startsWith('## 中文更新说明\n\n'));
  }
  let fetchCalls = 0;
  const offline = await generateReleaseNotes({
    commits, releaseVersion: '0.0.1.26.1224.1', token: '', fetchImpl: async () => { fetchCalls++; },
  });
  assert.equal(offline.source, 'fallback');
  assert.equal(fetchCalls, 0);
});

test('isReleaseTag excludes fixed pointer and per-adapter tags and CLI writes all three files offline', t => {
  assert.equal(isReleaseTag('adapters-v26.1224.1'), true);
  assert.equal(isReleaseTag('v0.0.1.26.1224.1'), true);
  assert.equal(isReleaseTag('adapter-index-v1'), false);
  assert.equal(isReleaseTag('adapter-pi-v26.1224.1'), false);
  const dir = mkdtempSync(join(tmpdir(), 'notes-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commitsPath = join(dir, 'commits.json');
  writeFileSync(commitsPath, JSON.stringify(commits));
  execFileSync(process.execPath, [join(root, 'scripts/generate-release-notes.mjs'),
    '--release-version', '0.0.1.26.1224.1', '--out-dir', join(dir, 'out'), '--commits-json', commitsPath],
  { env: { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '' }, stdio: 'pipe' });
  const out = join(dir, 'out');
  assert.ok(readFileSync(join(out, 'CHANGELOG.md'), 'utf8').startsWith('# Changelog\n\n## 0.0.1.26.1224.1'));
  assert.ok(readFileSync(join(out, 'CHANGELOG.zh-CN.md'), 'utf8').includes('## 新功能'));
  assert.ok(readFileSync(join(out, 'release-notes.md'), 'utf8').includes('<summary>English release notes (full commit list)</summary>'));
});
