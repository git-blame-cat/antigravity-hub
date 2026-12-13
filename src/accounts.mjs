import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { atomicWriteFileSync } from './json-store.mjs';

import {
  encodePowerShellCommand,
  escapePowerShellSingleQuoted,
  findRunningAntigravityPids,
  getMacFrontmostBundleId,
  getMacFrontmostBundleIdAsync,
  isAntigravityBundleId,
  launchAntigravityExecutable,
  quitAndWaitAntigravityProcesses,
  restoreMacFrontmostBundleId,
} from './platform.mjs';

const KEYCHAIN_SERVICE = 'gemini';
const KEYCHAIN_ACCOUNT = 'antigravity';
const UNIFIED_ACCOUNT = 'antigravity-unified';
const VSCDB_AUTH_KEYS = [
  'antigravityUnifiedStateSync.oauthToken',
  'antigravityUnifiedStateSync.userStatus',
  'antigravity.profileUrl',
  'antigravityUnifiedStateSync.modelCredits',
];
const APP_STORAGE_AUTH_KEYS = [
  'agy.onboarding.lastLoginUsername',
  'agy.onboarding.lastLoginIsGcpTos',
  'jetski.onboarding.lastLoginUsername',
  'jetski.onboarding.lastLoginIsGcpTos',
];

const WINCRED_CSHARP_SOURCE = `
using System;
using System.Runtime.InteropServices;

public static class AqWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("Advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, int reservedFlag, out IntPtr credentialPtr);

  [DllImport("Advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite([In] ref CREDENTIAL userCredential, uint flags);

  [DllImport("Advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, int flags);

  [DllImport("Advapi32.dll", EntryPoint = "CredFree", SetLastError = true)]
  private static extern void CredFree(IntPtr cred);

  public static string ReadBase64(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return "";
      throw new Exception("CredReadW failed with error " + err);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (c.CredentialBlob == IntPtr.Zero || c.CredentialBlobSize == 0) return "";
      byte[] bytes = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, bytes, 0, (int)c.CredentialBlobSize);
      return Convert.ToBase64String(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static void WriteBase64(string target, string userName, string base64Payload) {
    byte[] bytes = Convert.FromBase64String(base64Payload);
    IntPtr blobPtr = Marshal.AllocCoTaskMem(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blobPtr, bytes.Length);
      CREDENTIAL c = new CREDENTIAL();
      c.Flags = 0;
      c.Type = 1;
      c.TargetName = target;
      c.CredentialBlobSize = (uint)bytes.Length;
      c.CredentialBlob = blobPtr;
      c.Persist = 2;
      c.UserName = userName;
      if (!CredWrite(ref c, 0)) {
        throw new Exception("CredWriteW failed with error " + Marshal.GetLastWin32Error());
      }
    } finally {
      Marshal.FreeCoTaskMem(blobPtr);
    }
  }

  public static bool Delete(string target) {
    if (!CredDelete(target, 1, 0)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return false;
      throw new Exception("CredDeleteW failed with error " + err);
    }
    return true;
  }
}
`;

function runWinCredPowerShell(bodyLines, execFileSyncFn = execFileSync) {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "if (-not ('AqWinCred' -as [type])) {",
    `  Add-Type -TypeDefinition @'\n${WINCRED_CSHARP_SOURCE}\n'@`,
    '}',
    ...bodyLines,
  ].join('\n');
  return execFileSyncFn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodePowerShellCommand(psScript),
    ],
    {
      timeout: 8000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );
}

export function getAccountSwitchSupport(platform = process.platform) {
  if (platform === 'darwin' || platform === 'win32') {
    return { supported: true, reason: '' };
  }
  return { supported: false, reason: '当前系统暂不支持账号快照与一键切换' };
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  atomicWriteFileSync(filePath, content, { mode });
}

export function normalizeAccountId(email, fallbackSeed = '') {
  const clean = String(email || '').trim().toLowerCase();
  if (clean) return clean;
  const h = crypto.createHash('sha256').update(String(fallbackSeed || '')).digest('hex').slice(0, 12);
  return `account-${h}`;
}

export function parseKeychainSecretMetadata(secret) {
  const raw = String(secret || '').trim();
  if (!raw) return { usable: false, email: '' };

  let decoded = raw;
  const b64Prefix = 'go-keyring-base64:';
  if (raw.startsWith(b64Prefix)) {
    try {
      decoded = Buffer.from(raw.slice(b64Prefix.length), 'base64').toString('utf8');
    } catch {
      return { usable: false, email: '' };
    }
  }

  const trimmed = decoded.trim();
  if (!trimmed.startsWith('{')) {
    return { usable: true, email: '' };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { usable: false, email: '' };
    }
    const tokenObj = parsed.token && typeof parsed.token === 'object' ? parsed.token : parsed;
    const hasToken = Boolean(
      (typeof tokenObj.access_token === 'string' && tokenObj.access_token.trim()) ||
        (typeof tokenObj.refresh_token === 'string' && tokenObj.refresh_token.trim()) ||
        (typeof tokenObj.accessToken === 'string' && tokenObj.accessToken.trim()) ||
        (typeof tokenObj.refreshToken === 'string' && tokenObj.refreshToken.trim())
    );
    const email = typeof parsed.id_token_email === 'string' ? parsed.id_token_email.trim() : '';
    return { usable: hasToken, email };
  } catch {
    return { usable: false, email: '' };
  }
}

