import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_REPOSITORY = 'Rovewire/Rovewire-Adapter';
const MODEL_URL = 'https://models.github.ai/inference/chat/completions';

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

export function buildFallbackChineseNotes(groups) {
  const fill = items => items && items.length ? items.map(i => i.line).join('\n') : '- 无';
  const other = [...(groups['## Performance'] || []), ...(groups['## Documentation'] || []), ...(groups['## Other Changes'] || [])];
  return [
    '### 新功能\n\n' + fill(groups['## Features']),
    '### 问题修复\n\n' + fill(groups['## Bug Fixes']),
    '### 其他改动\n\n' + fill(other),
  ].join('\n\n');
}

export function releaseNoteSections({ zhBody, enBody }) {
  return [
    { id: 'release-notes-en', label: 'English', heading: 'English release notes', body: enBody.trim() },
    { id: 'release-notes-zh', label: '简体中文', heading: '简体中文更新说明', body: zhBody.trim() },
  ];
}

// Accepts an ordered sections array, { sections }, or { zhBody, enBody, extraSections }.
// Each section is { id, label, heading, body }; new languages only need one extra section.
export function formatReleaseBody(options) {
  let sections;
  if (Array.isArray(options)) {
    sections = options;
  } else if (Array.isArray(options?.sections)) {
    sections = options.sections;
  } else {
    assert.ok(options && typeof options.zhBody === 'string' && typeof options.enBody === 'string',
      'zhBody and enBody strings are required');
    sections = [...releaseNoteSections(options), ...(options.extraSections || [])];
  }
  assert.ok(sections.length > 0, 'At least one release notes section is required');
  for (const section of sections) {
    assert.match(section.id, /^[a-z0-9-]+$/i, 'Section id must be a safe HTML anchor id');
    assert.ok(section.label && section.heading && typeof section.body === 'string' && section.body.trim(),
      'Section label, heading, and non-empty body are required');
  }
  const index = '**Languages / 语言：** ' +
    sections.map(section => '[' + section.label + '](#' + section.id + ')').join(' · ');
  const blocks = sections.map(section =>
    '<a id="' + section.id + '"></a>\n## ' + section.heading + '\n\n' + section.body.trim());
  return index + '\n\n' + blocks.join('\n\n') + '\n';
}

const SYSTEM_PROMPT = [
  '你是 Rovewire 产品的发版说明撰写助手。请将用户提供的英文 commit / PR 列表整理成面向最终用户的简体中文更新说明。',
  '要求：',
  '1. 按「新功能」「问题修复」「改进与维护」组织小节，使用 Markdown 三级标题（例如 ### 新功能、### 问题修复、### 改进与维护），无内容的小节可省略。',
  '2. 将琐碎的 chore、格式化、测试、CI 调整合并成一条概括性说明，突出用户可感知的功能与修复。',
  '3. 保留关键条目的 PR 编号引用（如 #123）和必要的短哈希，严禁编造输入中没有的功能或修复。',
  '4. 只输出 Markdown 正文，不要输出寒暄、解释或代码围栏。',
].join('\n');

export async function generateReleaseNotes({
  commits,
  releaseVersion,
  repository = DEFAULT_REPOSITORY,
  token = process.env.GITHUB_TOKEN,
  fetchImpl = globalThis.fetch,
  model = process.env.RELEASE_NOTES_MODEL || 'openai/gpt-4o-mini',
  modelUrl = process.env.RELEASE_NOTES_MODEL_URL || MODEL_URL,
  warn = (...args) => console.warn(...args),
  timeoutMs = 60000,
}) {
  const groups = groupCommits(commits, { repository });
  const enBody = buildEnglishNotes({ commits, releaseVersion, repository });
  const fallbackZh = buildFallbackChineseNotes(groups);
  const finish = (zhBody, source) => {
    const cleanZh = zhBody.trim();
    return { zhBody: cleanZh, enBody, releaseBody: formatReleaseBody({ zhBody: cleanZh, enBody }), source };
  };

  if (!token) {
    warn('Release notes model skipped: GITHUB_TOKEN is not set; using rule-based Chinese fallback');
    return finish(fallbackZh, 'fallback');
  }

  try {
    const response = await fetchImpl(modelUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: enBody },
        ],
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ok = response && (response.ok !== undefined
      ? response.ok
      : response.status >= 200 && response.status < 300);
    if (!ok) throw new Error('GitHub Models returned HTTP ' + (response ? response.status : 'unknown'));
    const raw = await response.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('GitHub Models returned non-JSON response');
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('GitHub Models returned empty content');
    return finish(content, 'model');
  } catch (error) {
    const safeMessage = String(error && error.message ? error.message : error).replaceAll(token, '[redacted]').slice(0, 200);
    warn('Release notes model unavailable (' + safeMessage + '); using rule-based Chinese fallback');
    return finish(fallbackZh, 'fallback');
  }
}

export function isReleaseTag(tag) {
  if (tag === 'adapter-index-v1' || /^adapter-.+-v\d/.test(tag)) return false;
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
  const result = await generateReleaseNotes({
    commits,
    releaseVersion: values['release-version'],
    repository,
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  });
  const outDir = values['out-dir'];
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'CHANGELOG.md'), result.enBody + '\n');
  writeFileSync(join(outDir, 'CHANGELOG.zh-CN.md'), result.zhBody + '\n');
  writeFileSync(join(outDir, 'release-notes.md'), result.releaseBody);
  console.log(JSON.stringify({ source: result.source, outDir }));
}
