import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { createMacDmg } from './package-macos-dmg.mjs';

const options = parseOptions(process.argv.slice(2));
const root = resolve(import.meta.dirname, '..');
const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const releaseDir = resolve(options.outputDir);
const appPath = resolve(releaseDir, 'Antigravity Hub.app');
const contents = resolve(appPath, 'Contents');
const executable = resolve(contents, 'MacOS', 'Antigravity Hub');
const resources = resolve(contents, 'Resources');
const worker = resolve(resources, 'Antigravity Hub Worker');
const launcherSource = resolve(root, 'src', 'macos-launcher.swift');
const swiftArchitecture = options.architecture === 'x64' ? 'x86_64' : 'arm64';
const inputExecutable = resolve(options.inputExecutable);
const dmgPath = resolve(
  releaseDir,
  `Antigravity-Hub-${packageJson.version}-macos-${options.architecture}.dmg`
);

assertArchitecture(inputExecutable, swiftArchitecture);
await rm(appPath, { recursive: true, force: true });
await mkdir(resolve(contents, 'MacOS'), { recursive: true });
await mkdir(resources, { recursive: true });

await cp(inputExecutable, worker);
// 将 Swift 编译中间产物放入系统临时目录，避免污染仓库 build/
const launcherTempDir = await mkdtemp(join(tmpdir(), `aq-macos-launcher-${options.architecture}-`));
try {
  const launcher = join(launcherTempDir, 'macos-launcher');
  execFileSync(
    '/usr/bin/xcrun',
    [
      'swiftc',
      '-target',
      `${swiftArchitecture}-apple-macos12.0`,
      '-O',
      launcherSource,
      '-o',
      launcher,
    ],
    { stdio: 'inherit' }
  );
  await cp(launcher, executable);
} finally {
  await rm(launcherTempDir, { recursive: true, force: true });
}

await cp(resolve(root, 'assets', 'AppIcon.icns'), resolve(resources, 'AppIcon.icns'));
await cp(resolve(options.nodeLicense), resolve(resources, 'NODE_LICENSE.txt'));
await writeFile(resolve(contents, 'Info.plist'), infoPlist(packageJson.version));

execFileSync('/bin/chmod', ['755', executable, worker]);
const DEFAULT_SIGNING_IDENTITY = 'macOS Release';
const signingKeychain = String(process.env.MACOS_SIGNING_KEYCHAIN || '').trim();

function resolveSigningIdentity() {
  const fromEnv = String(process.env.MACOS_SIGNING_IDENTITY || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const args = ['find-identity', '-v', '-p', 'codesigning'];
    if (signingKeychain) {
      args.push(signingKeychain);
    }
    const out = execFileSync('/usr/bin/security', args, {
      encoding: 'utf8',
    });
    // 精确匹配有效证书并取 SHA-1 指纹，避免同机存在同名/过期证书时 codesign 报 ambiguous
    for (const line of out.split(/\r?\n/)) {
      const match = line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/);
      if (match && match[2] === DEFAULT_SIGNING_IDENTITY) {
        return match[1];
      }
    }
  } catch {}
  return '-';
}

const signingIdentity = resolveSigningIdentity();
const signTarget = (targetPath, extraArgs = []) => {
  const args = ['--force'];
  if (signingKeychain) {
    args.push('--keychain', signingKeychain);
  }
  args.push(...extraArgs, '--sign', signingIdentity, targetPath);
  execFileSync('/usr/bin/codesign', args, { stdio: 'inherit' });
};
// Sign inner worker first, then the outer .app bundle so both carry the same stable identity.
signTarget(worker);
signTarget(appPath);
await createMacDmg({ appPath, dmgPath });

console.log(dmgPath);

function parseOptions(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === '--architecture') values.architecture = args[++index];
    if (key === '--input-executable') values.inputExecutable = args[++index];
    if (key === '--node-license') values.nodeLicense = args[++index];
    if (key === '--output-dir') values.outputDir = args[++index];
  }
  if (
    !values.inputExecutable ||
    !values.nodeLicense ||
    !values.outputDir ||
    !['arm64', 'x64'].includes(values.architecture)
  ) {
    throw new Error('macOS 打包参数不完整');
  }
  return values;
}

function assertArchitecture(filePath, expectedArchitecture) {
  const architectures = execFileSync('/usr/bin/lipo', ['-archs', filePath], {
    encoding: 'utf8',
  })
    .trim()
    .split(/\s+/);
  if (architectures.length !== 1 || architectures[0] !== expectedArchitecture) {
    throw new Error(
      `macOS ${options.architecture} Worker 架构不匹配：${architectures.join(' ') || '未知'}`
    );
  }
}

function infoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleExecutable</key><string>Antigravity Hub</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>com.git-blame-cat.antigravity-hub</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Antigravity Hub</string>
  <key>CFBundleDisplayName</key><string>Antigravity Hub</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}