export function readKeychainSecret({
  service = KEYCHAIN_SERVICE,
  account = KEYCHAIN_ACCOUNT,
  platform = process.platform,
  execFileSyncFn = execFileSync,
} = {}) {
  if (platform === 'win32') {
    const target = `${service}:${account}`;
    try {
      const out = runWinCredPowerShell(
        [`Write-Output ([AqWinCred]::ReadBase64('${escapePowerShellSingleQuoted(target)}'))`],
        execFileSyncFn
      );
      const b64 = String(out || '').trim();
      if (!b64) return '';
      return Buffer.from(b64, 'base64').toString('utf8').replace(/[\r\n]+$/, '');
    } catch {
      throw new Error('读取系统凭据管理器登录凭据失败');
    }
  }
  if (platform !== 'darwin') {
    throw new Error('当前系统暂不支持读取账号凭据');
  }
  try {
    const out = execFileSyncFn(
      'security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      {
        timeout: 2500,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    return String(out || '').replace(/[\r\n]+$/, '');
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '');
    if (
      err?.status === 44 ||
      /could not be found in the keychain|SecKeychainSearchCopyNext/i.test(stderr)
    ) {
      return '';
    }
    throw new Error('读取系统钥匙串登录凭据失败');
  }
}

export function deleteKeychainSecret({
  service = KEYCHAIN_SERVICE,
  account = KEYCHAIN_ACCOUNT,
  platform = process.platform,
  execFileSyncFn = execFileSync,
} = {}) {
  if (platform === 'win32') {
    const target = `${service}:${account}`;
    try {
      const out = runWinCredPowerShell(
        [
          `if ([AqWinCred]::Delete('${escapePowerShellSingleQuoted(target)}')) { Write-Output 'DELETED' } else { Write-Output 'NOT_FOUND' }`,
        ],
        execFileSyncFn
      );
      return String(out || '').trim() === 'DELETED';
    } catch {
      throw new Error('清理系统凭据管理器登录凭据失败');
    }
  }
  if (platform !== 'darwin') {
    throw new Error('当前系统暂不支持清理账号凭据');
  }
  try {
    execFileSyncFn('security', ['delete-generic-password', '-a', account, '-s', service], {
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '');
    if (
      err?.status === 44 ||
      /could not be found in the keychain|SecKeychainSearchCopyNext/i.test(stderr)
    ) {
      return false;
    }
    throw new Error('清理系统钥匙串登录凭据失败');
  }
  return true;
}

function encodeWinCredSecretBase64(secret) {
  let rawSecret = secret;
  const b64Prefix = 'go-keyring-base64:';
  if (rawSecret.startsWith(b64Prefix)) {
    try {
      rawSecret = Buffer.from(rawSecret.slice(b64Prefix.length), 'base64').toString('utf8');
    } catch {}
  }
  return Buffer.from(rawSecret, 'utf8').toString('base64');
}

function readWinCredPair({ service = KEYCHAIN_SERVICE, execFileSyncFn = execFileSync } = {}) {
  const legacyTarget = `${service}:${KEYCHAIN_ACCOUNT}`;
  const unifiedTarget = `${service}:${UNIFIED_ACCOUNT}`;
  try {
    const out = runWinCredPowerShell(
      [
        '$r = [ordered]@{}',
        `$r['legacy'] = [AqWinCred]::ReadBase64('${escapePowerShellSingleQuoted(legacyTarget)}')`,
        `$r['unified'] = [AqWinCred]::ReadBase64('${escapePowerShellSingleQuoted(unifiedTarget)}')`,
        'Write-Output ($r | ConvertTo-Json -Compress)',
      ],
      execFileSyncFn
    );
    const parsed = JSON.parse(String(out || '{}').trim() || '{}');
    const decode = (b64) =>
      b64 ? Buffer.from(String(b64), 'base64').toString('utf8').replace(/[\r\n]+$/, '') : '';
    return {
      legacy: decode(parsed?.legacy),
      unified: decode(parsed?.unified),
    };
  } catch {
    throw new Error('读取系统凭据管理器登录凭据失败');
  }
}

function applyWinCredBatch(ops, { service = KEYCHAIN_SERVICE, execFileSyncFn = execFileSync } = {}) {
  const lines = [];
  for (const item of ops) {
    const target = `${service}:${item.account}`;
    if (item.op === 'write') {
      if (!item.secret || typeof item.secret !== 'string') {
        throw new Error('无效的账号凭据快照');
      }
      const base64Payload = encodeWinCredSecretBase64(item.secret);
      lines.push(
        `[AqWinCred]::WriteBase64('${escapePowerShellSingleQuoted(target)}', '${escapePowerShellSingleQuoted(item.account)}', '${base64Payload}')`
      );
    } else if (item.op === 'delete') {
      lines.push(`[void][AqWinCred]::Delete('${escapePowerShellSingleQuoted(target)}')`);
    }
  }
  if (lines.length === 0) return;
  try {
    runWinCredPowerShell(lines, execFileSyncFn);
  } catch {
    throw new Error('更新系统凭据管理器登录凭据失败');
  }
}

export function writeKeychainSecret(
  secret,
  {
    service = KEYCHAIN_SERVICE,
    account = KEYCHAIN_ACCOUNT,
    platform = process.platform,
    execFileSyncFn = execFileSync,
  } = {}
) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('无效的账号凭据快照');
  }
  if (platform === 'win32') {
    const target = `${service}:${account}`;
    const base64Payload = encodeWinCredSecretBase64(secret);
    try {
      runWinCredPowerShell(
        [
          `[AqWinCred]::WriteBase64('${escapePowerShellSingleQuoted(target)}', '${escapePowerShellSingleQuoted(account)}', '${base64Payload}')`,
        ],
        execFileSyncFn
      );
      return;
    } catch {
      throw new Error('写入系统凭据管理器登录凭据失败');
    }
  }
  if (platform !== 'darwin') {
    throw new Error('当前系统暂不支持写入账号凭据');
  }
  try {
    execFileSyncFn(
      'security',
      ['add-generic-password', '-U', '-a', account, '-s', service, '-w', secret],
      {
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  } catch {
    try {
      execFileSyncFn('security', ['delete-generic-password', '-a', account, '-s', service], {
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {}
    execFileSyncFn(
      'security',
      ['add-generic-password', '-a', account, '-s', service, '-w', secret],
      {
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  }
}

export function readAccountsStore(accountsFile, { strict = false } = {}) {
  try {
    if (!fs.existsSync(accountsFile)) return { version: 1, accounts: [] };
    const parsed = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
    if (!Array.isArray(parsed?.accounts)) throw new Error('账号列表格式错误');
    return { version: 1, accounts: parsed.accounts };
  } catch {
    if (strict) throw new Error('无法读取已有账号快照，已取消保存以免覆盖');
    return { version: 1, accounts: [] };
  }
}

export function writeAccountsStore(accountsFile, store) {
  atomicWriteFile(accountsFile, `${JSON.stringify({ version: 1, accounts: store.accounts || [] }, null, 2)}\n`, 0o600);
}

export function sanitizeQuotaSnapshot(rawQuota) {
  if (!rawQuota || typeof rawQuota !== 'object') return null;
  const rawGroups = Array.isArray(rawQuota.groups) ? rawQuota.groups : [];
  if (rawGroups.length === 0) return null;

  const groups = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    const displayName = String(g.displayName || '').trim();
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets = [];
    for (const b of rawBuckets) {
      if (!b || typeof b !== 'object' || b.disabled) continue;
      const frac = Number(b.remainingFraction);
      if (!Number.isFinite(frac)) continue;
      buckets.push({
        bucketId: String(b.bucketId || '').trim(),
        displayName: String(b.displayName || '').trim(),
        window: String(b.window || '').trim(),
        remainingFraction: Math.max(0, Math.min(1, frac)),
        resetTime: String(b.resetTime || '').trim(),
      });
    }
    if (displayName || buckets.length > 0) {
      groups.push({ displayName: displayName || '模型分组', buckets });
    }
  }
  if (groups.length === 0) return null;

  const parsedUpdated = Date.parse(String(rawQuota.updatedAt || ''));
  const updatedAt = Number.isFinite(parsedUpdated)
    ? new Date(parsedUpdated).toISOString()
    : new Date().toISOString();
  return { updatedAt, groups };
}

function quotaSnapshotDataSignature(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.groups)) return '';
  return JSON.stringify(snapshot.groups);
}

/**
 * Update only the cached quota snapshot for an existing saved account without touching keychain credentials.
 */
export function updateAccountQuotaSnapshot({ accountsFile, email, quota }) {
  const normEmail = String(email || '').trim().toLowerCase();
  if (!normEmail) return { updated: false, changed: false };
  const snapshot = sanitizeQuotaSnapshot(quota);
  if (!snapshot) return { updated: false, changed: false };

  const store = readAccountsStore(accountsFile);
  const idx = store.accounts.findIndex(
    (a) => String(a?.email || '').trim().toLowerCase() === normEmail || String(a?.id || '').toLowerCase() === normEmail
  );
  if (idx < 0) return { updated: false, changed: false };

  const prev = store.accounts[idx];
  const prevSig = quotaSnapshotDataSignature(prev?.quotaSnapshot);
  const nextSig = quotaSnapshotDataSignature(snapshot);
  const prevAt = Date.parse(String(prev?.quotaSnapshot?.updatedAt || ''));
  const nextAt = Date.parse(snapshot.updatedAt);
  const changed = prevSig !== nextSig;
  if (!changed && Number.isFinite(prevAt) && Number.isFinite(nextAt) && nextAt - prevAt < 60_000) {
    return { updated: false, changed: false };
  }

  store.accounts[idx] = {
    ...prev,
    quotaSnapshot: snapshot,
  };
  writeAccountsStore(accountsFile, store);
  return { updated: true, changed, snapshot };
}

function sanitizeAuthWarning(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const reason = String(raw.reason || '').trim();
  const atMs = Date.parse(String(raw.at || ''));
  if (!reason || !Number.isFinite(atMs)) return null;
  return { reason, at: new Date(atMs).toISOString() };
}

export const ACCOUNT_AUTH_COOLDOWN_MS = 6 * 3600_000;

export function isAccountAuthCooldownActive(
  account,
  nowMs = Date.now(),
  cooldownMs = ACCOUNT_AUTH_COOLDOWN_MS
) {
  const warn = sanitizeAuthWarning(account?.authWarning);
  if (!warn) return false;
  const atMs = Date.parse(warn.at);
  return Number.isFinite(atMs) && nowMs - atMs >= 0 && nowMs - atMs < cooldownMs;
}

/**
 * Persist or clear the authentication/risk warning state on a saved account entry.
 */
export function markAccountAuthStatus({ accountsFile, accountId, ok, reason = '' } = {}) {
  const target = String(accountId || '').trim().toLowerCase();
  if (!target || !accountsFile) return { updated: false };
  const store = readAccountsStore(accountsFile);
  const idx = store.accounts.findIndex(
    (a) => a.id?.toLowerCase() === target || String(a.email || '').toLowerCase() === target
  );
  if (idx < 0) return { updated: false };

  const prev = store.accounts[idx];
  if (ok) {
    if (!prev.authWarning) return { updated: false };
    const nextEntry = { ...prev };
    delete nextEntry.authWarning;
    store.accounts[idx] = nextEntry;
    writeAccountsStore(accountsFile, store);
    return { updated: true, authWarning: null };
  }

  const cleanReason = String(reason || '登录校验未通过').trim().slice(0, 160);
  const authWarning = { reason: cleanReason, at: new Date().toISOString() };
  store.accounts[idx] = { ...prev, authWarning };
  writeAccountsStore(accountsFile, store);
  return { updated: true, authWarning };
}

/**
 * Return UI-safe account summaries without exposing credentials or raw tokens.
 */
export function listAccounts(accountsFile, activeEmail = '') {
  const store = readAccountsStore(accountsFile);
  const normActive = String(activeEmail || '').trim().toLowerCase();
  return store.accounts.map((item) => {
    const email = String(item?.email || '').trim();
    const authWarning = sanitizeAuthWarning(item?.authWarning);
    return {
      id: String(item?.id || normalizeAccountId(email)),
      email,
      name: String(item?.name || '').trim(),
      planName: String(item?.planName || '').trim(),
      savedAt: String(item?.savedAt || ''),
      active: Boolean(normActive && email.toLowerCase() === normActive),
      quotaSnapshot: sanitizeQuotaSnapshot(item?.quotaSnapshot),
      ...(authWarning ? { authWarning } : {}),
    };
  });
}

function readAppStorageAuth(appSupportDir) {
  try {
    const p = path.join(appSupportDir, 'app_storage.json');
    if (!fs.existsSync(p)) return {};
    const json = JSON.parse(fs.readFileSync(p, 'utf8'));
    const out = {};
    for (const k of APP_STORAGE_AUTH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(json, k)) {
        out[k] = json[k];
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeAppStorageAuth(appSupportDir, authMap) {
  const map = authMap && typeof authMap === 'object' ? authMap : {};
  const p = path.join(appSupportDir, 'app_storage.json');
  const fileExists = fs.existsSync(p);
  if (!fileExists && Object.keys(map).length === 0) return;
  let json = {};
  try {
    if (fileExists) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed;
      }
    }
  } catch {}
  for (const k of APP_STORAGE_AUTH_KEYS) {
    if (Object.prototype.hasOwnProperty.call(map, k)) {
      json[k] = map[k];
    } else {
      delete json[k];
    }
  }
  atomicWriteFile(p, JSON.stringify(json, null, 2), 0o644);
}

function clearAppStorageAuth(appSupportDir) {
  writeAppStorageAuth(appSupportDir, {});
}

function readVscdbAuth(appSupportDir) {
  const dbPath = path.join(appSupportDir, 'User', 'globalStorage', 'state.vscdb');
  if (!fs.existsSync(dbPath)) return {};
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 300 });
    const out = {};
    const stmt = db.prepare('SELECT value FROM ItemTable WHERE key = ?');
    for (const k of VSCDB_AUTH_KEYS) {
      const row = stmt.get(k);
      if (row && row.value != null) out[k] = String(row.value);
    }
    return out;
  } catch {
    return {};
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function writeVscdbAuth(appSupportDir, vscdbAuth) {
  const map = vscdbAuth && typeof vscdbAuth === 'object' ? vscdbAuth : {};
  const dbPath = path.join(appSupportDir, 'User', 'globalStorage', 'state.vscdb');
  if (!fs.existsSync(dbPath)) return;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { timeout: 500 });
    db.exec('BEGIN IMMEDIATE');
    const upsertStmt = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
    const deleteStmt = db.prepare('DELETE FROM ItemTable WHERE key = ?');
    for (const k of VSCDB_AUTH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(map, k)) {
        upsertStmt.run(k, String(map[k]));
      } else {
        deleteStmt.run(k);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db?.exec('ROLLBACK');
    } catch {}
    throw err;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function clearVscdbAuth(appSupportDir) {
  try {
    writeVscdbAuth(appSupportDir, {});
  } catch {}
}

export function getDefaultUnifiedSessionFlagPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', `${UNIFIED_ACCOUNT}-session`);
}

function hasUnifiedSessionFlag(flagPath) {
  try {
    return Boolean(flagPath && fs.existsSync(flagPath));
  } catch {
    return false;
  }
}

function writeUnifiedSessionFlag(flagPath) {
  if (!flagPath) return;
  atomicWriteFile(flagPath, '', 0o600);
}

function removeUnifiedSessionFlag(flagPath) {
  if (!flagPath) return;
  try {
    fs.unlinkSync(flagPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

export function clearCurrentAccountAuth({
  appSupportDir,
  deleteSecretFn = deleteKeychainSecret,
  unifiedFlagPath = getDefaultUnifiedSessionFlagPath(),
}) {
  if (process.platform === 'win32' && deleteSecretFn === deleteKeychainSecret) {
    applyWinCredBatch([
      { op: 'delete', account: KEYCHAIN_ACCOUNT },
      { op: 'delete', account: UNIFIED_ACCOUNT },
    ]);
  } else {
    deleteSecretFn({ account: KEYCHAIN_ACCOUNT });
    deleteSecretFn({ account: UNIFIED_ACCOUNT });
  }
  removeUnifiedSessionFlag(unifiedFlagPath);
  const scopePath = path.join(appSupportDir, 'credential-user-scope');
  try {
    if (fs.existsSync(scopePath)) {
      fs.unlinkSync(scopePath);
    }
  } catch {}
  clearAppStorageAuth(appSupportDir);
  clearVscdbAuth(appSupportDir);
}

function resolveEmailFromAppStorage(appStorageAuth) {
  const raw =
    appStorageAuth?.['agy.onboarding.lastLoginUsername'] ||
    appStorageAuth?.['jetski.onboarding.lastLoginUsername'];
  if (!raw || typeof raw !== 'string') return '';
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed.trim() : '';
  } catch {
    return raw.replace(/^"+|"+$/g, '').trim();
  }
}

export function readLastLoginEmail(appSupportDir) {
  if (!appSupportDir) return '';
  return resolveEmailFromAppStorage(readAppStorageAuth(appSupportDir));
}

function belongsToAccount(meta, email) {
  return Boolean(meta?.usable && (!meta.email || meta.email.toLowerCase() === email.toLowerCase()));
}

function resolveUsableAccountSecrets(entry) {
  const email = String(entry?.email || '').trim();
  if (!email) return { legacy: '', unified: '' };
  const legacy = typeof entry?.keychainSecret === 'string' ? entry.keychainSecret : '';
  const unified = typeof entry?.unifiedKeychainSecret === 'string' ? entry.unifiedKeychainSecret : '';
  return {
    legacy: legacy && belongsToAccount(parseKeychainSecretMetadata(legacy), email) ? legacy : '',
    unified: unified && belongsToAccount(parseKeychainSecretMetadata(unified), email) ? unified : '',
  };
}

export function hasUsableSnapshot(entry) {
  const { legacy, unified } = resolveUsableAccountSecrets(entry);
  return Boolean(legacy || unified);
}

// 历史快照或跨槽位状态下，app_storage.json 可能记录了另一个账号的登录邮箱
function hasForeignLogin(auth, email) {
  const norm = String(email || '').trim().toLowerCase();
  if (!norm || !auth || typeof auth !== 'object') return false;
  for (const key of APP_STORAGE_AUTH_KEYS) {
    if (!key.endsWith('Username')) continue;
    const stored = resolveEmailFromAppStorage({ [key]: auth[key] });
    if (stored && stored.toLowerCase() !== norm) return true;
  }
  return false;
}

function readAccountSecrets(readSecretFn) {
  if (process.platform === 'win32' && readSecretFn === readKeychainSecret) {
    return readWinCredPair();
  }
  return {
    legacy: readSecretFn({ account: KEYCHAIN_ACCOUNT }) || '',
    unified: readSecretFn({ account: UNIFIED_ACCOUNT }) || '',
  };
}

export function snapshotCurrentAccount({
  accountsFile,
  appSupportDir,
  profile = {},
  quota = null,
  readSecretFn = readKeychainSecret,
  unifiedFlagPath = getDefaultUnifiedSessionFlagPath(),
  allowSignedOut = false,
}) {
  const { legacy, unified } = readAccountSecrets(readSecretFn);
  const legacyMeta = parseKeychainSecretMetadata(legacy);
  const unifiedMeta = parseKeychainSecretMetadata(unified);
  const legacyUsable = Boolean(legacy && legacyMeta.usable);
  const unifiedUsable = Boolean(unified && unifiedMeta.usable);
  const profileEmail = String(profile?.email || '').trim();

  if (allowSignedOut && !legacyUsable && !unifiedUsable && !profileEmail) {
    return null;
  }
  if (!legacyUsable && !unifiedUsable) {
    throw new Error('未检测到当前账号的本地登录凭据，请重新登录后再试');
  }

  // 对齐 Antigravity 2.40.0 slottedTokenStorage：标记文件存在时优先以 unified 槽位作为当前激活槽位
  const unifiedSlotActive = hasUnifiedSessionFlag(unifiedFlagPath) && unifiedUsable;
  const primarySlotEmail = unifiedSlotActive ? unifiedMeta.email : legacyUsable ? legacyMeta.email : unifiedMeta.email;
  const secondarySlotEmail = unifiedSlotActive ? legacyMeta.email : unifiedMeta.email;
  const appStorageAuth = readAppStorageAuth(appSupportDir);
  const email = String(
    profileEmail || primarySlotEmail || secondarySlotEmail || resolveEmailFromAppStorage(appStorageAuth) || ''
  ).trim();
  if (!email) {
    throw new Error('未获取到当前登录邮箱');
  }

  const unifiedMatchesActive = unifiedUsable && belongsToAccount(unifiedMeta, email);
  const legacyMatchesActive = legacyUsable && belongsToAccount(legacyMeta, email);
  if (!unifiedMatchesActive && !legacyMatchesActive) {
    throw new Error('当前登录账号与系统凭据不一致，已取消保存，请等待登录完成后重试');
  }

  const store = readAccountsStore(accountsFile, { strict: true });
  const now = new Date().toISOString();

  // 两套凭据可能分属不同账号，分别按各自真实邮箱落盘，且不覆盖另一槽位已有有效凭据；
  // 非激活槽位若不带 id_token_email 无法证实归属当前账号，直接跳过避免串存
  const slotEntries = [
    ['keychainSecret', legacy, legacyMeta, legacyUsable, !unifiedSlotActive],
    ['unifiedKeychainSecret', unified, unifiedMeta, unifiedUsable, unifiedSlotActive],
  ];
  const bothAnonymous = legacyUsable && unifiedUsable && !legacyMeta.email && !unifiedMeta.email;
  for (const [field, secret, meta, usable, isActiveSlot] of slotEntries) {
    if (!usable) continue;
    if (!meta.email && !isActiveSlot && !bothAnonymous) continue;
    const ownerEmail = meta.email || email;
    const ownerId = normalizeAccountId(ownerEmail, secret);
    let account = store.accounts.find(
      (a) => a.id?.toLowerCase() === ownerId || String(a.email || '').toLowerCase() === ownerEmail.toLowerCase()
    );
    if (!account) {
      account = { id: ownerId, email: ownerEmail, savedAt: now };
      store.accounts.push(account);
    }
    account[field] = secret;
  }

  const activeId = normalizeAccountId(email, unifiedMatchesActive ? unified : legacy);
  const activeIdx = store.accounts.findIndex(
    (a) => a.id?.toLowerCase() === activeId || String(a.email || '').toLowerCase() === email.toLowerCase()
  );
  const prev = activeIdx >= 0 ? store.accounts[activeIdx] : null;
  const foreignLogin = hasForeignLogin(appStorageAuth, email);

  let credentialUserScope = '';
  const scopePath = path.join(appSupportDir, 'credential-user-scope');
  if (!foreignLogin && fs.existsSync(scopePath)) {
    credentialUserScope = fs.readFileSync(scopePath, 'utf8').trim();
  }

  const vscdbAuth = foreignLogin ? {} : readVscdbAuth(appSupportDir);
  const quotaSnapshot = sanitizeQuotaSnapshot(quota) || sanitizeQuotaSnapshot(prev?.quotaSnapshot);
  const entry = {
    ...prev,
    id: activeId,
    email,
    name: String(profile?.name || prev?.name || '').trim(),
    planName: String(profile?.planName || prev?.planName || '').trim(),
    savedAt: now,
    credentialUserScope,
    appStorageAuth: foreignLogin ? {} : appStorageAuth,
    vscdbAuth,
    ...(quotaSnapshot ? { quotaSnapshot } : {}),
  };

  delete entry.authWarning;
  if (activeIdx >= 0) {
    store.accounts[activeIdx] = entry;
  } else {
    store.accounts.push(entry);
  }
  writeAccountsStore(accountsFile, store);
  return entry;
}

export function deleteAccount(accountsFile, accountId) {
  const target = String(accountId || '').trim().toLowerCase();
  if (!target) return false;
  const store = readAccountsStore(accountsFile);
  const next = store.accounts.filter(
    (a) => a.id?.toLowerCase() !== target && String(a.email || '').toLowerCase() !== target
  );
  if (next.length === store.accounts.length) return false;
  writeAccountsStore(accountsFile, { ...store, accounts: next });
  return true;
}

export function hasPaidSubscription(account) {
  const plan = String(account?.planName || '').trim();
  if (!plan) return false;
  return !/^(?:free|standard|none)$/i.test(plan);
}

/**
 * Select the healthiest fallback account with usable local credentials, excluding failed accounts.
 */
export function selectFallbackAccount({
  accountsFile,
  excludeIds = [],
  preferredIds = [],
} = {}) {
  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [...(excludeIds || [])])
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const preferredRank = new Map();
  const prefList = Array.isArray(preferredIds) ? preferredIds : [...(preferredIds || [])];
  for (let i = 0; i < prefList.length; i += 1) {
    const k = String(prefList[i] || '').trim().toLowerCase();
    if (k && !preferredRank.has(k)) {
      preferredRank.set(k, i);
    }
  }

  const store = readAccountsStore(accountsFile);
  const nowMs = Date.now();
  const candidates = [];
  for (let i = 0; i < store.accounts.length; i += 1) {
    const a = store.accounts[i];
    const idKey = String(a?.id || '').trim().toLowerCase();
    const emailKey = String(a?.email || '').trim().toLowerCase();
    if (!emailKey) continue;
    if ((idKey && excludeSet.has(idKey)) || excludeSet.has(emailKey)) continue;
    if (isAccountAuthCooldownActive(a, nowMs)) continue;
    if (!hasUsableSnapshot(a)) continue;

    const paid = hasPaidSubscription(a);
    let prefIdx = -1;
    if (emailKey && preferredRank.has(emailKey)) prefIdx = preferredRank.get(emailKey);
    else if (idKey && preferredRank.has(idKey)) prefIdx = preferredRank.get(idKey);
    const inPref = prefIdx >= 0;

    // 优先级：已验证健康的订阅号 > 其他订阅号 > 已验证健康的非订阅号 > 其他可用快照
    const tier = paid ? (inPref ? 0 : 1) : inPref ? 2 : 3;
    candidates.push({ account: a, tier, prefIdx, origIdx: i });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.prefIdx !== b.prefIdx && a.prefIdx >= 0 && b.prefIdx >= 0) {
      return a.prefIdx - b.prefIdx;
    }
    return a.origIdx - b.origIdx;
  });
  return candidates[0].account;
}

/**
 * Capture sanitized authentication status lines from Antigravity's language_server.log before relaunch overwrites it.
 */
export function captureLastLanguageServerAuthLines({
  channel = 'stable',
  platform = process.platform,
  homedir = '',
  maxLines = 10,
} = {}) {
  try {
    const resolvedHome = homedir || os.homedir();
    const appDirName = channel === 'insiders' ? 'Antigravity - Insiders' : 'Antigravity';
    let logPath = '';
    if (platform === 'darwin') {
      logPath = path.join(resolvedHome, 'Library', 'Logs', appDirName, 'language_server.log');
    } else if (platform === 'win32') {
      const appData = process.env.APPDATA || path.join(resolvedHome, 'AppData', 'Roaming');
      logPath = path.join(appData, appDirName, 'logs', 'language_server.log');
    } else {
      const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(resolvedHome, '.config');
      logPath = path.join(xdgConfig, appDirName, 'logs', 'language_server.log');
    }
    if (!logPath || !fs.existsSync(logPath)) return [];
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= 0) return [];
    const readSize = Math.min(stat.size, 32 * 1024);
    const fd = fs.openSync(logPath, 'r');
    let text = '';
    try {
      const buf = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const authRe =
      /\[auth-status\]|Auth succeeded|AuthProvider|Failed to refresh|Stored OAuth|Stored token|invalid_grant|evicting token|has_valid_auth|loadCodeAssist|status=(?:401|403|429|5\d\d)/i;
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && authRe.test(line));
    return lines.slice(-Math.max(1, maxLines)).map((line) => (line.length > 240 ? `${line.slice(0, 237)}...` : line));
  } catch {
    return [];
  }
}

