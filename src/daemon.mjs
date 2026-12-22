import fs from 'node:fs';
import path from 'node:path';
import { isSea } from 'node:sea';

import {
  createBrowserPreloadBridge,
  createCdpClient,
  createDaemonIpcBridge,
  createTargetAttachTracker,
  fetchCdpTargets,
  readDebugPort,
} from './cdp-bridge.mjs';
import { buildClientScript } from './client-bundle.mjs';
import { buildEarlyOfficialI18nScript } from './official-i18n-gate.mjs';
import { createDaemonBatchKeepAliveManager } from './daemon-batch-keepalive.mjs';
import { createDaemonThinkingHandler } from './daemon-thinking.mjs';
import { createDaemonWindowManager } from './daemon-windows.mjs';
import {
  getAppDataPaths,
  maskSecretKey,
  migrateLegacyStateDir,
  readAssetText,
  readPackageVersion,
  readUserConfig,
  sendSystemNotification,
  writeUserConfig,
} from './daemon-config.mjs';
import {
  buildWindowLayoutSignature,
  readPersistedWindowLayout,
  sanitizeWindowLayoutSnapshot,
  writePersistedWindowLayout,
} from './window-layout.mjs';

export {
  buildClientScript,
  buildWindowLayoutSignature,
  createTargetAttachTracker,
  fetchCdpTargets,
  getAppDataPaths,
  maskSecretKey,
  migrateLegacyStateDir,
  readAssetText,
  readDebugPort,
  readPackageVersion,
  readPersistedWindowLayout,
  readUserConfig,
  sanitizeWindowLayoutSnapshot,
  writePersistedWindowLayout,
  writeUserConfig,
};

import {
  captureLastLanguageServerAuthLines,
  deleteAccount,
  getAccountSwitchSupport,
  listAccounts,
  markAccountAuthStatus,
  prepareNewAccountWithRestart,
  readLastLoginEmail,
  reorderAccounts,
  selectFallbackAccount,
  snapshotCurrentAccount,
  switchAccountWithRestart,
  updateAccountQuotaSnapshot,
} from './accounts.mjs';
import {
  addConversationToGroup,
  createConversationGroup,
  deleteConversationGroup,
  moveConversationBetweenGroups,
  moveConversationGroup,
  readConversationGroupsStore,
  removeConversationFromGroup,
  renameConversationGroup,
  reorderConversationGroupItems,
  reorderConversationGroups,
  syncConversationMetadata,
  toggleConversationGroupCollapse,
} from './conversation-groups.mjs';
import {
  createFollowAppController,
  getMacFrontmostBundleId,
  isAntigravityBundleId,
  isAntigravityProcessRunning,
  readAntigravityHostVersion,
  stopDaemonPid,
} from './platform.mjs';
import {
  computeBatchEligibleSummary,
  createBatchKeepAliveStore,
} from './batch-keepalive.mjs';
import { isThirdPartyQuotaPoolKey } from './formatting.mjs';
import { createKeepAliveManager } from './keepalive.mjs';
import {
  checkConversationDbCompatibility,
  getDbSignature,
  parseConversationTurns,
  resolveConversationDbPath,
} from './proto-metrics.mjs';
import {
  createThinkingTranslator,
} from './thinking-translator.mjs';
import {
  detectExternalEditors,
  executeExternalFileAction,
} from './external-editors.mjs';
import {
  buildEarlyDetachedBootstrapExpression,
  createDetachedWindowCoordinator,
} from './detached-window.mjs';
import { TokenPricingManager } from './token-pricing.mjs';
import { createUsageStatsManager } from './usage-stats.mjs';
import {
  DEFAULT_HTML_OPEN_DEFAULT,
  DEFAULT_QUOTA_COLOR_THEME,
  readUiPrefsStore,
  sanitizeCompatStatePref,
  sanitizeWindowBounds,
  updateCompatStatePref,
  updateConversationWidthPref,
  updateFileOpenDefaultPref,
  updateHtmlOpenDefaultPref,
  updateQuotaColorThemePref,
  updateShowClaudeQuotaPref,
  updateShowCollapsedGroupCountPref,
  updateThinkingSourcePref,
} from './ui-prefs.mjs';

const UUID_RE = /^[0-9a-f-]{36}$/i;
const ALLOWED_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i;

export async function cleanupOpenTargets(channel = 'stable') {
  const { portFile } = getAppDataPaths(channel);
  const port = readDebugPort(portFile);
  if (!port) return 0;
  const targets = await fetchCdpTargets(port);
  let cleaned = 0;
  for (const t of targets) {
    if (t.type !== 'page' || !ALLOWED_ORIGIN_RE.test(String(t.url || '')) || !t.webSocketDebuggerUrl) continue;
    try {
      const client = await createCdpClient(t.webSocketDebuggerUrl);
      await client.send('Runtime.evaluate', {
        expression: 'window.__aqCleanup && window.__aqCleanup()',
        returnByValue: true,
      });
      client.close();
      cleaned += 1;
    } catch {}
  }
  return cleaned;
}

export async function stopRunningDaemon(channel = 'stable') {
  const { stateDir } = getAppDataPaths(channel);
  const pidFile = path.join(stateDir, `daemon-${channel}.pid`);
  if (!fs.existsSync(pidFile)) return false;
  const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  const stopped = pid > 0 && pid !== process.pid ? await stopDaemonPid(pid) : false;
  try {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(pid)) {
      fs.unlinkSync(pidFile);
    }
  } catch {}
  return stopped;
}

/**
 * 根据 GetUserStatus 返回的真实登录邮箱判定切号守卫状态，避免仅凭进入工作台误判成功。
 */
export function evaluatePostSwitchEmailCheck({
  expectedEmail = '',
  observedEmail = '',
  mismatchObservedAt = 0,
  now = Date.now(),
  confirmDelayMs = 2_500,
} = {}) {
  const expected = String(expectedEmail || '').trim();
  const observed = String(observedEmail || '').trim();
  if (!expected) {
    return { status: 'matched', mismatchObservedAt: 0, reason: '' };
  }
  if (!observed) {
    return { status: 'pending', mismatchObservedAt: 0, reason: '' };
  }
  if (observed.toLowerCase() === expected.toLowerCase()) {
    return { status: 'matched', mismatchObservedAt: 0, reason: '' };
  }
  const firstAt = mismatchObservedAt > 0 ? mismatchObservedAt : now;
  if (now - firstAt < confirmDelayMs) {
    return { status: 'mismatch_pending', mismatchObservedAt: firstAt, reason: '' };
  }
  return {
    status: 'mismatch',
    mismatchObservedAt: firstAt,
    reason: `切换账号未生效：目标为 ${expected}，当前实际登录为 ${observed}`,
  };
}

