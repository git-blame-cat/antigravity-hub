import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';

if (process.platform !== 'darwin') {
  throw new Error('package:macos:local 仅支持在 macOS 上运行');
}

const root = resolve(import.meta.dirname, '..');
const options = parseOptions(process.argv.slice(2));
const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const nodeVersion = await readWorkflowNodeVersion();
const outputDir = resolve(options.outputDir || resolve(root, 'release', `macos-${options.architecture}`));

const { nodeBinary, nodeLicense } = await ensureCachedNodeRuntime({
  nodeVersion,
  architecture: options.architecture,
});

const workDir = await mkdtemp(join(tmpdir(), `aq-local-pkg-${options.architecture}-`));
try {
  const seaWorker = join(workDir, 'worker');
  const stageOutDir = join(workDir, 'out');

  execFileSync(
    process.execPath,
    [resolve(root, 'scripts', 'build-sea.mjs'), '--node-binary', nodeBinary, '--output', seaWorker],
    { cwd: root, stdio: 'inherit' }
  );

  execFileSync(
    process.execPath,
    [
      resolve(root, 'scripts', 'package-macos.mjs'),
      '--architecture',
      options.architecture,
      '--input-executable',
      seaWorker,
      '--node-license',
      nodeLicense,
      '--output-dir',
      stageOutDir,
    ],
    { cwd: root, stdio: 'inherit' }
  );

  const dmgName = `Antigravity-Quota-Injector-${packageJson.version}-macos-${options.architecture}.dmg`;
  const stagedDmg = join(stageOutDir, dmgName);
  const finalDmg = join(outputDir, dmgName);

  // 本地交付仅保留最新单一版本产物，避免旧版本 DMG 与中间 .app 持续堆积
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  await moveFile(stagedDmg, finalDmg);

  if (options.keepApp) {
    const appName = 'Antigravity Quota Injector.app';
    await cp(join(stageOutDir, appName), join(outputDir, appName), { recursive: true });
  }

  console.log(finalDmg);
} finally {
  await rm(workDir, { recursive: true, force: true });
}

function parseOptions(args) {
  const defaultArch = process.arch === 'x64' ? 'x64' : 'arm64';
  const values = { architecture: defaultArch, keepApp: false };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === '--architecture') values.architecture = args[++index];
    if (key === '--output-dir') values.outputDir = args[++index];
    if (key === '--keep-app') values.keepApp = true;
  }
  if (!['arm64', 'x64'].includes(values.architecture)) {
    throw new Error(`不支持的 macOS 架构: ${values.architecture}`);
  }
  return values;
}

async function readWorkflowNodeVersion() {
  const workflowPath = resolve(root, '.github', 'workflows', 'build-packages.yml');
  const workflowText = await readFile(workflowPath, 'utf8');
  const match = workflowText.match(/NODE_RUNTIME_VERSION:\s*([0-9.]+)/);
  if (!match) {
    throw new Error(`未在 ${workflowPath} 中找到 NODE_RUNTIME_VERSION`);
  }
  return match[1];
}

async function ensureCachedNodeRuntime({ nodeVersion: version, architecture }) {
  const runtimeName = `node-v${version}-darwin-${architecture}`;
  const cacheDir = join(
    homedir(),
    'Library',
    'Caches',
    'antigravity-quota-injector',
    'node-runtimes',
    runtimeName
  );
  const nodeBinary = join(cacheDir, 'bin', 'node');
  const nodeLicense = join(cacheDir, 'LICENSE');

  if ((await fileExists(nodeBinary)) && (await fileExists(nodeLicense))) {
    return { nodeBinary, nodeLicense };
  }

  const archive = `${runtimeName}.tar.gz`;
  const baseUrl = `https://nodejs.org/dist/v${version}`;
  const dlDir = await mkdtemp(join(tmpdir(), 'aq-node-dl-'));
  try {
    const shasumsPath = join(dlDir, 'SHASUMS256.txt');
    const archivePath = join(dlDir, archive);
    console.log(`正在下载官方 Node.js v${version} (${architecture}) 到用户缓存...`);
    await downloadFile(`${baseUrl}/SHASUMS256.txt`, shasumsPath);
    await downloadFile(`${baseUrl}/${archive}`, archivePath);

    const shasums = await readFile(shasumsPath, 'utf8');
    const line = shasums.split(/\r?\n/).find((l) => l.endsWith(` ${archive}`));
    if (!line) throw new Error(`SHASUMS256.txt 中缺少 ${archive}`);
    const expectedHash = line.trim().split(/\s+/)[0].toLowerCase();
    const actualHash = createHash('sha256')
      .update(await readFile(archivePath))
      .digest('hex')
      .toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(`Node.js 压缩包 SHA-256 校验失败: ${actualHash} != ${expectedHash}`);
    }

    // 仅提取打包所需的 bin/node 与 LICENSE，不留压缩包和其余文档/头文件
    execFileSync(
      '/usr/bin/tar',
      ['-xzf', archivePath, '-C', dlDir, `${runtimeName}/bin/node`, `${runtimeName}/LICENSE`],
      { stdio: 'inherit' }
    );

    await rm(cacheDir, { recursive: true, force: true });
    await mkdir(dirname(nodeBinary), { recursive: true });
    await cp(join(dlDir, runtimeName, 'bin', 'node'), nodeBinary);
    await chmod(nodeBinary, 0o755);
    await cp(join(dlDir, runtimeName, 'LICENSE'), nodeLicense);
    return { nodeBinary, nodeLicense };
  } finally {
    await rm(dlDir, { recursive: true, force: true });
  }
}

async function downloadFile(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`下载失败 (${res.status}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(destPath, buf);
}

async function moveFile(src, dest) {
  try {
    await rename(src, dest);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await cp(src, dest);
    await rm(src, { force: true });
  }
}

async function fileExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
