import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isSea } from 'node:sea';

import { readAssetText, resolveSrcDir } from './daemon-config.mjs';

const TOP_LEVEL_CLIENT_ASSETS = ['formatting.mjs', 'i18n-zh.mjs', 'official-i18n-gate.mjs', 'codex-theme.css'];
let cachedClientBuild = null;
let cachedDevTemplate = null;

function collectClientSourceFiles(srcDir) {
  const files = TOP_LEVEL_CLIENT_ASSETS.map((name) => path.join(srcDir, name));
  const clientDir = path.join(srcDir, 'client');
  try {
    const entries = fs.readdirSync(clientDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i].isFile() && /\.(?:m?js|css)$/.test(entries[i].name)) {
        files.push(path.join(clientDir, entries[i].name));
      }
    }
  } catch {}
  return files;
}

function getClientAssetsSignature() {
  if (isSea()) return 'sea';
  const files = collectClientSourceFiles(resolveSrcDir());
  const parts = [];
  for (let i = 0; i < files.length; i += 1) {
    try {
      const st = fs.statSync(files[i], { throwIfNoEntry: false });
      parts.push(st ? `${st.mtimeMs}:${st.size}` : '0:0');
    } catch {
      parts.push('0:0');
    }
  }
  return parts.join('|');
}

function loadClientTemplate(assetsSig) {
  if (isSea()) {
    return readAssetText('client-inject.js');
  }
  if (cachedDevTemplate && cachedDevTemplate.assetsSig === assetsSig) {
    return cachedDevTemplate.template;
  }
  const srcDir = resolveSrcDir();
  const entry = path.join(srcDir, 'client', 'index.js');
  const req = createRequire(import.meta.url);
  const esbuildPkg = 'esbuild';
  const esbuild = req(esbuildPkg);
  const res = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    loader: { '.css': 'text' },
    logLevel: 'error',
  });
  const template = res.outputFiles[0].text;
  cachedDevTemplate = { assetsSig, template };
  return template;
}

export function buildClientScript({ codexTheme = true, zhUi = true } = {}) {
  const normTheme = Boolean(codexTheme);
  const normZh = Boolean(zhUi);
  const assetsSig = getClientAssetsSignature();
  const cacheKey = `${normTheme ? 1 : 0}|${normZh ? 1 : 0}|${assetsSig}`;
  if (cachedClientBuild && cachedClientBuild.cacheKey === cacheKey) {
    return { version: cachedClientBuild.version, script: cachedClientBuild.script };
  }
  const themeCss = normTheme ? readAssetText('codex-theme.css') : '';
  const clientTemplate = loadClientTemplate(assetsSig);
  const hash = crypto
    .createHash('sha256')
    .update(clientTemplate)
    .update(themeCss)
    .update(normZh ? '1' : '0')
    .digest('hex')
    .slice(0, 10);
  const version = `aq-${hash}`;
  const script = clientTemplate
    .replaceAll('__AQ_VERSION__', () => version)
    .replaceAll('__AQ_CODEX_THEME_CSS__', () => JSON.stringify(themeCss))
    .replaceAll('__AQ_ZH_UI__', () => (normZh ? 'true' : 'false'));
  cachedClientBuild = { cacheKey, version, script };
  return { version, script };
}