export async function runDaemon({
  once = false,
  channel = 'stable',
  followApp = false,
  startupGraceMs = 60_000,
  exitConfirmTicks = 3,
  skipKillExistingPid = false,
  restoreLayoutOnColdStart = false,
  updateManager = null,
  onRegisterControls = null,
  log = console.log,
} = {}) {
  const paths = getAppDataPaths(channel);
  migrateLegacyStateDir(paths);
  fs.mkdirSync(paths.stateDir, { recursive: true });
  const pidFile = path.join(paths.stateDir, `daemon-${channel}.pid`);

  if (!once) {
    try {
      if (!skipKillExistingPid && fs.existsSync(pidFile)) {
        const existingPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
        if (existingPid > 0 && existingPid !== process.pid) {
          await stopDaemonPid(existingPid);
        }
      }
      fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
    } catch {}
  }

  let userCfg = readUserConfig(paths.stateDir);
  let { version, script } = buildClientScript(userCfg);
  const accountSupport = getAccountSwitchSupport();
  const followController = followApp
    ? createFollowAppController({ startupGraceMs, exitConfirmTicks })
    : null;
  const keepAliveManager = createKeepAliveManager({ stateDir: paths.stateDir });
  const thinkingTranslator = createThinkingTranslator({
    getAiConfig: () => ({
      apiKey: userCfg.aiApiKey,
      endpoint: userCfg.aiEndpoint,
      model: userCfg.aiModel,
      briefPrompt: userCfg.aiBriefPrompt,
    }),
  });
  const batchStore = createBatchKeepAliveStore();
  const attached = new Map(); // targetId -> session state
  const ipc = createDaemonIpcBridge({ sessions: attached, log });
  const browserPreload = createBrowserPreloadBridge({
    getEarlyScript: () => (userCfg.zhUi !== false ? buildEarlyOfficialI18nScript() : ''),
    log,
  });
  const attachingIds = new Set(); // in-flight attachTarget guard
  const attachingPromises = new Map(); // targetId -> Promise<void>
  const targetAttachTracker = createTargetAttachTracker();
  const detachedWindows = createDetachedWindowCoordinator();
  let hadLiveAntigravityTargets = false;
  const turnsCache = new Map(); // dbPath -> { sig, payload }
  let stopping = false;
  let switchInFlight = false;
  let externalRestartInFlight = false;
  let wakeLoop = null;
  let sleepTimer = null;
  let postSwitchAuthGuard = null;
  let lastHealthyEmail = '';
  let batchHealthyEmails = [];

  const clearPostSwitchAuthGuard = () => {
    postSwitchAuthGuard = null;
  };

  const recordHealthyAccountEmail = (email, { fromBatch = false } = {}) => {
    const clean = String(email || '').trim();
    if (!clean) return;
    lastHealthyEmail = clean;
    if (fromBatch) {
      const lower = clean.toLowerCase();
      if (!batchHealthyEmails.some((e) => e.toLowerCase() === lower)) {
        batchHealthyEmails.push(clean);
      }
    }
  };

  const armPostSwitchAuthGuard = ({
    mode = 'interactive',
    targetAccountId = '',
    targetEmail = '',
    originFailedEmail = '',
    originFailureReason = '',
    recoveryAttempts = 0,
    excludedIds = [],
    prevLsAuthLines = [],
    fromBatchReturn = false,
  } = {}) => {
    const excludedSet = new Set(
      (Array.isArray(excludedIds) ? excludedIds : [...(excludedIds || [])])
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean)
    );
    postSwitchAuthGuard = {
      mode,
      targetAccountId: String(targetAccountId || '').trim(),
      targetEmail: String(targetEmail || '').trim(),
      originFailedEmail: String(originFailedEmail || '').trim(),
      originFailureReason: String(originFailureReason || '').trim(),
      startedAt: Date.now(),
      unauthObservedAt: 0,
      lastProbeAt: 0,
      lastUserProbeAt: 0,
      mismatchObservedAt: 0,
      lastObservedEmail: '',
      lastAuthValid: null,
      lastAuthReason: '',
      lastFailureKey: '',
      recoveryAttempts: Number(recoveryAttempts) || 0,
      excludedIds: excludedSet,
      prevLsAuthLines: Array.isArray(prevLsAuthLines) ? prevLsAuthLines : [],
      fromBatchReturn: Boolean(fromBatchReturn),
      handling: false,
    };
  };

  const logAuthGuardDiagnostics = (guard, reason) => {
    log(`[auth-guard] target=${guard?.targetEmail || guard?.targetAccountId || 'unknown'} mode=${guard?.mode} failed: ${reason || 'unknown'}`);
    if (Array.isArray(guard?.prevLsAuthLines) && guard.prevLsAuthLines.length > 0) {
      log(`[auth-guard] prev language_server.log auth lines:\n  ${guard.prevLsAuthLines.join('\n  ')}`);
    }
    const liveLines = captureLastLanguageServerAuthLines({ channel });
    if (liveLines.length > 0) {
      log(`[auth-guard] failed launch language_server.log auth lines:\n  ${liveLines.join('\n  ')}`);
    }
  };

  const wakeDaemonLoop = () => {
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (wakeLoop) {
      const fn = wakeLoop;
      wakeLoop = null;
      fn();
    }
  };

  const pricingManager = new TokenPricingManager({
    stateDir: paths.stateDir,
    refreshOnInitialize: !once,
  });
  await pricingManager.initialize();
  const usageStatsManager = createUsageStatsManager({
    stateDir: paths.stateDir,
    conversationsDir: paths.conversationsDir,
    pricingManager,
    log,
  });
  let latestLiveQuota = null; // { email, quotaData, fetchedAt }
  const pushLiveQuotaToSession = (session, payload = latestLiveQuota) =>
    payload ? ipc.push(session, 'liveQuota', payload) : Promise.resolve();
  const broadcastLiveQuota = (payload, opts) =>
    payload ? ipc.broadcast('liveQuota', payload, opts) : Promise.resolve();
  const pushQuotaSummaryToSession = (session) =>
    ipc.push(session, 'quotaSummary', usageStatsManager.getQuotaSummaryPayload());
  const pushQuotaSummaryToAllSessions = () =>
    ipc.broadcast('quotaSummary', usageStatsManager.getQuotaSummaryPayload());
  if (!once) {
    // 后台非阻塞刷新会话缓存（如缓存升版补齐 execId 后自动重推满额统计）
    void usageStatsManager
      .refreshUsageCache()
      .then((res) => {
        if (res?.scanned > 0) void pushQuotaSummaryToAllSessions();
      })
      .catch(() => {});
  }
  const handleUsageStatsAction = async (session, msg) => {
    if (!session?.client?.isOpen() || !session.hostConfirmed) return;
    const type = String(msg?.type || '');
    const requestId = String(msg?.requestId || '');
    const pushResult = (payload) => ipc.push(session, 'usageStats', payload);
    try {
      if (type === 'get-summary') {
        await pushQuotaSummaryToSession(session);
        return;
      }
      if (type === 'get-history') {
        const data = usageStatsManager.getQuotaHistoryPayload({
          email: String(msg?.email || ''),
          window: String(msg?.window || 'all'),
        });
        await pushResult({ type: 'history', requestId, ok: true, data });
        return;
      }
      if (type === 'delete-history-item') {
        usageStatsManager.deleteHistoryItem({
          email: String(msg?.email || ''),
          id: String(msg?.id || ''),
        });
        const data = usageStatsManager.getQuotaHistoryPayload({
          email: String(msg?.filterEmail || ''),
          window: String(msg?.filterWindow || 'all'),
        });
        await pushResult({ type: 'history', requestId, ok: true, data });
        await pushQuotaSummaryToAllSessions();
        return;
      }
      if (type === 'query-usage') {
        const data = await usageStatsManager.queryTimeRangeStats({
          preset: String(msg?.preset || '7d'),
          startMs: Number(msg?.startMs || 0),
          endMs: Number(msg?.endMs || 0),
          forceRefresh: Boolean(msg?.forceRefresh),
        });
        await pushResult({ type: 'usage', requestId, ok: true, data });
      }
    } catch (err) {
      await pushResult({
        type: type === 'get-history' || type === 'delete-history-item' ? 'history' : 'usage',
        requestId,
        ok: false,
        error: String(err?.message || '统计查询失败'),
      });
    }
  };
  const unsubscribePricing = pricingManager.onChange(() => {
    wakeDaemonLoop();
    void pushQuotaSummaryToAllSessions();
  });

  const buildUpdatePayload = () =>
    updateManager
      ? updateManager.getState()
      : {
          currentVersion: readPackageVersion(),
          mode: isSea() ? 'formal' : 'dev',
          enabled: false,
          canAutoUpdate: false,
          available: false,
          opening: false,
          status: 'idle',
        };
  const pushUpdateToSession = (session) => ipc.push(session, 'update', buildUpdatePayload());
  const pushUpdateToAllSessions = () => ipc.broadcast('update', buildUpdatePayload());

  const handleUpdateAction = async (_session, msg) => {
    if (!updateManager) return;
    const type = String(msg?.type || '');
    if (type === 'check') {
      await updateManager.checkNow({ manual: false });
    } else if (type === 'open') {
      await updateManager.openUpdate?.({ requestId: msg?.requestId ?? null });
    } else if (type === 'install') {
      await updateManager.installUpdate();
    } else if (type === 'open-release') {
      updateManager.openReleasePage();
    }
  };

  const unsubscribeUpdate = updateManager?.subscribe?.(() => {
    void pushUpdateToAllSessions();
  });

  const resolveSessionEmail = (session, preferred = '') => {
    const clean = String(preferred || session?.activeEmail || '').trim();
    if (clean) return clean;
    const stored = readLastLoginEmail(paths.appSupportDir);
    if (stored && session) session.activeEmail = stored;
    return stored;
  };

  const pushAccountsToSession = async (session, extra = {}) => {
    if (!session?.client?.isOpen() || !session.hostConfirmed) return;
    const activeEmail = extra.resolvedEmail !== undefined
      ? extra.resolvedEmail
      : resolveSessionEmail(session, extra.activeEmail);
    const accountsList = Array.isArray(extra.accounts)
      ? extra.accounts
      : accountSupport.supported
        ? listAccounts(paths.accountsFile, activeEmail)
        : [];
    const includeClaude = readUiPrefsStore(paths.uiPrefsFile).showClaudeQuota === true;
    const batchSummary = extra.batchSummary || (
      accountSupport.supported
        ? computeBatchEligibleSummary({
            accounts: accountsList,
            activeEmail,
            getKeepAliveState: (email) => keepAliveManager.getState(email),
            includeClaude,
          })
        : { eligibleCount: 0, hasEnabledSwitch: false, note: accountSupport.reason || '' }
    );
    const payload = {
      supported: accountSupport.supported,
      unsupportedReason: accountSupport.reason,
      accounts: accountsList,
      batchSummary,
      busy: Boolean(extra.busy ?? (switchInFlight || batchStore.getRaw().active)),
      status: String(extra.status || ''),
      error: String(extra.error || ''),
    };
    await ipc.push(session, 'accounts', payload);
  };

  const pushAccountsToAllSessions = async (extra = {}) => {
    const sessions = [...attached.values()];
    if (sessions.length === 0) return;
    let fallbackEmail;
    let baseList = null;
    const accountsByEmail = new Map();
    const summaryByEmail = new Map();
    if (accountSupport.supported && !Array.isArray(extra.accounts)) {
      baseList = listAccounts(paths.accountsFile, '');
    }
    const resolveSharedAccounts = (email) => {
      if (Array.isArray(extra.accounts)) return extra.accounts;
      if (!accountSupport.supported || !baseList) return [];
      const key = String(email || '').trim().toLowerCase();
      if (!accountsByEmail.has(key)) {
        accountsByEmail.set(
          key,
          baseList.map((item) => ({
            ...item,
            active: Boolean(key && item.email.toLowerCase() === key),
          }))
        );
      }
      return accountsByEmail.get(key);
    };
    const includeClaude = readUiPrefsStore(paths.uiPrefsFile).showClaudeQuota === true;
    const resolveSharedSummary = (email, accountsForEmail) => {
      if (extra.batchSummary) return extra.batchSummary;
      if (!accountSupport.supported) {
        return { eligibleCount: 0, hasEnabledSwitch: false, note: accountSupport.reason || '' };
      }
      const key = String(email || '').trim().toLowerCase();
      if (!summaryByEmail.has(key)) {
        summaryByEmail.set(
          key,
          computeBatchEligibleSummary({
            accounts: accountsForEmail,
            activeEmail: email,
            getKeepAliveState: (acctEmail) => keepAliveManager.getState(acctEmail),
            includeClaude,
          })
        );
      }
      return summaryByEmail.get(key);
    };
    await Promise.allSettled(
      sessions.map((s) => {
        let resolvedEmail = String(extra.activeEmail || s?.activeEmail || '').trim();
        if (!resolvedEmail) {
          if (fallbackEmail === undefined) {
            fallbackEmail = readLastLoginEmail(paths.appSupportDir);
          }
          resolvedEmail = fallbackEmail;
          if (resolvedEmail && s) s.activeEmail = resolvedEmail;
        }
        const accountsForEmail = resolveSharedAccounts(resolvedEmail);
        return pushAccountsToSession(s, {
          ...extra,
          resolvedEmail,
          accounts: accountsForEmail,
          batchSummary: resolveSharedSummary(resolvedEmail, accountsForEmail),
        });
      })
    );
  };

  const buildGroupsPayload = (extra = {}) => {
    const store = extra.store || readConversationGroupsStore(paths.groupsFile);
    return {
      collapsedSection: Boolean(store.collapsedSection),
      groups: Array.isArray(store.groups) ? store.groups : [],
      error: String(extra.error || ''),
    };
  };
  const pushGroupsToSession = (session, extra = {}) => ipc.push(session, 'groups', buildGroupsPayload(extra));
  const pushGroupsToAllSessions = (extra = {}) => ipc.broadcast('groups', buildGroupsPayload(extra));

  let cachedEditors = null;
  let cachedEditorsAt = 0;
  let cachedEditorsKey = '';
  const getDetectedEditors = (force = false) => {
    const now = Date.now();
    const key = `${userCfg.ideaPath || ''}\0${userCfg.notepadPath || ''}`;
    if (!force && cachedEditors && cachedEditorsKey === key && now - cachedEditorsAt < 15_000) {
      return cachedEditors;
    }
    cachedEditors = detectExternalEditors({
      customIdeaPath: userCfg.ideaPath || '',
      customNotepadPath: userCfg.notepadPath || '',
    });
    cachedEditorsAt = now;
    cachedEditorsKey = key;
    return cachedEditors;
  };

  let cachedHostCompatSnapshot = null;
  let cachedHostCompatAt = 0;
  const getHostCompatBackendSnapshot = (force = false) => {
    const now = Date.now();
    if (!force && cachedHostCompatSnapshot && now - cachedHostCompatAt < 30_000) {
      return cachedHostCompatSnapshot;
    }
    cachedHostCompatSnapshot = {
      hostVersion: readAntigravityHostVersion({ channel, stateDir: paths.stateDir }),
      dbSchema: checkConversationDbCompatibility(paths.conversationsDir),
    };
    cachedHostCompatAt = now;
    return cachedHostCompatSnapshot;
  };

  const buildUiPrefsPayload = (extra = {}) => {
    const store = extra.store || readUiPrefsStore(paths.uiPrefsFile);
    const editors = getDetectedEditors(Boolean(extra.refreshEditors));
    const compatBackend = getHostCompatBackendSnapshot(Boolean(extra.refreshCompat));
    const compatSaved = sanitizeCompatStatePref(store.compatState);
    const envAiKey = String(process.env.AQ_AI_API_KEY || process.env.ZHIPU_API_KEY || '').trim();
    const effectiveAiKey = userCfg.aiApiKey || envAiKey;
    return {
      convWidthMode: store.convWidthMode,
      convMaxWidth: store.convMaxWidth,
      thinkingTranslateSource: store.thinkingTranslateSource || 'auto',
      showCollapsedGroupCount: store.showCollapsedGroupCount !== false,
      showClaudeQuota: store.showClaudeQuota === true,
      fileOpenDefault: store.fileOpenDefault || 'builtin',
      htmlOpenDefault: store.htmlOpenDefault || DEFAULT_HTML_OPEN_DEFAULT,
      quotaColorTheme: store.quotaColorTheme || DEFAULT_QUOTA_COLOR_THEME,
      hostCompat: {
        hostVersion: compatBackend.hostVersion || '',
        lastOkHostVersion: compatSaved.lastOkHostVersion || '',
        dismissedSig: compatSaved.dismissedSig || '',
        dbSchema: compatBackend.dbSchema,
      },
      externalEditors: {
        platform: editors.platform || process.platform,
        options: Array.isArray(editors.options) ? editors.options : [],
        browserOptions: Array.isArray(editors.browserOptions) ? editors.browserOptions : [],
      },
      aiKeyConfigured: Boolean(effectiveAiKey),
      aiApiKey: userCfg.aiApiKey || '',
      hasEnvAiKey: Boolean(envAiKey),
      aiKeySource: userCfg.aiApiKey ? 'config' : envAiKey ? 'env' : '',
      aiEndpoint: userCfg.aiEndpoint || '',
      aiModel: userCfg.aiModel || '',
      ...(extra.aiSavedRequestId ? { aiSavedRequestId: String(extra.aiSavedRequestId) } : {}),
      ...(extra.aiSaveError ? { aiSaveError: String(extra.aiSaveError) } : {}),
    };
  };
  const pushUiPrefsToSession = (session, extra = {}) => ipc.push(session, 'uiPrefs', buildUiPrefsPayload(extra));
  const pushUiPrefsToAllSessions = (extra = {}) => ipc.broadcast('uiPrefs', buildUiPrefsPayload(extra));

  const handleUiPrefsAction = async (session, msg) => {
    const type = String(msg?.type || '');
    if (type === 'get') {
      userCfg = readUserConfig(paths.stateDir);
      await pushUiPrefsToSession(session, { refreshEditors: true });
      return;
    }
    if (type === 'set-conv-width') {
      const store = updateConversationWidthPref(paths.uiPrefsFile, {
        mode: msg?.mode,
        width: msg?.width,
      });
      await pushUiPrefsToAllSessions({ store });
      return;
    }
    if (type === 'set-thinking-source') {
      const store = updateThinkingSourcePref(paths.uiPrefsFile, msg?.source);
      await pushUiPrefsToAllSessions({ store });
      return;
    }
    if (type === 'set-show-collapsed-group-count') {
      const store = updateShowCollapsedGroupCountPref(paths.uiPrefsFile, msg?.show !== false);
      await pushUiPrefsToAllSessions({ store });
      return;
    }
    if (type === 'set-show-claude-quota') {
      const store = updateShowClaudeQuotaPref(paths.uiPrefsFile, msg?.show === true);
      await pushUiPrefsToAllSessions({ store });
      await pushAccountsToAllSessions();
      return;
    }
    if (type === 'set-file-open-default') {
      const store = updateFileOpenDefaultPref(paths.uiPrefsFile, msg?.target);
      await pushUiPrefsToAllSessions({ store });
      return;
    }
    if (type === 'set-html-open-default') {
      const store = updateHtmlOpenDefaultPref(paths.uiPrefsFile, msg?.target);
      await pushUiPrefsToAllSessions({ store });
      return;
    }
    if (type === 'set-quota-color-theme') {
      const store = updateQuotaColorThemePref(paths.uiPrefsFile, msg?.theme);
      await pushUiPrefsToAllSessions({ store });
      return;
    }
    if (type === 'set-compat-state') {
      const patch = {};
      if (typeof msg?.lastOkHostVersion === 'string') {
        patch.lastOkHostVersion = msg.lastOkHostVersion;
      }
      if (typeof msg?.dismissedSig === 'string') {
        patch.dismissedSig = msg.dismissedSig;
      }
      const store = updateCompatStatePref(paths.uiPrefsFile, patch);
      await pushUiPrefsToAllSessions({ store });
      return;
    }
    if (type === 'set-ai-config') {
      const reqId = typeof msg?.requestId === 'string' ? msg.requestId : '';
      const patch = {};
      if (msg?.clearKey === true) {
        patch.aiApiKey = '';
      } else if (typeof msg?.apiKey === 'string') {
        patch.aiApiKey = msg.apiKey.trim();
      }
      if (typeof msg?.endpoint === 'string') {
        patch.aiEndpoint = msg.endpoint.trim();
      }
      if (typeof msg?.model === 'string') {
        patch.aiModel = msg.model.trim();
      }
      try {
        userCfg = writeUserConfig(paths.stateDir, patch);
        for (const s of attached.values()) {
          s.lastThinkingPushSig = '';
        }
        await pushUiPrefsToAllSessions({ aiSavedRequestId: reqId });
      } catch (err) {
        await pushUiPrefsToSession(session, {
          aiSavedRequestId: reqId,
          aiSaveError: String(err?.message || '保存本地配置失败'),
        });
      }
    }
  };

  const handleFileAction = async (session, msg) => {
    const action =
      msg?.type === 'reveal' ? 'reveal' : msg?.type === 'system-open' ? 'system-open' : 'open';
    const res = await executeExternalFileAction(
      {
        action,
        mode: String(msg?.mode || 'idea-project'),
        uri: String(msg?.uri || ''),
        line: msg?.line ?? null,
        column: msg?.column ?? null,
        customIdeaPath: userCfg.ideaPath || '',
        customNotepadPath: userCfg.notepadPath || '',
      },
      { editors: getDetectedEditors() }
    );
    if (!res?.ok && res?.error) {
      await ipc.push(session, 'fileToast', { ok: false, message: String(res.error) });
    }
  };

  const windowManager = createDaemonWindowManager({
    attached,
    attachingIds,
    attachingPromises,
    detachedWindows,
    ipc,
    paths,
    channel,
    once,
    restoreLayoutOnColdStart,
    isStopping: () => stopping,
    isSwitchInFlight: () => switchInFlight,
    isExternalRestartInFlight: () => externalRestartInFlight,
    isBatchActive: () => batchStore.getRaw().active,
    attachTarget: (...args) => attachTarget(...args),
    wakeDaemonLoop,
    log,
  });
  const {
    pushDetachedWindowState,
    pushWindowActionStatus,
    pushDetachedWindowsToSession,
    pushDetachedWindowsToAllSessions,
    persistSessionDetachedBounds,
    applyDetachedWindowBounds,
    snapshotWindowsBeforeRestart,
    persistWindowLayoutSnapshot,
    observeSteadyWindowLayout,
    scheduleColdStartLayoutRestore,
    schedulePostRestartRestore,
    armColdStartLayoutRestoreIfNeeded,
    maybeRunPendingDetachedRestore,
    handleWindowAction,
  } = windowManager;

  const handleThinkingAction = createDaemonThinkingHandler({
    conversationsDir: paths.conversationsDir,
    thinkingTranslator,
    ipc,
  });

  const pushKeepAliveToSession = (session, accountEmail = '') =>
    ipc.push(session, 'keepAlive', keepAliveManager.getState(resolveSessionEmail(session, accountEmail)));

  const pushKeepAliveToAllSessions = async (accountEmail = '') => {
    await Promise.allSettled([...attached.values()].map((s) => pushKeepAliveToSession(s, accountEmail)));
  };

  const handleKeepAliveAction = async (session, msg) => {
    const type = String(msg?.type || '');
    const accountEmail = resolveSessionEmail(session, msg?.accountEmail);
    if (accountEmail && session) {
      session.activeEmail = accountEmail;
    }
    if (type === 'get') {
      await pushKeepAliveToSession(session, accountEmail);
      return;
    }
    if (type === 'toggle') {
      keepAliveManager.setPoolEnabled({
        accountEmail,
        poolKey: msg?.poolKey,
        enabled: Boolean(msg?.enabled),
      });
      await pushKeepAliveToAllSessions(accountEmail);
      await pushAccountsToAllSessions();
      return;
    }
    if (type === 'set-model') {
      keepAliveManager.setPoolModel({
        accountEmail,
        poolKey: msg?.poolKey,
        modelId: msg?.modelId,
      });
      await pushKeepAliveToAllSessions(accountEmail);
      return;
    }
    if (type === 'claim') {
      const requestId = String(msg?.requestId || '');
      const claudeVisible = readUiPrefsStore(paths.uiPrefsFile).showClaudeQuota === true;
      const res =
        !claudeVisible && isThirdPartyQuotaPoolKey(msg?.poolKey)
          ? { allowed: false, reason: 'claude_hidden' }
          : keepAliveManager.claimTrigger({
              accountEmail,
              poolKey: msg?.poolKey,
              manual: Boolean(msg?.manual),
              cascadeId: msg?.cascadeId,
            });
      if (res.allowed) {
        await pushKeepAliveToAllSessions(accountEmail);
      }
      await ipc.push(session, 'keepAliveClaim', { requestId, ...res });
      return;
    }
    if (type === 'complete') {
      keepAliveManager.completeTrigger({
        accountEmail,
        poolKey: msg?.poolKey,
        runId: msg?.runId,
        ok: Boolean(msg?.ok),
        modelLabel: msg?.modelLabel,
        error: msg?.error,
      });
      if (msg?.cascadeId) {
        keepAliveManager.recordHiddenCascadeId({
          accountEmail,
          cascadeId: msg.cascadeId,
        });
      }
      await pushKeepAliveToAllSessions(accountEmail);
      return;
    }
  };

  const recoverToFallbackAccount = async ({
    failedAccountId = '',
    failedEmail = '',
    originFailedEmail = '',
    originFailureReason = '',
    recoveryAttempts = 0,
    excludedIds = [],
    reason = '登录态校验未通过',
    background = false,
    fromBatchReturn = false,
  } = {}) => {
    const maxRecoveryAttempts = 3;
    const nextExclude = new Set(
      (Array.isArray(excludedIds) ? excludedIds : [...(excludedIds || [])])
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean)
    );
    if (failedAccountId) nextExclude.add(String(failedAccountId).trim().toLowerCase());
    if (failedEmail) nextExclude.add(String(failedEmail).trim().toLowerCase());

    const rootFailedEmail = originFailedEmail || failedEmail || failedAccountId;
    const rootFailureReason = originFailureReason || reason;
    const preferredIds = [...batchHealthyEmails, lastHealthyEmail].filter(Boolean);
    const fallback =
      recoveryAttempts < maxRecoveryAttempts
        ? selectFallbackAccount({
            accountsFile: paths.accountsFile,
            excludeIds: nextExclude,
            preferredIds,
          })
        : null;

    if (!fallback) {
      const errMsg = `账号 ${rootFailedEmail} 登录校验未通过（${rootFailureReason}），且暂无可用备用账号，请检查网络或重新登录`;
      log(`[auth-guard] fallback exhausted: ${errMsg}`);
      if (!fromBatchReturn || !batchStore.getRaw().active) {
        sendSystemNotification({
          title: 'Antigravity 账号登录态异常',
          message: errMsg,
        });
        await pushAccountsToAllSessions({ busy: false, error: errMsg });
      }
      return { recovered: false, error: errMsg };
    }

    const statusMsg = `${failedEmail || failedAccountId} 登录校验未通过，正自动切换至正常账号 ${fallback.email}…`;
    log(`[auth-guard] auto-switching to fallback account ${fallback.email} (attempt ${recoveryAttempts + 1}/${maxRecoveryAttempts})...`);
    windowManager.extendPendingRestoreForRelaunch({
      prevTargetIds: new Set(attached.keys()),
    });
    latestLiveQuota = null;
    switchInFlight = true;
    await pushAccountsToAllSessions({
      activeEmail: fallback.email,
      busy: true,
      status: statusMsg,
    });

    let switched = null;
    let switchErr = '';
    try {
      switched = await switchAccountWithRestart({
        accountId: fallback.id || fallback.email,
        accountsFile: paths.accountsFile,
        appSupportDir: paths.appSupportDir,
        channel,
        background,
      });
    } catch (err) {
      switchErr = String(err?.message || '自动切换备用账号失败');
      log(`[auth-guard] fallback switch to ${fallback.email} failed: ${switchErr}`);
    } finally {
      switchInFlight = false;
      targetAttachTracker.reset();
    }

    if (switchErr) {
      if (!fromBatchReturn || !batchStore.getRaw().active) {
        await pushAccountsToAllSessions({ busy: false, error: switchErr });
      }
      return { recovered: false, error: switchErr };
    }

    armPostSwitchAuthGuard({
      mode: 'interactive',
      targetAccountId: switched?.id || fallback.id,
      targetEmail: switched?.email || fallback.email,
      originFailedEmail: rootFailedEmail,
      originFailureReason: rootFailureReason,
      recoveryAttempts: recoveryAttempts + 1,
      excludedIds: nextExclude,
      prevLsAuthLines: switched?.prevLsAuthLines || [],
      fromBatchReturn,
    });
    if (fromBatchReturn && batchStore.getRaw().active) {
      batchStore.getRaw().stepPhaseStartedAt = Date.now();
    }
    return { recovered: true, fallbackEmail: switched?.email || fallback.email };
  };

  let failCurrentBatchStep = async () => false;
  let finishBatchReturnVerification = async () => null;

  const {
    pushBatchKeepAliveToSession,
    pushBatchKeepAliveToAllSessions,
    checkBatchKeepAliveTimeouts,
    handleBatchKeepAliveAction,
    failCurrentBatchStep: failBatchStepImpl,
    finishBatchReturnVerification: finishBatchReturnVerificationImpl,
  } = createDaemonBatchKeepAliveManager({
    batchStore,
    attached,
    targetAttachTracker,
    accountSupport,
    keepAliveManager,
    paths,
    channel,
    ipc,
    log,
    isStopping: () => stopping,
    isSwitchInFlight: () => switchInFlight,
    setSwitchInFlight: (flag) => {
      switchInFlight = Boolean(flag);
    },
    clearLatestLiveQuota: () => {
      latestLiveQuota = null;
    },
    resolveSessionEmail,
    snapshotWindowsBeforeRestart,
    persistWindowLayoutSnapshot,
    schedulePostRestartRestore,
    pushAccountsToSession,
    pushAccountsToAllSessions,
    usageStatsManager,
    pushQuotaSummaryToAllSessions,
    triggerTick: () => tick(),
    armPostSwitchAuthGuard,
    clearPostSwitchAuthGuard,
    hasPostSwitchAuthGuard: () => Boolean(postSwitchAuthGuard),
    recordHealthyAccountEmail,
    clearBatchHealthyEmails: () => {
      batchHealthyEmails = [];
    },
    recoverFromFailedReturn: recoverToFallbackAccount,
  });
  failCurrentBatchStep = failBatchStepImpl;
  finishBatchReturnVerification = finishBatchReturnVerificationImpl;

  const handleGroupAction = async (session, msg) => {
    const type = String(msg?.type || '');
    try {
      if (type === 'list') {
        await pushGroupsToSession(session);
        return;
      }
      if (type === 'create') {
        const { store } = createConversationGroup(paths.groupsFile, {
          name: msg?.name,
          parentId: msg?.parentId || '',
          initialItem: msg?.item || null,
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'rename') {
        const store = renameConversationGroup(paths.groupsFile, {
          groupId: msg?.groupId,
          name: msg?.name,
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'delete') {
        const store = deleteConversationGroup(paths.groupsFile, {
          groupId: msg?.groupId,
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'toggle-collapse') {
        const store = toggleConversationGroupCollapse(paths.groupsFile, {
          groupId: msg?.groupId,
          section: Boolean(msg?.section),
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'add-item') {
        const store = addConversationToGroup(paths.groupsFile, {
          groupId: msg?.groupId,
          item: msg?.item,
          beforeCascadeId: msg?.beforeCascadeId || '',
          afterCascadeId: msg?.afterCascadeId || '',
          beforeGroupId: msg?.beforeGroupId || '',
          afterGroupId: msg?.afterGroupId || '',
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'remove-item') {
        const store = removeConversationFromGroup(paths.groupsFile, {
          groupId: msg?.groupId,
          cascadeId: msg?.cascadeId,
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'move-item') {
        const store = moveConversationBetweenGroups(paths.groupsFile, {
          fromGroupId: msg?.fromGroupId,
          toGroupId: msg?.toGroupId,
          item: msg?.item,
          beforeCascadeId: msg?.beforeCascadeId || '',
          afterCascadeId: msg?.afterCascadeId || '',
          beforeGroupId: msg?.beforeGroupId || '',
          afterGroupId: msg?.afterGroupId || '',
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'reorder-items') {
        const store = reorderConversationGroupItems(paths.groupsFile, {
          groupId: msg?.groupId,
          cascadeId: msg?.cascadeId || '',
          beforeCascadeId: msg?.beforeCascadeId || '',
          afterCascadeId: msg?.afterCascadeId || '',
          beforeGroupId: msg?.beforeGroupId || '',
          afterGroupId: msg?.afterGroupId || '',
          orderedCascadeIds: msg?.orderedCascadeIds,
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'move-group') {
        const store = moveConversationGroup(paths.groupsFile, {
          groupId: msg?.groupId,
          parentId: msg?.parentId || '',
          beforeGroupId: msg?.beforeGroupId || '',
          afterGroupId: msg?.afterGroupId || '',
          beforeCascadeId: msg?.beforeCascadeId || '',
          afterCascadeId: msg?.afterCascadeId || '',
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'reorder') {
        const store = reorderConversationGroups(paths.groupsFile, {
          orderedIds: msg?.orderedIds,
          parentId: msg?.parentId,
        });
        await pushGroupsToAllSessions({ store });
        return;
      }
      if (type === 'sync-meta') {
        const { store, changed } = syncConversationMetadata(paths.groupsFile, msg?.metadata || {});
        if (changed) {
          await pushGroupsToAllSessions({ store });
        }
      }
    } catch (err) {
      await pushGroupsToSession(session, {
        error: String(err?.message || '分组操作失败'),
      });
    }
  };

  const handleAccountAction = async (session, msg) => {
    const profile = msg?.profile && typeof msg.profile === 'object' ? msg.profile : null;
    const prevEmail = String(session?.activeEmail || '').trim().toLowerCase();
    if (profile?.email) {
      session.activeEmail = String(profile.email).trim();
    }
    const activeEmail = resolveSessionEmail(session, profile?.email || '');
    if (activeEmail && activeEmail.toLowerCase() !== prevEmail) {
      void pushKeepAliveToSession(session, activeEmail);
    }
    const type = String(msg?.type || '');
    if (activeEmail && msg?.quota) {
      const trackedChanged = usageStatsManager.recordQuotaSnapshot({
        email: activeEmail,
        planName: profile?.planName || '',
        quota: msg.quota,
      });
      if (trackedChanged) {
        void pushQuotaSummaryToAllSessions();
      }
    }
    if (msg?.rawQuota && Array.isArray(msg.rawQuota.groups)) {
      const fetchedAt = Number(msg.fetchedAt) || Date.now();
      const emailLower = String(activeEmail || '').trim().toLowerCase();
      const accountChanged =
        Boolean(emailLower && latestLiveQuota?.email && emailLower !== latestLiveQuota.email);
      if (!latestLiveQuota || accountChanged || fetchedAt >= latestLiveQuota.fetchedAt) {
        latestLiveQuota = { email: emailLower, quotaData: msg.rawQuota, fetchedAt };
        void broadcastLiveQuota(latestLiveQuota, { excludeTargetId: session?.targetId || '' });
      }
    }

    try {
      if (type === 'list') {
        await pushAccountsToSession(session, { activeEmail });
        return;
      }
      if (!accountSupport.supported) {
        await pushAccountsToSession(session, { activeEmail });
        return;
      }
      if (type === 'sync-quota') {
        const res = updateAccountQuotaSnapshot({
          accountsFile: paths.accountsFile,
          email: activeEmail,
          quota: msg?.quota || null,
        });
        if (res.updated) {
          await pushAccountsToAllSessions({ activeEmail });
        }
        return;
      }
      if (type === 'save') {
        try {
          const entry = snapshotCurrentAccount({
            accountsFile: paths.accountsFile,
            appSupportDir: paths.appSupportDir,
            profile: profile || {},
            quota: msg?.quota || null,
          });
          session.activeEmail = entry.email;
          await pushAccountsToAllSessions({
            activeEmail: entry.email,
            status: msg?.silent ? '' : `已保存账号 ${entry.email}`,
          });
        } catch (err) {
          if (msg?.silent) {
            await pushAccountsToSession(session, { activeEmail });
            return;
          }
          throw err;
        }
        return;
      }
      if (type === 'add-account' || type === 'prepare-add') {
        if (switchInFlight || batchStore.getRaw().active) return;
        clearPostSwitchAuthGuard();
        latestLiveQuota = null;
        switchInFlight = true;
        await pushAccountsToAllSessions({
          activeEmail,
          busy: true,
          status: '正在保存当前账号并重启 Antigravity 进入登录页…',
        });
        let prepareErr = null;
        try {
          log('[accounts] preparing new account login (restarting Antigravity)...');
          await prepareNewAccountWithRestart({
            accountsFile: paths.accountsFile,
            appSupportDir: paths.appSupportDir,
            channel,
            currentProfile: profile,
            currentQuota: msg?.quota || null,
          });
          log('[accounts] Antigravity relaunched for new account login');
        } catch (err) {
          prepareErr = err;
          log(`[accounts] prepare-add failed: ${err?.message || err}`);
        } finally {
          switchInFlight = false;
          targetAttachTracker.reset();
        }
        if (prepareErr) {
          await pushAccountsToAllSessions({
            activeEmail,
            busy: false,
            error: String(prepareErr?.message || '进入新账号登录失败'),
          });
        }
        return;
      }
      if (type === 'delete') {
        deleteAccount(paths.accountsFile, msg?.id);
        await pushAccountsToAllSessions({ activeEmail, status: '已删除账号快照' });
        return;
      }
      if (type === 'reorder') {
        const res = reorderAccounts(paths.accountsFile, msg?.orderedIds);
        if (res.changed) {
          await pushAccountsToAllSessions({ activeEmail });
        }
        return;
      }
      if (type === 'switch') {
        if (switchInFlight || batchStore.getRaw().active) return;
        const switchSnap = await snapshotWindowsBeforeRestart(session);
        persistWindowLayoutSnapshot(switchSnap);
        const {
          detachedItems: detachedToRestore,
          mainItems: mainToRestore,
          focusTarget,
          expectedMainCount,
        } = switchSnap;
        const prevTargetIds = new Set(attached.keys());
        clearPostSwitchAuthGuard();
        windowManager.clearPendingRestore();
        latestLiveQuota = null;
        switchInFlight = true;
        await pushAccountsToAllSessions({
          activeEmail,
          busy: true,
          status: '正在切换账号并重启 Antigravity…',
        });
        let switchErr = null;
        let switchedResult = null;
        try {
          log(`[accounts] switching account to ${String(msg?.id || '')} (restarting Antigravity)...`);
          switchedResult = await switchAccountWithRestart({
            accountId: msg?.id,
            accountsFile: paths.accountsFile,
            appSupportDir: paths.appSupportDir,
            channel,
            currentProfile: profile,
            currentQuota: msg?.quota || null,
          });
          log('[accounts] Antigravity relaunched after account switch');
        } catch (err) {
          switchErr = err;
          log(`[accounts] switch failed: ${err?.message || err}`);
        } finally {
          switchInFlight = false;
          targetAttachTracker.reset();
        }
        if (switchErr) {
          windowManager.clearPendingRestore();
          await pushAccountsToAllSessions({
            activeEmail,
            busy: false,
            error: String(switchErr?.message || '切换账号失败'),
          });
        } else {
          if (detachedToRestore.length > 0 || mainToRestore.length > 0 || focusTarget) {
            schedulePostRestartRestore({
              items: detachedToRestore,
              mainItems: mainToRestore,
              focusTarget,
              expectedMainCount,
              prevTargetIds,
            });
          }
          armPostSwitchAuthGuard({
            mode: 'manual',
            targetAccountId: switchedResult?.id || msg?.id,
            targetEmail: switchedResult?.email || '',
            prevLsAuthLines: switchedResult?.prevLsAuthLines || [],
          });
        }
      }
    } catch (err) {
      await pushAccountsToSession(session, {
        activeEmail,
        busy: switchInFlight,
        error: String(err?.message || '账号操作失败'),
      });
    }
  };

  const syncTurnsForSession = async (session, force = false, { skipCidProbe = false } = {}) => {
    if (!session.client.isOpen() || !session.hostConfirmed) return;
    if ((!session.activeCascadeId && !skipCidProbe) || force) {
      const res = await session.client.send('Runtime.evaluate', {
        expression: `window.__aqGetWatchedCascadeId ? window.__aqGetWatchedCascadeId() : (() => {
          const m = location.pathname.match(/\\/c\\/([0-9a-f-]{36})/i);
          return m ? m[1] : '';
        })()`,
        returnByValue: true,
      });
      const cid = String(res?.result?.result?.value || '').trim();
      if (UUID_RE.test(cid)) session.activeCascadeId = cid;
    }
    if (!session.activeCascadeId) return;

    const dbPath = resolveConversationDbPath(session.activeCascadeId, paths.conversationsDir);
    const sig = getDbSignature(dbPath);
    if (!sig) return;

    const rateSig = pricingManager.getRateSignature();
    const sessionKey = `${session.activeCascadeId}@${sig}@${rateSig}`;
    if (!force && sessionKey === session.lastPushedKey) return;

    let basePayload;
    const cached = turnsCache.get(dbPath);
    if (cached && cached.sig === sig) {
      basePayload = cached.payload;
    } else {
      basePayload = parseConversationTurns(dbPath, session.activeCascadeId, {
        prevPayload: cached?.payload || null,
      });
      if (basePayload.transientError) return;
      if (turnsCache.size > 24) {
        turnsCache.delete(turnsCache.keys().next().value);
      }
      turnsCache.set(dbPath, { sig, payload: basePayload });
      const activeEmail = resolveSessionEmail(session);
      if (activeEmail) {
        const cycleChanged = usageStatsManager.onConversationUpdated({
          email: activeEmail,
          dbPath,
        });
        if (cycleChanged) {
          void pushQuotaSummaryToAllSessions();
        }
      }
    }
    const payload = pricingManager.enrichConversationPayload(basePayload);
    const rawTurns = Array.isArray(basePayload.turns) ? basePayload.turns : [];

    let outPayload = payload;
    if (
      !force &&
      session.lastPushedCid === session.activeCascadeId &&
      session.lastPushedRateSig === rateSig &&
      Array.isArray(session.lastPushedRawTurns) &&
      session.lastPushedRawTurns.length > 0 &&
      rawTurns.length >= session.lastPushedRawTurns.length
    ) {
      let stablePrefix = 0;
      const limit = Math.min(session.lastPushedRawTurns.length - 1, rawTurns.length - 1);
      while (stablePrefix < limit && rawTurns[stablePrefix] === session.lastPushedRawTurns[stablePrefix]) {
        stablePrefix += 1;
      }
      if (stablePrefix > 0) {
        outPayload = {
          mode: 'tail',
          cascadeId: payload.cascadeId,
          hasData: payload.hasData,
          latestContext: payload.latestContext,
          tailStartIndex: stablePrefix,
          turns: payload.turns.slice(stablePrefix),
        };
      }
    }

    const evalRes = await ipc.push(session, 'turns', outPayload);
    if (!evalRes) return;
    session.lastPushedKey = sessionKey;
    session.lastPushedCid = session.activeCascadeId;
    session.lastPushedRateSig = rateSig;
    session.lastPushedRawTurns = rawTurns;
  };

  ipc.registerRpc('turns', (session, payload) => {
    const nextCid = String(typeof payload === 'string' ? payload : payload?.cascadeId || '').trim();
    if (UUID_RE.test(nextCid)) {
      session.activeCascadeId = nextCid;
      session.lastPushedKey = '';
      void syncTurnsForSession(session, true);
    }
  });
  ipc.registerRpc('accounts', handleAccountAction);
  ipc.registerRpc('update', handleUpdateAction);
  ipc.registerRpc('groups', handleGroupAction);
  ipc.registerRpc('keepAlive', handleKeepAliveAction);
  ipc.registerRpc('batchKeepAlive', handleBatchKeepAliveAction);
  ipc.registerRpc('uiPrefs', handleUiPrefsAction);
  ipc.registerRpc('thinking', handleThinkingAction);
  ipc.registerRpc('file', handleFileAction);
  ipc.registerRpc('window', handleWindowAction);
  ipc.registerRpc('usageStats', handleUsageStatsAction);

  const attachTarget = (target, { bypassBackoff = false } = {}) => {
    if (attached.has(target.id) || attachingIds.has(target.id) || !target.webSocketDebuggerUrl) {
      return Promise.resolve();
    }
    if (!bypassBackoff && targetAttachTracker.shouldSkip(target.id)) {
      return Promise.resolve();
    }
    attachingIds.add(target.id);
    const runAttach = (async () => {
      try {
        let client;
        try {
          client = await createCdpClient(target.webSocketDebuggerUrl);
        } catch {
          if (!bypassBackoff) {
            targetAttachTracker.markFailure(target.id);
          }
          return;
        }

        const session = {
          targetId: target.id,
          client,
          hostConfirmed: false,
          hydrated: false,
          activeCascadeId: '',
          lastPushedKey: '',
          lastPushedCid: '',
          lastPushedRateSig: '',
          lastPushedRawTurns: null,
          latestThinkingReqId: '',
          lastThinkingPushSig: '',
          lastOriginalPushSig: '',
          lastClientThinking: null,
          evalScriptId: null,
          pendingDetach: null,
          lastDetachedBounds: null,
          lastDetachedBoundsSig: '',
          lastKnownBounds: null,
          boundsRestoreUntil: 0,
        };
        attached.set(target.id, session);

        client.onClose(() => {
          if (attached.get(target.id) === session) {
            attached.delete(target.id);
          }
          detachedWindows.forgetTarget(target.id);
          windowManager.resetPendingLayoutSig();
          void pushDetachedWindowsToAllSessions();
        });

        const probeRes = await client.send('Runtime.evaluate', {
          expression: `({
            isHost: Boolean(window.__APP_CONFIG__?.productName === 'antigravity' || document.getElementById('antigravity.agentSidePanelInputBox')),
            readyState: typeof document !== 'undefined' ? document.readyState : '',
          })`,
          returnByValue: true,
        });
        const probeVal = probeRes?.result?.result?.value;
        if (probeVal?.isHost !== true) {
          attached.delete(target.id);
          if (!bypassBackoff) {
            targetAttachTracker.markFailure(target.id, {
              readyState: typeof probeVal?.readyState === 'string' ? probeVal.readyState : '',
            });
          }
          client.close();
          return;
        }
        targetAttachTracker.markSuccess(target.id);

        session.hostConfirmed = true;

        const claimedDetach = detachedWindows.consumeForNewTarget(target.id);
        let deferredBounds = null;
        if (claimedDetach) {
          session.pendingDetach = {
            cascadeId: claimedDetach.cascadeId,
            title: claimedDetach.title,
          };
          session.activeCascadeId = claimedDetach.cascadeId;
          // Kick off lightweight detached styling + native SPA navigation immediately
          // before transferring the full client bundle.
          await client.send('Runtime.evaluate', {
            expression: buildEarlyDetachedBootstrapExpression({
              cascadeId: claimedDetach.cascadeId,
              isMac: process.platform === 'darwin',
            }),
            returnByValue: false,
          });
          const sourceSession = claimedDetach.sourceTargetId ? attached.get(claimedDetach.sourceTargetId) : null;
          if (sourceSession) {
            void pushWindowActionStatus(sourceSession, {
              status: 'opened',
              requestId: claimedDetach.requestId,
              message: '已在独立聊天窗中打开',
            });
          }
          if (claimedDetach.bounds) {
            deferredBounds = {
              bounds: claimedDetach.bounds,
              applyPosition: claimedDetach.applyPosition !== false,
            };
          }
          void pushDetachedWindowsToAllSessions();
        }

        await ipc.attachSessionRpc(session);

        // Electron 44 下需先启用 Page 域，Page.addScriptToEvaluateOnNewDocument 才会在页面刷新时早于 main.js 执行，
        // 确保官方 enable-i18n WebSocket 拦截先于 GetMendelFlags 请求安装。
        if (client.isOpen()) {
          const pageEnableRes = await client.send('Page.enable');
          if (!pageEnableRes) {
            log(`[daemon] Page.enable timed out or failed for target ${target.id}`);
          }
          const docRes = await client.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
          session.evalScriptId = docRes?.result?.identifier || null;
          if (!session.evalScriptId) {
            log(`[daemon] Page.addScriptToEvaluateOnNewDocument failed for target ${target.id}`);
          } else {
            // 正式页面级 CDP 已接管预注入，释放 Browser-level 临时抢跑会话
            browserPreload.releaseTarget(target.id);
          }
        }

        // 极端竞态兜底：仅当页面刚冷启动（<60s）且确实错过了早期抢跑拦截仍停留在英文时，单次自动重载
        if (userCfg.zhUi !== false && session.evalScriptId && client.isOpen()) {
          const reloadProbe = await client.send('Runtime.evaluate', {
            expression: `(() => {
              if (window.__aqOfficialI18nPatched === true) return false;
              if (window.chrome?.i18n?.getUILanguage?.() !== 'en') return false;
              if (!(performance.now() < 60000)) return false;
              const pn = String(location.pathname || '');
              if (pn === '/onboarding' || pn.startsWith('/onboarding/')) return false;
              try {
                if (sessionStorage.getItem('__aq_i18n_boot_reloaded') === '1') return false;
                sessionStorage.setItem('__aq_i18n_boot_reloaded', '1');
              } catch {
                return false;
              }
              return true;
            })()`,
            returnByValue: true,
          });
          if (reloadProbe?.result?.result?.value === true) {
            if (deferredBounds) {
              session.boundsRestorePromise = applyDetachedWindowBounds(session, deferredBounds.bounds, {
                applyPosition: deferredBounds.applyPosition,
              }).finally(() => {
                session.boundsRestorePromise = null;
              });
            }
            log(`[daemon] cold-start target ${target.id} missed early i18n preload; reloading once`);
            await client.send('Page.reload', { ignoreCache: false });
            wakeDaemonLoop();
            return;
          }
        }

        await client.send('Runtime.evaluate', { expression: script, returnByValue: false });
        if (deferredBounds) {
          session.boundsRestorePromise = applyDetachedWindowBounds(session, deferredBounds.bounds, {
            applyPosition: deferredBounds.applyPosition,
          }).finally(() => {
            session.boundsRestorePromise = null;
          });
        }
        await hydrateSession(session);
      } finally {
        attachingIds.delete(target.id);
        if (attachingPromises.get(target.id) === runAttach) {
          attachingPromises.delete(target.id);
        }
      }
    })();
    attachingPromises.set(target.id, runAttach);
    return runAttach;
  };

  const hydrateSession = async (session) => {
    // 页面重载后在推送任何下行状态前先补齐上行 __aqRpc 绑定，保证 UI 渲染出来即可交互
    await ipc.bindSessionRpc(session);
    if (session.pendingDetach) {
      const pending = session.pendingDetach;
      session.pendingDetach = null;
      await pushDetachedWindowState(session, {
        enabled: true,
        cascadeId: pending.cascadeId,
        title: pending.title,
      });
    } else if (detachedWindows.isDetachedTarget(session.targetId)) {
      await pushDetachedWindowState(session, {
        enabled: true,
        cascadeId: '',
      });
    }
    await Promise.allSettled([
      pushUiPrefsToSession(session),
      syncTurnsForSession(session, true),
      pushAccountsToSession(session),
      pushGroupsToSession(session),
      pushKeepAliveToSession(session),
      pushBatchKeepAliveToSession(session),
      pushUpdateToSession(session),
      pushDetachedWindowsToSession(session),
      pushQuotaSummaryToSession(session),
      pushLiveQuotaToSession(session),
    ]);
    await session.client.send('Runtime.evaluate', {
      expression: 'window.__aqHydrated = true;',
      returnByValue: false,
    });
    session.hydrated = true;
  };

  let tickPromise = null;

  const runTick = async () => {
    if (stopping) return { liveCount: 0, attachedCount: attached.size };
    const port = readDebugPort(paths.portFile);
    if (!port) {
      targetAttachTracker.reset();
    }
    const [targets] = await Promise.all([
      port ? fetchCdpTargets(port) : Promise.resolve([]),
      browserPreload.sync(port, userCfg.zhUi !== false),
    ]);
    const liveIds = new Set();
    const targetUrlById = new Map();
    const attachCandidates = [];

    for (const t of targets) {
      if (t.type !== 'page' || !ALLOWED_ORIGIN_RE.test(String(t.url || ''))) continue;
      liveIds.add(t.id);
      targetUrlById.set(t.id, String(t.url || ''));
      if (!attached.has(t.id)) {
        attachCandidates.push(t);
      }
    }
    targetAttachTracker.prune(liveIds);
    if (attachCandidates.length > 0) {
      await Promise.allSettled(attachCandidates.map((t) => attachTarget(t)));
    }

    const sessionEntries = [...attached.entries()];
    let prunedAnySession = false;
    const tickLayoutEntries = [];
    const mainAuthSamples = [];
    const isWin32 = process.platform === 'win32';
    const uiAuthFrag =
      'const pn = String(location.pathname || ""); const wb = !d && Boolean(document.querySelector("[data-testid=\\"sidebar-split\\"], .bg-sidebar, [data-testid=\\"conversation-view\\"]")); const ob = !d && (pn === "/onboarding" || pn.startsWith("/onboarding/")); const ua = !d && Boolean(document.querySelector("[data-testid=\\"unauthenticated-standalone-overlay\\"]"));';
    const tickStateExpr = isWin32
      ? `(() => { const d = document.documentElement?.getAttribute?.("data-aq-detached-chat") === "1"; const t = String(document.title || "").trim(); const f = Boolean(document.hasFocus && document.hasFocus()); const fa = Number(window.__aqLastFocusAt || 0) || 0; const mx = window.outerWidth >= ((window.screen?.availWidth || 0) - 4) && window.outerHeight >= ((window.screen?.availHeight || 0) - 4); ${uiAuthFrag} return { v: window.__aq_version || "", h: Boolean(window.__aqHydrated), r: typeof window.__aqRpc === "function", d, wb, ob, ua, cid: window.__aqGetWatchedCascadeId ? window.__aqGetWatchedCascadeId() : "", t, f, fa, b: !document.hidden ? { x: Math.round(window.screenX), y: Math.round(window.screenY), width: Math.round(window.outerWidth), height: Math.round(window.outerHeight), maximized: mx } : null }; })()`
      : `(() => { const d = document.documentElement?.getAttribute?.("data-aq-detached-chat") === "1"; const t = String(document.title || "").trim(); const f = Boolean(document.hasFocus && document.hasFocus()); const fa = Number(window.__aqLastFocusAt || 0) || 0; ${uiAuthFrag} return { v: window.__aq_version || "", h: Boolean(window.__aqHydrated), r: typeof window.__aqRpc === "function", d, wb, ob, ua, cid: window.__aqGetWatchedCascadeId ? window.__aqGetWatchedCascadeId() : "", t, f, fa, b: !document.hidden ? { x: Math.round(window.screenX), y: Math.round(window.screenY), width: Math.round(window.outerWidth), height: Math.round(window.outerHeight), maximized: false } : null }; })()`;

    const tickResults = await Promise.allSettled(
      sessionEntries.map(async ([id, session]) => {
        if (!liveIds.has(id) || !session.client.isOpen()) {
          session.client.close();
          attached.delete(id);
          prunedAnySession = true;
          return;
        }
        const urlCid = targetUrlById.get(id)?.match(/\/c\/([0-9a-f-]{36})/i)?.[1] || '';
        const stateRes = await session.client.send('Runtime.evaluate', {
          expression: tickStateExpr,
          returnByValue: true,
        });
        if (!stateRes) {
          return;
        }
        const pageState = stateRes?.result?.result?.value;
        if (pageState?.d === true || (pageState?.d === false && Boolean(pageState?.v))) {
          detachedWindows.setDetachedTarget(id, pageState.d);
        }
        const watchedCid = UUID_RE.test(String(pageState?.cid || '')) ? String(pageState.cid) : '';
        const resolvedCid = watchedCid || (pageState?.v ? '' : urlCid);
        if (resolvedCid && resolvedCid !== session.activeCascadeId) {
          session.activeCascadeId = resolvedCid;
          session.lastPushedKey = '';
          session.latestThinkingReqId = '';
          session.lastThinkingPushSig = '';
          session.lastOriginalPushSig = '';
          session.lastClientThinking = null;
        }
        if (pageState?.b) {
          const cleanBounds = sanitizeWindowBounds(pageState.b);
          if (cleanBounds) {
            session.lastKnownBounds = cleanBounds;
          }
          if (pageState.d === true) {
            persistSessionDetachedBounds(session, pageState.b, session.activeCascadeId);
          }
        }
        if (!pageState || pageState.v !== version) {
          session.lastPushedRawTurns = null;
          session.lastThinkingPushSig = '';
          session.lastOriginalPushSig = '';
          await ipc.bindSessionRpc(session);
          await session.client.send('Runtime.evaluate', { expression: script, returnByValue: false });
          await hydrateSession(session);
        } else if (!pageState.h) {
          session.lastPushedRawTurns = null;
          session.lastThinkingPushSig = '';
          session.lastOriginalPushSig = '';
          await hydrateSession(session);
        } else {
          if (!pageState.r) {
            await ipc.bindSessionRpc(session);
          }
          if (session.hostConfirmed && session.hydrated) {
            const fullTitle = String(pageState.t || '').trim();
            tickLayoutEntries.push({
              session,
              detached: pageState.d === true,
              cid: String(watchedCid || session.pendingDetach?.cascadeId || session.activeCascadeId || '').trim(),
              fullTitle,
              title: fullTitle.replace(/\s*-\s*Antigravity(?:\s*-\s*Insiders)?$/i, '').trim(),
              hasFocus: pageState.f === true,
              lastFocusAt: Number(pageState.fa || 0) || 0,
              bounds:
                sanitizeWindowBounds(pageState.b) ||
                sanitizeWindowBounds(session.lastKnownBounds) ||
                sanitizeWindowBounds(session.lastDetachedBounds),
            });
            if (pageState.d !== true && !detachedWindows.isDetachedTarget(id)) {
              mainAuthSamples.push({
                session,
                wb: pageState.wb === true,
                ob: pageState.ob === true,
                ua: pageState.ua === true,
              });
            }
          }
          await syncTurnsForSession(session, false, { skipCidProbe: Boolean(pageState?.v) });
        }
      })
    );
    for (let i = 0; i < tickResults.length; i += 1) {
      if (tickResults[i].status === 'rejected') {
        const err = tickResults[i].reason;
        log(`[daemon] runTick session error: ${err?.stack || err?.message || err}`);
      }
    }
    if (liveIds.size > 0 || attached.size > 0) {
      hadLiveAntigravityTargets = true;
    } else {
      windowManager.resetPendingLayoutSig();
      if (
        hadLiveAntigravityTargets &&
        !switchInFlight &&
        !externalRestartInFlight &&
        !batchStore.getRaw().active &&
        !windowManager.hasPendingRestore()
      ) {
        const extraExeNames = userCfg.antigravityExe ? [path.win32.basename(userCfg.antigravityExe)] : [];
        if (!isAntigravityProcessRunning({ channel, extraExeNames })) {
          hadLiveAntigravityTargets = false;
          windowManager.markColdStartPending();
        }
      }
    }
    await pushDetachedWindowsToAllSessions();
    await checkBatchKeepAliveTimeouts();
    await evaluatePostSwitchAuthGuard(mainAuthSamples);
    armColdStartLayoutRestoreIfNeeded();
    maybeRunPendingDetachedRestore();
    let activeHostCount = 0;
    for (const s of attached.values()) {
      if (s?.client?.isOpen() && s.hostConfirmed) activeHostCount += 1;
    }
    observeSteadyWindowLayout(tickLayoutEntries, activeHostCount, prunedAnySession);
    return { liveCount: liveIds.size, attachedCount: attached.size };
  };

  const finishPostSwitchEmailMismatch = async (guard, reason) => {
    guard.handling = true;
    logAuthGuardDiagnostics(guard, reason);
    if (postSwitchAuthGuard === guard) {
      postSwitchAuthGuard = null;
    }
    // 邮箱不匹配时明确报错并停止，严禁触发自动重启循环
    if (guard.mode === 'batch-step' && batchStore.getRaw().active) {
      await failCurrentBatchStep(reason);
      return;
    }
    if (guard.fromBatchReturn && batchStore.getRaw().active) {
      await finishBatchReturnVerification({ failedReturnError: reason });
      return;
    }
    if (guard.originFailedEmail) {
      sendSystemNotification({
        title: 'Antigravity 账号切换未生效',
        message: reason,
      });
    }
    await pushAccountsToAllSessions({
      activeEmail: guard.lastObservedEmail,
      busy: false,
      error: reason,
    });
  };

  const evaluatePostSwitchAuthGuard = async (mainAuthSamples = []) => {
    const guard = postSwitchAuthGuard;
    if (!guard || guard.handling || stopping || switchInFlight || externalRestartInFlight || attachingPromises.size > 0) {
      return;
    }

    const now = Date.now();
    // 兜底总上限：若窗口长期既未进工作台也未进入登录页，释放守卫避免长期停留在 350ms 轮询
    if (now - guard.startedAt >= 35_000) {
      const mismatchReason =
        guard.targetEmail &&
        guard.lastObservedEmail &&
        guard.lastObservedEmail.toLowerCase() !== guard.targetEmail.toLowerCase()
          ? `切换账号未生效：目标为 ${guard.targetEmail}，当前实际登录为 ${guard.lastObservedEmail}`
          : '';
      if (mismatchReason) {
        await finishPostSwitchEmailMismatch(guard, mismatchReason);
        return;
      }
      if (postSwitchAuthGuard === guard) {
        postSwitchAuthGuard = null;
      }
      if (guard.fromBatchReturn && batchStore.getRaw().active) {
        await finishBatchReturnVerification({
          fallbackEmail: guard.originFailedEmail ? (guard.targetEmail || guard.targetAccountId) : '',
          originFailedReason: guard.originFailureReason,
        });
      }
      return;
    }

    const samples = Array.isArray(mainAuthSamples) ? mainAuthSamples : [];
    if (samples.length === 0) return;

    const wbSample = samples.find((p) => p.wb && !p.ob && !p.ua);
    if (wbSample) {
      if (guard.targetEmail) {
        // 通过 GetUserStatus 核验真实登录邮箱，防止切号未生效时仅凭进入工作台误判成功
        if (now - guard.lastUserProbeAt >= 1_200) {
          guard.lastUserProbeAt = now;
          const userProbeExpr = `(async () => {
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
            try {
              const csrf = String(window.__APP_CONFIG__?.csrfToken || localStorage.getItem('agy_session_csrf_token') || '').trim();
              const res = await fetch('/exa.language_server_pb.LanguageServerService/GetUserStatus', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
                },
                body: '{}',
                ...(ctrl ? { signal: ctrl.signal } : {}),
              });
              if (!res.ok) return { email: '' };
              const json = await res.json().catch(() => null);
              const us = json?.userStatus || json?.response?.userStatus || json;
              return { email: String(us?.email || '').trim() };
            } catch {
              return { email: '' };
            } finally {
              if (timer) clearTimeout(timer);
            }
          })()`;
          const userProbeRes = await wbSample.session.client
            .send('Runtime.evaluate', {
              expression: userProbeExpr,
              awaitPromise: true,
              returnByValue: true,
            })
            .catch(() => null);
          if (postSwitchAuthGuard !== guard || guard.handling || stopping || switchInFlight || externalRestartInFlight) {
            return;
          }
          const probedEmail = String(userProbeRes?.result?.result?.value?.email || '').trim();
          if (probedEmail) {
            guard.lastObservedEmail = probedEmail;
            wbSample.session.activeEmail = probedEmail;
          }
        }

        const emailCheck = evaluatePostSwitchEmailCheck({
          expectedEmail: guard.targetEmail,
          observedEmail: guard.lastObservedEmail,
          mismatchObservedAt: guard.mismatchObservedAt,
          now: Date.now(),
        });
        guard.mismatchObservedAt = emailCheck.mismatchObservedAt;
        if (emailCheck.status === 'pending' || emailCheck.status === 'mismatch_pending') {
          return;
        }
        if (emailCheck.status === 'mismatch') {
          await finishPostSwitchEmailMismatch(guard, emailCheck.reason);
          return;
        }
      }

      const targetIdOrEmail = guard.targetEmail || guard.targetAccountId;
      try {
        markAccountAuthStatus({
          accountsFile: paths.accountsFile,
          accountId: guard.targetAccountId || guard.targetEmail,
          ok: true,
        });
      } catch {}
      recordHealthyAccountEmail(targetIdOrEmail, {
        fromBatch: Boolean(batchStore.getRaw().active),
      });
      if (postSwitchAuthGuard === guard) {
        postSwitchAuthGuard = null;
      }
      if (guard.fromBatchReturn && batchStore.getRaw().active) {
        await finishBatchReturnVerification({
          fallbackEmail: guard.originFailedEmail ? targetIdOrEmail : '',
          originFailedReason: guard.originFailureReason,
        });
      } else if (guard.originFailedEmail) {
        const reasonSeg = guard.originFailureReason ? `（${guard.originFailureReason}）` : '';
        const okMsg = `账号 ${guard.originFailedEmail} 登录校验未通过${reasonSeg}，已自动切换至正常账号 ${targetIdOrEmail}`;
        sendSystemNotification({
          title: 'Antigravity 已自动切至正常账号',
          message: okMsg,
        });
        await pushAccountsToAllSessions({
          activeEmail: targetIdOrEmail,
          busy: false,
          status: okMsg,
        });
      }
      return;
    }

    const unauthSample = samples.find((p) => p.ob || p.ua);
    if (!unauthSample) return;

    // 手动点选切号停在登录页属于用户主动重登/验证，绝不自动切回其他账号打断登录
    if (guard.mode === 'manual') {
      log(
        `[auth-guard] target=${guard.targetEmail || guard.targetAccountId || 'unknown'} mode=manual landed on login screen; keeping page for manual sign-in`
      );
      if (postSwitchAuthGuard === guard) {
        postSwitchAuthGuard = null;
      }
      return;
    }

    if (!guard.unauthObservedAt) {
      guard.unauthObservedAt = now;
    }

    // 仅在首次/每隔 2.5s 对单个窗口查询一次 GetAuthStatus，避免 350ms 高频轮询刺激服务端风控
    if (now - guard.lastProbeAt >= 2_500) {
      guard.lastProbeAt = now;
      const probeExpr = `(async () => {
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
        try {
          const csrf = String(window.__APP_CONFIG__?.csrfToken || localStorage.getItem('agy_session_csrf_token') || '').trim();
          const res = await fetch('/exa.language_server_pb.LanguageServerService/GetAuthStatus', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
            },
            body: '{}',
            ...(ctrl ? { signal: ctrl.signal } : {}),
          });
          if (!res.ok) return { authValid: null, authReason: 'GetAuthStatus HTTP ' + res.status, failureKey: '' };
          const json = await res.json().catch(() => null);
          const ar = json?.authResult || json?.response?.authResult || null;
          if (!ar || typeof ar.hasValidAuth !== 'boolean') {
            return { authValid: null, authReason: '', failureKey: '' };
          }
          if (ar.hasValidAuth) {
            return { authValid: true, authReason: '', failureKey: '' };
          }
          const fd = ar.failureDetails || {};
          const failureKey =
            (fd.verificationRequired && 'verificationRequired') ||
            (fd.tosViolation && 'tosViolation') ||
            (fd.ineligible && 'ineligible') ||
            (fd.licenseRequired && 'licenseRequired') ||
            (fd.projectRequired && 'projectRequired') ||
            (fd.generalError && (fd.generalError.reason || 'generalError')) ||
            '';
          return {
            authValid: false,
            authReason: String(ar.uiMessage || failureKey || 'hasValidAuth=false').trim(),
            failureKey: String(failureKey || '').trim(),
          };
        } catch {
          return null;
        } finally {
          if (timer) clearTimeout(timer);
        }
      })()`;
      const probeRes = await unauthSample.session.client
        .send('Runtime.evaluate', {
          expression: probeExpr,
          awaitPromise: true,
          returnByValue: true,
        })
        .catch(() => null);
      if (postSwitchAuthGuard !== guard || guard.handling || stopping || switchInFlight || externalRestartInFlight) {
        return;
      }
      const val = probeRes?.result?.result?.value;
      if (val && typeof val === 'object') {
        guard.lastAuthValid = val.authValid;
        if (val.authReason) guard.lastAuthReason = val.authReason;
        if (val.failureKey) guard.lastFailureKey = val.failureKey;
      }
    }

    const unauthElapsed = Date.now() - guard.unauthObservedAt;
    const isDefinitiveFailure = /^(?:verificationRequired|tosViolation|ineligible|licenseRequired|projectRequired)$/.test(
      guard.lastFailureKey
    );
    const confirmedInvalid =
      guard.lastAuthValid === false && (isDefinitiveFailure ? unauthElapsed >= 1_500 : unauthElapsed >= 3_500);
    const timedOutUnauth = unauthElapsed >= 12_000;
    if (!confirmedInvalid && !timedOutUnauth) return;

    const reason =
      guard.lastAuthReason ||
      (guard.lastAuthValid === false ? '登录校验未通过' : '页面停留在登录页');
    guard.handling = true;
    try {
      markAccountAuthStatus({
        accountsFile: paths.accountsFile,
        accountId: guard.targetAccountId || guard.targetEmail,
        ok: false,
        reason,
      });
    } catch {}
    logAuthGuardDiagnostics(guard, reason);
    if (postSwitchAuthGuard === guard) {
      postSwitchAuthGuard = null;
    }

    if (guard.mode === 'batch-step' && batchStore.getRaw().active) {
      await failCurrentBatchStep(reason);
      return;
    }

    const frontBundle = process.platform === 'darwin' ? getMacFrontmostBundleId() : '';
    const runInBackground =
      guard.fromBatchReturn && Boolean(frontBundle && !isAntigravityBundleId(frontBundle));
    const recovery = await recoverToFallbackAccount({
      failedAccountId: guard.targetAccountId,
      failedEmail: guard.targetEmail,
      originFailedEmail: guard.originFailedEmail,
      originFailureReason: guard.originFailureReason,
      recoveryAttempts: guard.recoveryAttempts,
      excludedIds: guard.excludedIds,
      reason,
      background: runInBackground,
      fromBatchReturn: guard.fromBatchReturn,
    });
    if (!recovery?.recovered && guard.fromBatchReturn && batchStore.getRaw().active) {
      await finishBatchReturnVerification({
        failedReturnError: recovery?.error || reason,
      });
    }
  };

  const tick = () => {
    if (tickPromise) return tickPromise;
    tickPromise = runTick().finally(() => {
      tickPromise = null;
    });
    return tickPromise;
  };

  const cleanupState = () => {
    if (stopping) return;
    stopping = true;
    windowManager.resetPendingLayoutSig();
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (wakeLoop) {
      const fn = wakeLoop;
      wakeLoop = null;
      fn();
    }
    try {
      unsubscribeUpdate?.();
    } catch {}
    try {
      unsubscribePricing?.();
    } catch {}
    try {
      usageStatsManager.close();
    } catch {}
    browserPreload.close();
    for (const session of attached.values()) session.client.close();
    attached.clear();
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
  };

  onRegisterControls?.({
    stop: cleanupState,
    tickNow: () => tick(),
    scheduleColdStartLayoutRestore,
    setRestartInFlight: (flag) => {
      externalRestartInFlight = Boolean(flag);
      if (!externalRestartInFlight) {
        targetAttachTracker.reset();
      }
    },
  });

  const shouldStopFollowing = (tickRes) => {
    if (!followController) return false;
    const effectiveSwitchInFlight = switchInFlight || externalRestartInFlight;
    let isProcessAlive = false;
    if (tickRes.attachedCount === 0 && tickRes.liveCount === 0 && !effectiveSwitchInFlight) {
      const extraExeNames = userCfg.antigravityExe ? [path.win32.basename(userCfg.antigravityExe)] : [];
      isProcessAlive = isAntigravityProcessRunning({ channel, extraExeNames });
    }
    const decision = followController.update({
      hasAttachedTargets: tickRes.attachedCount > 0,
      hasLiveCdpTargets: tickRes.liveCount > 0,
      isProcessAlive,
      switchInFlight: effectiveSwitchInFlight,
    });
    if (decision.shouldExit) {
      log(`[antigravity-hub] exiting (${decision.reason})`);
      return true;
    }
    return false;
  };

  const firstTick = await tick();
  if (once) {
    cleanupState();
    return;
  }
  if (shouldStopFollowing(firstTick)) {
    cleanupState();
    return;
  }

  const handleExitSignal = (signal) => {
    log(`[antigravity-hub] exiting (${signal})`);
    cleanupState();
    process.exit(0);
  };
  const onSigInt = () => handleExitSignal('SIGINT');
  const onSigTerm = () => handleExitSignal('SIGTERM');
  // Ignore terminal/parent-session SIGHUP so closing a host terminal or restarting Antigravity
  // during an account switch never terminates the daemon mid-flight.
  const onSigHup = () => {
    log('[antigravity-hub] ignoring SIGHUP to stay alive across host restarts');
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('SIGHUP', onSigHup);

  // Periodic sync loop (stat-gated, minimal overhead when idle)
  try {
    while (!stopping) {
      await new Promise((r) => {
        const pollMs =
          switchInFlight || externalRestartInFlight || (userCfg.zhUi !== false && attached.size === 0)
            ? 150
            : detachedWindows.hasActivePending() || windowManager.hasPendingRestore() || Boolean(postSwitchAuthGuard)
              ? 350
              : 1500;
        wakeLoop = r;
        sleepTimer = setTimeout(() => {
          sleepTimer = null;
          wakeLoop = null;
          r();
        }, pollMs);
      });
      if (stopping) break;
      try {
        void pricingManager.refreshExchangeRate().catch(() => {});
        userCfg = readUserConfig(paths.stateDir);
        const next = buildClientScript(userCfg);
        if (next.version !== version) {
          version = next.version;
          script = next.script;
          for (const session of attached.values()) {
            if (session.evalScriptId) {
              await session.client.send('Page.removeScriptToEvaluateOnNewDocument', {
                identifier: session.evalScriptId,
              });
            }
            const docRes = await session.client.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
            session.evalScriptId = docRes?.result?.identifier || null;
          }
        }
        const tickRes = await tick();
        if (shouldStopFollowing(tickRes)) {
          cleanupState();
          break;
        }
      } catch (err) {
        log(`[daemon] poll loop error: ${err?.stack || err?.message || err}`);
      }
    }
  } finally {
    cleanupState();
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    process.off('SIGHUP', onSigHup);
  }
}
