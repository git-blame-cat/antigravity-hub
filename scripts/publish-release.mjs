import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const root = resolve(import.meta.dirname, '..');
const options = parseArgs(process.argv.slice(2));
const platform = options.platform;
if (!['macos', 'windows'].includes(platform)) {
  throw new Error(`--platform 仅支持 macos 或 windows，实际收到: ${platform || '(空)'}`);
}

const repo = process.env.GITHUB_REPOSITORY || '';
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const sha = process.env.GITHUB_SHA || '';
if (!repo || !token) {
  throw new Error('缺少 GITHUB_REPOSITORY 或 GH_TOKEN 环境变量');
}

const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const version = String(packageJson.version || '').trim();
if (!VERSION_RE.test(version)) {
  throw new Error(`package.json 版本号无效: ${version}`);
}
const tag = `v${version}`;
const title = `Antigravity Hub ${version}`;
const defaultNotesFile = resolve(root, 'docs', 'releases', `${version}.md`);
let notesFile = defaultNotesFile;
if (!existsSync(defaultNotesFile)) {
  const tempNotesDir = await mkdtemp(join(tmpdir(), 'ag-hub-notes-'));
  notesFile = join(tempNotesDir, `${version}.md`);
  let gitLog = '';
  try {
    gitLog = execFileSync('git', ['log', '-n', '10', '--pretty=format:- %s'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    gitLog = '- 常规更新与问题修复';
  }
  await writeFile(notesFile, `# ${version}\n\n${gitLog || '- 常规更新与问题修复'}\n`, 'utf8');
}

const githubRef = process.env.GITHUB_REF || '';
const githubRefName = process.env.GITHUB_REF_NAME || '';
if (githubRef.startsWith('refs/tags/') && githubRefName !== tag) {
  throw new Error(`Release tag 必须与 package.json 一致: ${tag} != ${githubRefName}`);
}

const MACOS_ASSETS = [
  `Antigravity-Hub-${version}-macos-arm64.dmg`,
  `Antigravity-Hub-${version}-macos-x64.dmg`,
];
const WINDOWS_ASSETS = [`Antigravity-Hub-${version}-windows-x64-Setup.exe`];
const ALL_PACKAGE_ASSETS = [...MACOS_ASSETS, ...WINDOWS_ASSETS];
const platformAssets = platform === 'macos' ? MACOS_ASSETS : WINDOWS_ASSETS;

if (options.checkSkip) {
  const release = fetchReleaseByTag(tag);
  const uploaded = getUploadedAssetSet(release);
  const skip = platformAssets.every((name) => uploaded.has(name));
  console.log(
    skip
      ? `Release ${tag} 已包含 ${platform} 全部资产，跳过重复构建。`
      : `Release ${tag} 尚未包含完整 ${platform} 资产，继续构建。`
  );
  await writeOutput('skip', skip ? 'true' : 'false');
  process.exit(0);
}

const assetsDir = resolve(options.assets || '');
if (!options.assets) {
  throw new Error('发布模式必须传入 --assets <dir>');
}
for (const name of platformAssets) {
  const info = await stat(join(assetsDir, name));
  if (!info.isFile() || info.size <= 0) {
    throw new Error(`待发布资产不存在或为空: ${name}`);
  }
}

// 使用 prerelease 作为多端汇总暂存态：GitHub 强制 tag 唯一（避免并发创建多个同名 draft），
// 且客户端更新器与 create-update-manifest.mjs 均会忽略 prerelease，待三包与 update.json 齐全后再转正式发布
ensureStagingRelease();

if (platform === 'macos') {
  const wonRace = await uploadMacosAssetsWithAtomicLock();
  if (!wonRace) {
    // 竞速落败：对端已上传 macOS 双包；补做一次收尾检查后正常退出
    await tryFinalizeRelease();
    process.exit(0);
  }
  cancelSiblingRuns();
} else {
  await uploadSingleAssetIdempotent(WINDOWS_ASSETS[0]);
}

await tryFinalizeRelease();

async function uploadMacosAssetsWithAtomicLock() {
  const release = fetchReleaseByTag(tag);
  const uploaded = getUploadedAssetSet(release);
  if (MACOS_ASSETS.every((name) => uploaded.has(name))) {
    console.log(`另一条 macOS 竞速任务已上传 ${tag} 双架构 DMG，本任务正常结束。`);
    return false;
  }

  // 以不带 --clobber 的 arm64 DMG 上传作为原子互斥锁，避免两个 macOS runner 互相覆盖资产
  const [arm64Name, x64Name] = MACOS_ASSETS;
  if (!uploaded.has(arm64Name)) {
    const res = runGh(['release', 'upload', tag, join(assetsDir, arm64Name), '--repo', repo], {
      allowFail: true,
    });
    if (!res.ok) {
      const after = getUploadedAssetSet(fetchReleaseByTag(tag));
      if (after.has(arm64Name)) {
        console.log(`竞速窗口内对端已抢先上传 ${arm64Name}，本任务按竞速落败正常结束。`);
        return false;
      }
      throw new Error(`上传 ${arm64Name} 失败: ${res.stderr || res.stdout}`);
    }
    console.log(`已赢得 macOS 竞速锁并上传 ${arm64Name}`);
  } else {
    // 仅 arm64 已存在而 x64 缺失：可能是对端正在传 x64，稍等 5 秒复核；若仍缺失且无活跃对端则接力补传
    await sleep(5000);
    const after = getUploadedAssetSet(fetchReleaseByTag(tag));
    if (after.has(x64Name)) {
      console.log(`对端已完成 ${x64Name} 上传，本任务正常结束。`);
      return false;
    }
    if (listActiveSiblingRunIds().length > 0) {
      console.log(`对端仍在运行且已持有 ${arm64Name}，等待其完成收尾，本任务正常结束。`);
      return false;
    }
    console.log(`检测到残留半成品（缺少 ${x64Name} 且无活跃对端），接力补传 ${x64Name}`);
  }

  await uploadSingleAssetIdempotent(x64Name);
  return true;
}

async function uploadSingleAssetIdempotent(name) {
  const current = getUploadedAssetSet(fetchReleaseByTag(tag));
  if (current.has(name)) {
    console.log(`Release ${tag} 已存在资产 ${name}，跳过重复上传。`);
    return;
  }
  const res = runGh(['release', 'upload', tag, join(assetsDir, name), '--repo', repo], {
    allowFail: true,
  });
  if (!res.ok) {
    const after = getUploadedAssetSet(fetchReleaseByTag(tag));
    if (after.has(name)) {
      console.log(`并发窗口内已存在资产 ${name}，复用既有资产。`);
      return;
    }
    throw new Error(`上传 ${name} 失败: ${res.stderr || res.stdout}`);
  }
  console.log(`已上传 ${name}`);
}

async function tryFinalizeRelease() {
  const release = fetchReleaseByTag(tag);
  if (!release) {
    throw new Error(`未找到 Release ${tag}`);
  }
  const uploaded = getUploadedAssetSet(release);
  const missing = ALL_PACKAGE_ASSETS.filter((name) => !uploaded.has(name));
  if (missing.length > 0) {
    console.log(`等待另一平台资产完成后再正式发布 ${tag}，当前缺少: ${missing.join(', ')}`);
    return;
  }
  if (!release.prerelease && !release.draft && uploaded.has('update.json')) {
    console.log(`Release ${tag} 已正式发布且包含 update.json，同步发布说明后结束。`);
    runGh([
      'release',
      'edit',
      tag,
      '--title',
      title,
      '--notes-file',
      notesFile,
      '--repo',
      repo,
    ]);
    return;
  }

  // 凑齐三平台包后，在临时目录准备全量资产并生成 update.json
  const stageDir = await mkdtemp(join(tmpdir(), `aq-release-finalize-${version}-`));
  try {
    for (const name of ALL_PACKAGE_ASSETS) {
      const localCandidate = join(assetsDir, name);
      if (await isNonEmptyFile(localCandidate)) {
        await cp(localCandidate, join(stageDir, name));
      } else {
        runGh([
          'release',
          'download',
          tag,
          '--pattern',
          name,
          '--dir',
          stageDir,
          '--clobber',
          '--repo',
          repo,
        ]);
      }
    }

    const manifestPath = join(stageDir, 'update.json');
    execFileSync(
      process.execPath,
      [
        resolve(root, 'scripts', 'create-update-manifest.mjs'),
        '--assets',
        stageDir,
        '--output',
        manifestPath,
        '--repository',
        repo,
      ],
      {
        cwd: root,
        stdio: 'inherit',
        env: { ...process.env, GITHUB_TOKEN: token },
      }
    );

    // 极短窗口内 macOS 与 Windows 可能同时进入收尾；重试上传 --clobber 与 edit 保证幂等
    await withRetry('上传 update.json', () => {
      runGh(['release', 'upload', tag, manifestPath, '--clobber', '--repo', repo]);
    });
    await withRetry(`正式发布 ${tag}`, () => {
      runGh([
        'release',
        'edit',
        tag,
        '--draft=false',
        '--prerelease=false',
        '--latest',
        '--title',
        title,
        '--notes-file',
        notesFile,
        '--repo',
        repo,
      ]);
    });
    console.log(`已汇总全部三平台安装包并正式发布 ${tag}`);
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

function ensureStagingRelease() {
  if (fetchReleaseByTag(tag)) return;
  const args = [
    'release',
    'create',
    tag,
    '--prerelease',
    '--title',
    title,
    '--notes-file',
    notesFile,
    '--repo',
    repo,
  ];
  if (sha) args.push('--target', sha);
  const res = runGh(args, { allowFail: true });
  if (!res.ok) {
    // 并发创建时仅当远端确实已存在同 tag Release 才放行
    if (fetchReleaseByTag(tag)) {
      console.log(`并发窗口内已存在暂存 Release ${tag}，直接复用。`);
      return;
    }
    throw new Error(`创建暂存 Release ${tag} 失败: ${res.stderr || res.stdout}`);
  }
  console.log(`已创建暂存 prerelease ${tag}`);
}

function listActiveSiblingRunIds() {
  if (!options.siblingWorkflow || !sha) return [];
  const res = runGh(
    [
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      options.siblingWorkflow,
      '--commit',
      sha,
      '--limit',
      '10',
      '--json',
      'databaseId,status',
    ],
    { allowFail: true }
  );
  if (!res.ok) return [];
  try {
    const runs = JSON.parse(res.stdout);
    const active = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
    return runs
      .filter((r) => active.has(String(r?.status || '')))
      .map((r) => String(r.databaseId))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function cancelSiblingRuns() {
  const ids = listActiveSiblingRunIds();
  for (const runId of ids) {
    console.log(
      `已成功上传 ${tag} macOS 双架构 DMG，取消同提交的另一条竞速任务: ${options.siblingWorkflow} (#${runId})`
    );
    runGh(['run', 'cancel', runId, '--repo', repo], { allowFail: true });
  }
}

function fetchReleaseByTag(releaseTag) {
  const res = runGh(['api', `repos/${repo}/releases/tags/${releaseTag}`], { allowFail: true });
  if (!res.ok) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function getUploadedAssetSet(release) {
  const names = new Set();
  if (!release || !Array.isArray(release.assets)) return names;
  for (const asset of release.assets) {
    if (asset?.name && asset.state === 'uploaded') {
      names.add(asset.name);
    }
  }
  return names;
}

function runGh(args, { allowFail = false } = {}) {
  try {
    const stdout = execFileSync('gh', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '' };
  } catch (error) {
    const stdout = String(error?.stdout || '');
    const stderr = String(error?.stderr || error?.message || '');
    if (allowFail) {
      return { ok: false, stdout, stderr };
    }
    throw new Error(`gh ${args.join(' ')} 失败: ${stderr || stdout}`);
  }
}

async function withRetry(label, fn, attempts = 3) {
  let lastError;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (i < attempts) {
        console.log(`${label} 第 ${i}/${attempts} 次失败，稍后重试: ${error.message}`);
        await sleep(2000 * i);
      }
    }
  }
  throw lastError;
}

async function writeOutput(key, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  await appendFile(out, `${key}=${value}\n`, 'utf8');
}

async function isNonEmptyFile(filePath) {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function parseArgs(args) {
  const values = { checkSkip: false };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === '--platform') values.platform = args[++index];
    else if (key === '--assets') values.assets = args[++index];
    else if (key === '--sibling-workflow') values.siblingWorkflow = args[++index];
    else if (key === '--check-skip') values.checkSkip = true;
    else throw new Error(`未知参数: ${key}`);
  }
  return values;
}
