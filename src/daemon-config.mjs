import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAsset, isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';

import { readJsonSyncSafe, writeJsonAtomicSync } from './json-store.mjs';

export function resolveSrcDir() {
  if (typeof __dirname === 'string') return __dirname;
  return path.dirname(fileURLToPath(import.meta.url));
}

export function readAssetText(assetName) {
  if (isSea()) {
    return String(getAsset(assetName, 'utf8'));
  }
  return fs.readFileSync(path.join(resolveSrcDir(), assetName), 'utf8');
}

export function readPackageVersion() {
  try {
    if (isSea()) {
      return String(JSON.parse(getAsset('package.json', 'utf8')).version || '0.0.0');
    }
    const pkgPath = path.resolve(resolveSrcDir(), '..', 'package.json');
    return String(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

export function sendSystemNotification({ title = '', message = '' } = {}) {
  if (process.platform !== 'darwin' || process.env.NODE_TEST_CONTEXT) return;
  const cleanTitle = String(title || '').trim();
  const cleanMsg = String(message || '').trim();
  if (!cleanTitle || !cleanMsg) return;
  try {
    execFile(
      'osascript',
      [
        '-e',
        'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run',
        cleanTitle,
        cleanMsg,
      ],
      { timeout: 3000 },
      () => {}
    );
  } catch {}
}

export function getAppDataPaths(channel = 'stable') {
  const home = os.homedir();
  const isInsiders = channel === 'insiders';
  const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
  const geminiSubDir = isInsiders ? '.gemini/antigravity-insiders' : '.gemini/antigravity';

  let portFile;
  if (process.platform === 'darwin') {
    portFile = path.join(home, 'Library', 'Application Support', appDirName, 'DevToolsActivePort');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    portFile = path.join(appData, appDirName, 'DevToolsActivePort');
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    portFile = path.join(xdgConfig, appDirName, 'DevToolsActivePort');
  }

  const stateDir = path.join(home, geminiSubDir, 'antigravity-hub');
  return {
    channel,
    portFile,
    appSupportDir: path.dirname(portFile),
    conversationsDir: path.join(home, geminiSubDir, 'conversations'),
    stateDir,
    legacyStateDir: path.join(home, geminiSubDir, 'quota-injector'),
    accountsFile: path.join(stateDir, 'accounts.json'),
    groupsFile: path.join(stateDir, 'conversation-groups.json'),
    uiPrefsFile: path.join(stateDir, 'ui-prefs.json'),
    windowLayoutFile: path.join(stateDir, 'window-layout.json'),
  };
}

/**
 * 首次切换到 antigravity-hub 状态目录时，从旧 quota-injector 目录无损复制持久化数据。
 */
export function migrateLegacyStateDir(paths) {
  const nextDir = paths?.stateDir;
  const legacyDir = paths?.legacyStateDir;
  if (!nextDir || !legacyDir || nextDir === legacyDir) return { migrated: false, copied: 0 };
  if (!fs.existsSync(legacyDir)) return { migrated: false, copied: 0 };

  const sentinelFiles = ['accounts.json', 'usage-stats.db', 'quota-history.json', 'usage-stats-cache.json', 'config.json'];
  if (sentinelFiles.some((name) => fs.existsSync(path.join(nextDir, name)))) {
    return { migrated: false, copied: 0 };
  }

  let copied = 0;
  try {
    fs.mkdirSync(nextDir, { recursive: true });
    const entries = fs.readdirSync(legacyDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (/\.(?:tmp|pid|log)$/i.test(name) || name.startsWith('daemon')) continue;
      const src = path.join(legacyDir, name);
      const dst = path.join(nextDir, name);
      if (fs.existsSync(dst)) continue;
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      copied += 1;
    }
    return { migrated: copied > 0, copied };
  } catch {
    return { migrated: copied > 0, copied };
  }
}

const DEFAULT_USER_CONFIG = {
  codexTheme: true,
  zhUi: true,
  antigravityExe: '',
  aiApiKey: '',
  aiEndpoint: '',
  aiModel: '',
  aiBriefPrompt: '',
  ideaPath: '',
  notepadPath: '',
};

export function maskSecretKey(rawKey) {
  const clean = String(rawKey || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return `${clean.slice(0, 2)}****`;
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

export function readUserConfig(stateDir) {
  const cfgPath = path.join(stateDir, 'config.json');
  const parsed = readJsonSyncSafe(cfgPath);
  if (!parsed || typeof parsed !== 'object') {
    return { ...DEFAULT_USER_CONFIG };
  }
  return {
    codexTheme: parsed.codexTheme !== false,
    zhUi: parsed.zhUi !== false,
    antigravityExe: typeof parsed.antigravityExe === 'string' ? parsed.antigravityExe.trim() : '',
    aiApiKey: typeof parsed.aiApiKey === 'string' ? parsed.aiApiKey.trim() : '',
    aiEndpoint: typeof parsed.aiEndpoint === 'string' ? parsed.aiEndpoint.trim() : '',
    aiModel: typeof parsed.aiModel === 'string' ? parsed.aiModel.trim() : '',
    aiBriefPrompt: typeof parsed.aiBriefPrompt === 'string' ? parsed.aiBriefPrompt.trim() : '',
    ideaPath: typeof parsed.ideaPath === 'string' ? parsed.ideaPath.trim() : '',
    notepadPath: typeof parsed.notepadPath === 'string' ? parsed.notepadPath.trim() : '',
  };
}

export function writeUserConfig(stateDir, patch = {}) {
  if (!stateDir) return { ...DEFAULT_USER_CONFIG };
  const cfgPath = path.join(stateDir, 'config.json');
  const parsed = readJsonSyncSafe(cfgPath);
  const rawObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};

  const stringFields = ['aiApiKey', 'aiEndpoint', 'aiModel', 'aiBriefPrompt', 'antigravityExe', 'ideaPath', 'notepadPath'];
  for (let i = 0; i < stringFields.length; i++) {
    const key = stringFields[i];
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const val = String(patch[key] ?? '').trim();
      if (val) rawObj[key] = val;
      else delete rawObj[key];
    }
  }

  writeJsonAtomicSync(cfgPath, rawObj);
  return readUserConfig(stateDir);
}