export function reorderAccounts(accountsFile, orderedIds) {
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) return { changed: false };
  const store = readAccountsStore(accountsFile);
  if (store.accounts.length <= 1) return { changed: false };

  const byId = new Map();
  for (const item of store.accounts) {
    const key = String(item?.id || normalizeAccountId(item?.email)).toLowerCase();
    if (key && !byId.has(key)) {
      byId.set(key, item);
    }
  }

  const next = [];
  const seen = new Set();
  for (const rawId of orderedIds) {
    const key = String(rawId || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    const found = byId.get(key);
    if (found) {
      seen.add(key);
      next.push(found);
    }
  }
  for (const item of store.accounts) {
    const key = String(item?.id || normalizeAccountId(item?.email)).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      next.push(item);
    }
  }

  const changed = next.some((item, idx) => item !== store.accounts[idx]);
  if (!changed) return { changed: false };
  writeAccountsStore(accountsFile, { ...store, accounts: next });
  return { changed: true };
}

export function applyAccountSnapshot({
  accountId,
  accountsFile,
  appSupportDir,
  readSecretFn = readKeychainSecret,
  writeSecretFn = writeKeychainSecret,
  deleteSecretFn = deleteKeychainSecret,
  unifiedFlagPath = getDefaultUnifiedSessionFlagPath(),
}) {
  const targetId = String(accountId || '').trim().toLowerCase();
  const store = readAccountsStore(accountsFile);
  const target = store.accounts.find(
    (a) => a.id?.toLowerCase() === targetId || String(a.email || '').toLowerCase() === targetId
  );
  const { legacy, unified } = resolveUsableAccountSecrets(target);
  if (!legacy && !unified) {
    throw new Error('未找到目标账号的本地凭据快照');
  }

  // 写入前记录原系统凭据与槽位标记，任一步骤失败时完整回滚
  const prevState = {
    legacy: '',
    unified: '',
    hasFlag: hasUnifiedSessionFlag(unifiedFlagPath),
    captured: false,
  };
  try {
    const currentSecrets = readAccountSecrets(readSecretFn);
    prevState.legacy = currentSecrets.legacy;
    prevState.unified = currentSecrets.unified;
    prevState.captured = true;
  } catch {}

  const useWinBatch =
    process.platform === 'win32' &&
    writeSecretFn === writeKeychainSecret &&
    deleteSecretFn === deleteKeychainSecret;

  const applyCredentialOps = (ops) => {
    if (useWinBatch) {
      applyWinCredBatch(ops);
      return;
    }
    for (const item of ops) {
      if (item.op === 'write') {
        writeSecretFn(item.secret, { account: item.account });
      } else if (item.op === 'delete') {
        deleteSecretFn({ account: item.account });
      }
    }
  };

  const rollbackCredentials = () => {
    if (!prevState.captured) return;
    const restoreOps = [
      prevState.legacy
        ? { op: 'write', account: KEYCHAIN_ACCOUNT, secret: prevState.legacy }
        : { op: 'delete', account: KEYCHAIN_ACCOUNT },
      prevState.unified
        ? { op: 'write', account: UNIFIED_ACCOUNT, secret: prevState.unified }
        : { op: 'delete', account: UNIFIED_ACCOUNT },
    ];
    if (useWinBatch) {
      try {
        applyWinCredBatch(restoreOps);
      } catch {}
    } else {
      for (const item of restoreOps) {
        try {
          if (item.op === 'write') writeSecretFn(item.secret, { account: item.account });
          else deleteSecretFn({ account: item.account });
        } catch {}
      }
    }
    try {
      if (prevState.hasFlag) writeUnifiedSessionFlag(unifiedFlagPath);
      else removeUnifiedSessionFlag(unifiedFlagPath);
    } catch {}
  };

  // 严格按 Antigravity 2.40.0 slottedTokenStorage 语义还原槽位与标记文件，不伪造认证字段，不残留上一账号凭据
  try {
    if (unified) {
      applyCredentialOps([
        { op: 'write', account: UNIFIED_ACCOUNT, secret: unified },
        legacy
          ? { op: 'write', account: KEYCHAIN_ACCOUNT, secret: legacy }
          : { op: 'delete', account: KEYCHAIN_ACCOUNT },
      ]);
      writeUnifiedSessionFlag(unifiedFlagPath);
    } else {
      applyCredentialOps([
        { op: 'write', account: KEYCHAIN_ACCOUNT, secret: legacy },
        { op: 'delete', account: UNIFIED_ACCOUNT },
      ]);
      removeUnifiedSessionFlag(unifiedFlagPath);
    }
  } catch (err) {
    rollbackCredentials();
    throw err;
  }

  const foreignLogin = hasForeignLogin(target.appStorageAuth, target.email);
  const scopePath = path.join(appSupportDir, 'credential-user-scope');
  if (!foreignLogin && target.credentialUserScope) {
    atomicWriteFile(scopePath, target.credentialUserScope, 0o644);
  } else {
    try {
      if (fs.existsSync(scopePath)) fs.unlinkSync(scopePath);
    } catch {}
  }
  const appAuth =
    !foreignLogin && target.appStorageAuth && Object.keys(target.appStorageAuth).length > 0
      ? target.appStorageAuth
      : {
          'agy.onboarding.lastLoginUsername': target.email,
          'agy.onboarding.lastLoginIsGcpTos': 'false',
          'jetski.onboarding.lastLoginUsername': target.email,
        };
  writeAppStorageAuth(appSupportDir, appAuth);
  writeVscdbAuth(appSupportDir, foreignLogin ? {} : target.vscdbAuth);
  return target;
}

