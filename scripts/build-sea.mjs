import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';

import { build } from 'esbuild';
import { resolveVersion } from './resolve-version.mjs';
import { patchWindowsGuiSubsystem, stripWindowsAuthenticode } from './windows-sea-support.mjs';

const options = parseOptions(process.argv.slice(2));
const root = resolve(import.meta.dirname, '..');
const output = resolve(options.output);
const nodeBinary = resolve(options.nodeBinary);
const workDir = await mkdtemp(join(tmpdir(), `aq-sea-${process.platform}-${process.arch}-`));
const bundle = resolve(workDir, 'launcher.cjs');
const clientBundle = resolve(workDir, 'client-inject.js');
const configPath = resolve(workDir, 'sea-config.json');

await mkdir(dirname(output), { recursive: true });

try {
  await build({
    entryPoints: [resolve(root, 'src', 'client', 'index.js')],
    outfile: clientBundle,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    loader: { '.css': 'text' },
    sourcemap: false,
    minify: true,
    legalComments: 'none',
    logLevel: 'error',
  });

  await build({
    entryPoints: [resolve(root, 'src', 'launcher.mjs')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node26',
    external: ['esbuild'],
    sourcemap: false,
    minify: true,
    legalComments: 'none',
    define: {
      'import.meta.url': 'undefined',
    },
  });

  let targetExecutable = nodeBinary;
  if (process.platform === 'win32') {
    // 拷贝到临时目录先剥离官方 Node Authenticode，避免污染缓存的运行时且防止证书表错位
    targetExecutable = resolve(workDir, 'node-unsigned.exe');
    await copyFile(nodeBinary, targetExecutable);
    await stripWindowsAuthenticode(targetExecutable);
  }

  // 将单源 Git 版本号写入临时 package.json 作为 SEA 资产，避免修改受版本控制的 package.json
  const seaPackageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  seaPackageJson.version = resolveVersion();
  const seaPackageJsonPath = resolve(workDir, 'package.json');
  await writeFile(seaPackageJsonPath, `${JSON.stringify(seaPackageJson, null, 2)}\n`);

  await writeFile(
    configPath,
    JSON.stringify(
      {
        main: bundle,
        executable: targetExecutable,
        output,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
        assets: {
          'codex-theme.css': resolve(root, 'src', 'codex-theme.css'),
          'client-inject.js': clientBundle,
          'package.json': seaPackageJsonPath,
        },
      },
      null,
      2
    )
  );

  // 优先使用自带 LIEF 的宿主 Node 执行 --build-sea，以支持跨架构打包（如 Intel macOS 打包 arm64 SEA）；
  // 仅在宿主 Node 不含 LIEF（如本机 Homebrew Node）时回退使用目标官方 Node 二进制
  const seaBuilderNode =
    options.builderNode || (process.config?.variables?.node_use_lief ? process.execPath : nodeBinary);
  execFileSync(seaBuilderNode, ['--build-sea', configPath], {
    cwd: root,
    stdio: 'inherit',
  });

  if (process.platform === 'darwin') {
    await chmod(output, 0o755);
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', output], {
      stdio: 'inherit',
    });
  } else if (process.platform === 'win32') {
    await patchWindowsGuiSubsystem(output);
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}

function parseOptions(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === '--output') values.output = args[++index];
    if (key === '--node-binary') values.nodeBinary = args[++index];
    if (key === '--builder-node') values.builderNode = args[++index];
  }
  if (!values.output || !values.nodeBinary) {
    throw new Error('用法: build-sea.mjs --node-binary <node> --output <executable> [--builder-node <node>]');
  }
  return values;
}
