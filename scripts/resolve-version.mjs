import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const GIT_PATCH_OFFSET = 219;

// 基于 package.json 基线与 Git 提交总数生成单源递增版本号，确保本地与 CI 一致。
export function resolveVersion() {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(pkg.version || '').trim());
  if (!match) throw new Error(`package.json 版本号无效: ${pkg.version}`);
  const [, major, minor, basePatchRaw] = match;
  const basePatch = Number.parseInt(basePatchRaw, 10);
  let commitCount = 0;
  try {
    commitCount =
      Number.parseInt(
        execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        10
      ) || 0;
  } catch {
    commitCount = 0;
  }
  const patch = Math.max(basePatch, commitCount + GIT_PATCH_OFFSET);
  return `${major}.${minor}.${patch}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${resolveVersion()}\n`);
}