export async function quitAndWaitAntigravity({ channel = 'stable', timeoutMs = 8000 } = {}) {
  return quitAndWaitAntigravityProcesses({ channel, timeoutMs });
}

export function launchAntigravityApp({ channel = 'stable', stateDir = '', background = false } = {}) {
  const res = launchAntigravityExecutable({ channel, stateDir, background });
  if (!res.launched) {
    throw new Error(res.reason || '未找到 Antigravity 应用');
  }
  return res;
}

export async function waitForAntigravityLaunch({ channel = 'stable', timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (findRunningAntigravityPids({ channel }).length > 0) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

let cancelActiveMacFocusGuard = null;

function scheduleMacFocusGuard(prevBundleId) {
  if (cancelActiveMacFocusGuard) {
    cancelActiveMacFocusGuard();
    cancelActiveMacFocusGuard = null;
  }
  if (!prevBundleId || isAntigravityBundleId(prevBundleId)) return;
  const deadline = Date.now() + 3600;
  let restoredCount = 0;
  let stopped = false;
  let timer = null;

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (cancelActiveMacFocusGuard === stop) {
      cancelActiveMacFocusGuard = null;
    }
  };
  cancelActiveMacFocusGuard = stop;

  const step = async () => {
    if (stopped) return;
    const cur = await getMacFrontmostBundleIdAsync();
    if (stopped) return;
    if (cur && isAntigravityBundleId(cur)) {
      restoreMacFrontmostBundleId(prevBundleId);
      restoredCount += 1;
    }
    if (Date.now() >= deadline || restoredCount >= 5) {
      stop();
      return;
    }
    timer = setTimeout(() => {
      void step();
    }, 150);
    timer.unref?.();
  };

  timer = setTimeout(() => {
    void step();
  }, 150);
  timer.unref?.();
}

async function relaunchAntigravityWithRetry({
  channel = 'stable',
  stateDir = '',
  background = false,
  launchFn = launchAntigravityApp,
  waitLaunchFn = waitForAntigravityLaunch,
} = {}) {
  launchFn({ channel, stateDir, background });
  const firstOk = await waitLaunchFn({ channel, timeoutMs: 4000 });
  if (firstOk) return true;
  await new Promise((r) => setTimeout(r, 600));
  launchFn({ channel, stateDir, background });
  return Boolean(await waitLaunchFn({ channel, timeoutMs: 6000 }));
}

export async function switchAccountWithRestart({
  accountId,
  accountsFile,
  appSupportDir,
  channel = 'stable',
  background = false,
  currentProfile = null,
  currentQuota = null,
  platform = process.platform,
  readSecretFn = readKeychainSecret,
  writeSecretFn = writeKeychainSecret,
  deleteSecretFn = deleteKeychainSecret,
  unifiedFlagPath = getDefaultUnifiedSessionFlagPath(),
  quitFn = quitAndWaitAntigravity,
  launchFn = launchAntigravityApp,
  waitLaunchFn = waitForAntigravityLaunch,
}) {
  const support = getAccountSwitchSupport(platform);
  if (!support.supported) {
    throw new Error(support.reason);
  }
  const stateDir = accountsFile ? path.dirname(accountsFile) : '';

  // Best-effort snapshot of current active account so credentials and latest quota are never lost
  if (currentProfile?.email) {
    try {
      snapshotCurrentAccount({
        accountsFile,
        appSupportDir,
        profile: currentProfile,
        quota: currentQuota,
        readSecretFn,
        unifiedFlagPath,
      });
    } catch {}
  }

  // Validate target snapshot exists before shutting down the running app
  const targetId = String(accountId || '').trim().toLowerCase();
  const store = readAccountsStore(accountsFile);
  const exists = store.accounts.find(
    (a) => a.id?.toLowerCase() === targetId || String(a.email || '').toLowerCase() === targetId
  );
  if (!hasUsableSnapshot(exists)) {
    throw new Error('目标账号快照不存在或已损坏');
  }

  let prevFrontBundleId =
    background && platform === 'darwin' ? getMacFrontmostBundleId({ platform }) : '';

  const exited = await quitFn({ channel });
  if (!exited) {
    try {
      launchFn({ channel, stateDir, background });
    } catch {}
    throw new Error('Antigravity 未能及时退出，已取消写入凭据');
  }

  // 在重新拉起前保留上一份 language_server.log 中的关键认证行，避免被新进程覆写
  const prevLsAuthLines = captureLastLanguageServerAuthLines({ channel, platform });

  // If user initiated batch wakeup from inside Antigravity, re-sample the underlying frontmost app
  // right after Antigravity exits so step 0 also avoids stealing focus on relaunch.
  if (background && platform === 'darwin' && (!prevFrontBundleId || isAntigravityBundleId(prevFrontBundleId))) {
    const afterQuitFront = getMacFrontmostBundleId({ platform });
    if (afterQuitFront && !isAntigravityBundleId(afterQuitFront)) {
      prevFrontBundleId = afterQuitFront;
    }
  }

  try {
    const portFile = path.join(appSupportDir, 'DevToolsActivePort');
    if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  } catch {}

  const applied = applyAccountSnapshot({
    accountId,
    accountsFile,
    appSupportDir,
    readSecretFn,
    writeSecretFn,
    deleteSecretFn,
    unifiedFlagPath,
  });
  await new Promise((r) => setTimeout(r, 250));
  const relaunched = await relaunchAntigravityWithRetry({
    channel,
    stateDir,
    background,
    launchFn,
    waitLaunchFn,
  });
  if (!relaunched) {
    throw new Error('账号凭据已切换，但自动重新打开 Antigravity 超时，请手动启动注入器打开');
  }
  if (background && platform === 'darwin' && prevFrontBundleId) {
    scheduleMacFocusGuard(prevFrontBundleId);
  }
  return { ...applied, prevLsAuthLines };
}

export async function prepareNewAccountWithRestart({
  accountsFile,
  appSupportDir,
  channel = 'stable',
  currentProfile = null,
  currentQuota = null,
  platform = process.platform,
  readSecretFn = readKeychainSecret,
  deleteSecretFn = deleteKeychainSecret,
  unifiedFlagPath = getDefaultUnifiedSessionFlagPath(),
  quitFn = quitAndWaitAntigravity,
  launchFn = launchAntigravityApp,
  waitLaunchFn = waitForAntigravityLaunch,
}) {
  const support = getAccountSwitchSupport(platform);
  if (!support.supported) {
    throw new Error(support.reason);
  }
  const stateDir = accountsFile ? path.dirname(accountsFile) : '';

  // 已登录状态下必须先完整保存当前账号凭据；保存失败时直接中止，禁止清除已有凭据
  const savedEntry = snapshotCurrentAccount({
    accountsFile,
    appSupportDir,
    profile: currentProfile || {},
    quota: currentQuota,
    readSecretFn,
    unifiedFlagPath,
    allowSignedOut: true,
  });

  const exited = await quitFn({ channel });
  if (!exited) {
    try {
      launchFn({ channel, stateDir });
    } catch {}
    throw new Error('Antigravity 未能及时退出，已取消进入新账号登录');
  }

  try {
    const portFile = path.join(appSupportDir, 'DevToolsActivePort');
    if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  } catch {}

  clearCurrentAccountAuth({ appSupportDir, deleteSecretFn, unifiedFlagPath });
  await new Promise((r) => setTimeout(r, 250));
  const relaunched = await relaunchAntigravityWithRetry({
    channel,
    stateDir,
    launchFn,
    waitLaunchFn,
  });
  if (!relaunched) {
    throw new Error('已清理当前登录状态，但自动重新打开 Antigravity 超时，请手动启动注入器打开');
  }
  return savedEntry;
}
