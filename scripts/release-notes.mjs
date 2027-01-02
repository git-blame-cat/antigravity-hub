import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVersion } from './resolve-version.mjs';

const root = resolve(import.meta.dirname, '..');
const SKIP_TYPES = new Set(['ci', 'build', 'chore', 'docs', 'test', 'tests', 'style', 'revert']);
const SKIP_SCOPES = new Set(['ci', 'build', 'chore', 'docs', 'doc', 'test', 'tests', 'style', 'signing', 'release', 'deps', 'workflow']);
const SKIP_PREFIXES = ['merge ', 'revert ', 'bump version', 'release ', 'wip'];
const COMMIT_PREFIX_RE = /^([a-zA-Z]+)(?:\(([^)]*)\))?!?:\s*(.+)$/;
const LEADING_VER_RE = /^v?\d+\.\d+(?:\.\d+)*\s*[:：\-—]?\s*/;
const TRAILING_VER_RE = /\s*[\(（]v?\d+\.\d+(?:\.\d+)*[\)）]\s*$/;
const TRAILING_BUMP_RE = /(?:[，,、；;]\s*|\s*并\s*)(?:升级?(?:版本号)?至|升至|发布)\s*v?\d+\.\d+(?:\.\d+)*\s*$/;

function runCmd(bin, args) {
  try {
    return execFileSync(bin, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function commitExists(ref) {
  return Boolean(ref && runCmd('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]));
}

function resolvePrevTag(currentTag) {
  const repo = String(process.env.GITHUB_REPOSITORY || '').trim();
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  if (repo && token) {
    const raw = runCmd('gh', [
      'release', 'list', '--repo', repo,
      '--exclude-drafts', '--exclude-pre-releases',
      '--limit', '15', '--json', 'tagName',
    ]);
    if (raw) {
      try {
        for (const item of JSON.parse(raw)) {
          const cand = String(item?.tagName || '').trim();
          if (cand && cand !== currentTag && /^v\d+\.\d+\.\d+$/.test(cand) && commitExists(cand)) {
            return cand;
          }
        }
      } catch {}
    }
  }
  for (const line of runCmd('git', ['tag', '--merged', 'HEAD^', '--sort=-creatordate']).split(/\r?\n/)) {
    const cand = line.trim();
    if (cand && cand !== currentTag && /^v\d+\.\d+\.\d+$/.test(cand) && commitExists(cand)) {
      return cand;
    }
  }
  return '';
}

function classifyAndClean(subject) {
  const s = String(subject || '').trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (SKIP_PREFIXES.some((p) => low.startsWith(p))) return null;

  let bucket = '优化';
  let text = s;
  const match = COMMIT_PREFIX_RE.exec(s);
  if (match) {
    const ctype = match[1].toLowerCase();
    const scope = (match[2] || '').trim().toLowerCase();
    if (SKIP_TYPES.has(ctype)) return null;
    if (scope && scope.split(/[,/]/).some((part) => SKIP_SCOPES.has(part.trim()))) return null;
    if (ctype === 'feat') bucket = '新增';
    else if (ctype === 'fix') bucket = '修复';
    else if (['perf', 'refactor', 'enhance', 'improve', 'ui'].includes(ctype)) bucket = '优化';
    else return null;
    text = match[3].trim();
  } else {
    if (/^(?:ci|build|chore|docs|test|style|release)\b/.test(low)) return null;
    if (/[修复解决修正]/.test(s) && /(?:修复|解决|修正)/.test(s)) bucket = '修复';
    else if (/(?:新增|支持|添加|上线|引入)/.test(s)) bucket = '新增';
  }

  text = text.replace(LEADING_VER_RE, '').replace(TRAILING_VER_RE, '').replace(TRAILING_BUMP_RE, '').trim();
  if (text.length < 2) return null;
  return { bucket, text };
}

// 统一生成单源可读更新日志（优先手写 docs/releases/<version>.md，否则按上个正式 tag 区间过滤清洗分类）
export function resolveReleaseNotes(version = resolveVersion()) {
  const overridePath = resolve(root, 'docs', 'releases', `${version}.md`);
  try {
    const manual = readFileSync(overridePath, 'utf8').trim();
    if (manual) return `${manual}\n`;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const prevTag = resolvePrevTag(`v${version}`);
  const logArgs = prevTag
    ? ['log', '--no-merges', '--pretty=format:%s', `${prevTag}..HEAD`]
    : ['log', '--no-merges', '-n', '20', '--pretty=format:%s'];
  const groups = { 新增: [], 修复: [], 优化: [] };
  const seen = new Set();
  let total = 0;
  let overflow = 0;

  for (const line of runCmd('git', logArgs).split(/\r?\n/)) {
    const parsed = classifyAndClean(line);
    if (!parsed) continue;
    const key = parsed.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (total < 12) {
      groups[parsed.bucket].push(parsed.text);
      total += 1;
    } else {
      overflow += 1;
    }
  }

  let body = '• 常规稳定性与构建维护更新';
  if (total > 0) {
    const parts = ['新增', '修复', '优化']
      .filter((k) => groups[k].length > 0)
      .map((k) => [`【${k}】`, ...groups[k].map((item) => `• ${item}`)].join('\n'));
    body = parts.join('\n\n') + (overflow > 0 ? `\n\n• 以及其余 ${overflow} 项细节优化` : '');
  }
  return `# ${version}\n\n${body}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(resolveReleaseNotes(process.argv[2] || resolveVersion()));
}
