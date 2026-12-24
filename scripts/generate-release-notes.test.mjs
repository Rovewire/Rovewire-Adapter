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

const INDEX_LINE = '**Languages / 语言：** [English](#release-notes-en) · [简体中文](#release-notes-zh)';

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

test('formatReleaseBody renders English first, Chinese second, and supports an added third language', () => {
  const body = formatReleaseBody({ zhBody: '### 新功能\n\n- 支持重连', enBody: '### Features\n\n- Reconnect' });
  assert.equal(body,
    INDEX_LINE + '\n\n' +
    '<a id="release-notes-en"></a>\n## English release notes\n\n### Features\n\n- Reconnect\n\n' +
    '<a id="release-notes-zh"></a>\n## 简体中文更新说明\n\n### 新功能\n\n- 支持重连\n');
  assert.ok(body.startsWith(INDEX_LINE + '\n\n'));
  assert.ok(body.indexOf('release-notes-en') < body.indexOf('release-notes-zh'));
  assert.ok(!body.includes('<details>'));

  const ja = { id: 'release-notes-ja', label: '日本語', heading: '日本語リリースノート', body: '### 新機能\n\n- 再接続' };
  const sections = [
    { id: 'release-notes-en', label: 'English', heading: 'English release notes', body: '### Features\n\n- Reconnect' },
    { id: 'release-notes-zh', label: '简体中文', heading: '简体中文更新说明', body: '### 新功能\n\n- 支持重连' },
  ];
  sections.push(ja);
  for (const formatted of [formatReleaseBody(sections), formatReleaseBody({ sections }), formatReleaseBody({
    zhBody: '### 新功能\n\n- 支持重连', enBody: '### Features\n\n- Reconnect', extraSections: [ja],
  })]) {
    assert.ok(formatted.startsWith(
      INDEX_LINE + ' · [日本語](#release-notes-ja)\n\n'));
    const jaAnchor = '<a id="release-notes-ja"></a>\n## 日本語リリースノート\n\n### 新機能';
    assert.ok(formatted.includes(jaAnchor));
    assert.ok(formatted.indexOf('id="release-notes-zh"') < formatted.indexOf('id="release-notes-ja"'));
  }
});

test('generateReleaseNotes uses GitHub Models JSON text on 200 and returns English-first bilingual body', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '### 新功能\n\n- 支持断线重连 (#123)' } }] }),
    };
  };
  const r = await generateReleaseNotes({ commits, releaseVersion: '0.0.1.26.1224.1', token: 'tok_secret', fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://models.github.ai/inference/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok_secret');
  assert.equal(calls[0].init.headers.Accept, 'application/json');
  assert.equal(JSON.parse(calls[0].init.body).temperature, 0.2);
  assert.equal(r.source, 'model');
  assert.equal(r.releaseBody, formatReleaseBody({ zhBody: r.zhBody, enBody: r.enBody }));
  assert.ok(r.releaseBody.startsWith(INDEX_LINE));
  assert.ok(r.releaseBody.indexOf('id="release-notes-en"') < r.releaseBody.indexOf('id="release-notes-zh"'));
});

test('generateReleaseNotes honors RELEASE_NOTES_MODEL_URL without changing the default endpoint', async () => {
  const previous = process.env.RELEASE_NOTES_MODEL_URL;
  process.env.RELEASE_NOTES_MODEL_URL = 'https://models.example.test/v1/chat/completions';
  try {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '### 新功能\n\n- 自定义模型端点' } }] }),
      };
    };
    const r = await generateReleaseNotes({ commits, releaseVersion: '0.0.1.26.1224.1', token: 'tok', fetchImpl });
    assert.equal(r.source, 'model');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://models.example.test/v1/chat/completions');
    assert.equal(calls[0].init.headers.Accept, 'application/json');
  } finally {
    if (previous === undefined) delete process.env.RELEASE_NOTES_MODEL_URL;
    else process.env.RELEASE_NOTES_MODEL_URL = previous;
  }
});

test('generateReleaseNotes falls back non-blockingly on HTTP 500, network error, empty content, non-JSON OK, and missing token', async () => {
  const expectedFallbackSections = ['新功能', '问题修复', '其他改动'];
  const scenarios = [
    { token: 'secret-token-xyz', fetchImpl: async () => ({ ok: false, status: 500, text: async () => '{}' }) },
    { token: 'secret-token-xyz', fetchImpl: async () => { throw new Error('network down'); } },
    { token: 'secret-token-xyz', fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '   ' } }] }) }) },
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
    assert.ok(r.releaseBody.startsWith(INDEX_LINE));
  }

  const nonJsonWarnings = [];
  const nonJson = await generateReleaseNotes({
    commits, releaseVersion: '0.0.1.26.1224.1', token: 'secret-token-xyz',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'OK secret-token-xyz' }),
    warn: m => nonJsonWarnings.push(m),
  });
  assert.equal(nonJson.source, 'fallback');
  assert.equal(nonJsonWarnings.length, 1);
  assert.ok(nonJsonWarnings[0].includes('GitHub Models returned non-JSON response'));
  assert.ok(!nonJsonWarnings[0].includes('secret-token-xyz'));
  assert.ok(!nonJsonWarnings[0].includes('OK secret'));

  let fetchCalls = 0;
  const offline = await generateReleaseNotes({
    commits, releaseVersion: '0.0.1.26.1224.1', token: '', fetchImpl: async () => { fetchCalls++; },
  });
  assert.equal(offline.source, 'fallback');
  assert.equal(fetchCalls, 0);
});

test('isReleaseTag excludes fixed pointer and per-adapter tags and CLI writes separate English/Chinese files', t => {
  assert.equal(isReleaseTag('adapters-v26.1224.1'), true);
  assert.equal(isReleaseTag('v0.0.1.26.1224.1'), true);
  assert.equal(isReleaseTag('adapter-index-v1'), false);
  assert.equal(isReleaseTag('adapter-pi-v26.1224.1'), false);
  assert.equal(isReleaseTag('adapter-pi-v0.0.1.26.1224.1'), false);
  assert.equal(isReleaseTag('v0.0.1.26.1224.1'), true);
  assert.equal(isReleaseTag('adapters-v0.0.1'), true);
  const dir = mkdtempSync(join(tmpdir(), 'notes-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commitsPath = join(dir, 'commits.json');
  writeFileSync(commitsPath, JSON.stringify(commits));
  execFileSync(process.execPath, [join(root, 'scripts/generate-release-notes.mjs'),
    '--release-version', '0.0.1.26.1224.1', '--out-dir', join(dir, 'out'), '--commits-json', commitsPath],
  { env: { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '' }, stdio: 'pipe' });
  const out = join(dir, 'out');
  const en = readFileSync(join(out, 'CHANGELOG.md'), 'utf8');
  const zh = readFileSync(join(out, 'CHANGELOG.zh-CN.md'), 'utf8');
  const release = readFileSync(join(out, 'release-notes.md'), 'utf8');
  assert.ok(en.startsWith('### Features\n'));
  assert.ok(!en.includes('新功能'));
  assert.ok(zh.includes('新功能'));
  assert.ok(!zh.includes('<a id='));
  assert.ok(release.startsWith(INDEX_LINE + '\n\n'));
  assert.ok(release.includes('<a id="release-notes-en"></a>\n## English release notes'));
  assert.ok(release.includes('<a id="release-notes-zh"></a>\n## 简体中文更新说明'));
});
