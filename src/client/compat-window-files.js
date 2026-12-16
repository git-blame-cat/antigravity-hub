import {
  SVG_CLOSE,
  SVG_SIDEBAR_HIDE,
  SVG_SIDEBAR_SHOW,
} from './icons.js';
import {
  findComposerParts,
  hideAccountQuotaTooltip,
  maybeRunKeepAlives,
  refreshQuotaTooltipIfVisible,
  renderQuotaChipContent,
  scheduleKeepAliveDeadlineTimer,
  showQuotaTooltip,
} from './quota-keepalive.js';
import {
  INJECT_VERSION,
  INSTANCE_TOKEN,
  escapeHtml,
  isInstanceAlive,
  onDaemonTopic,
  state,
} from './runtime.js';
import {
  closeGroupCtxMenu,
  closeGroupMenu,
  closeNativeBaseUiMenu,
  findActiveNativeMenus,
  findNativeReduxStore,
  navigateToConversation,
} from './sidebar-data.js';
import {
  renderSidebarGroupsPanel,
} from './sidebar-groups-ui.js';
import {
  findSidebarRoot,
  isWorkbenchUiReady,
  sendFileAction,
  sendUiPrefsAction,
  sendWindowAction,
  showFileActionToast,
} from './ui-helpers.js';
import {
  renderUsageStatsModal,
} from './usage-stats.js';

const VALID_CLIENT_FILE_OPEN_MODES = new Set([
  'builtin',
  'idea-project',
  'idea-light',
  'vscode',
  'cursor',
  'notepad--',
  'notepad++',
  'sublime',
  'zed',
  'system-text',
]);

const VALID_CLIENT_HTML_OPEN_MODES = new Set([
  'chrome',
  'safari',
  'edge',
  'firefox',
  'arc',
  'brave',
  'dia',
  'vivaldi',
  'opera',
  'chromium',
  'system-open',
  ...VALID_CLIENT_FILE_OPEN_MODES,
]);

function sanitizeClientFileOpenDefault(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return VALID_CLIENT_FILE_OPEN_MODES.has(clean) ? clean : 'builtin';
}

function sanitizeClientHtmlOpenDefault(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return VALID_CLIENT_HTML_OPEN_MODES.has(clean) ? clean : 'chrome';
}

function getDetectedEditorOptions() {
  return Array.isArray(state.externalEditors?.options) ? state.externalEditors.options : [];
}

function getDetectedBrowserOptions() {
  return Array.isArray(state.externalEditors?.browserOptions) ? state.externalEditors.browserOptions : [];
}

function isExternalEditorModeAvailable(mode) {
  if (mode === 'builtin') return true;
  return getDetectedEditorOptions().some((opt) => opt?.id === mode);
}

function isExternalOpenModeAvailable(mode) {
  return (
    getDetectedBrowserOptions().some((opt) => opt?.id === mode) ||
    getDetectedEditorOptions().some((opt) => opt?.id === mode)
  );
}

export function getEffectiveFileOpenDefault() {
  const pref = sanitizeClientFileOpenDefault(state.fileOpenDefault);
  return isExternalEditorModeAvailable(pref) ? pref : 'builtin';
}

export function getEffectiveHtmlOpenDefault() {
  const pref = sanitizeClientHtmlOpenDefault(state.htmlOpenDefault);
  if (pref === 'builtin' || pref === 'system-open') return pref;
  return isExternalOpenModeAvailable(pref) ? pref : 'system-open';
}

function detectHostClientVersion() {
  try {
    const ua = String(navigator.userAgent || '');
    const m = ua.match(/\bAntigravity\/([0-9][0-9A-Za-z._-]*)/i);
    if (m?.[1]) return m[1];
  } catch {}
  return String(state.hostCompatBackend?.hostVersion || '').trim();
}

function evaluateHostCompatibilitySnapshot() {
  const hostVersion = detectHostClientVersion();
  const prevOkVersion = String(state.hostCompatBackend?.lastOkHostVersion || '').trim();
  const versionUpgraded = Boolean(hostVersion && prevOkVersion && hostVersion !== prevOkVersion);
  const pathname = String(window.location?.pathname || '');
  const isChatRoute = pathname === '/' || pathname.startsWith('/c/');
  const isAuthenticatedWorkbench = Boolean(
    isWorkbenchUiReady() &&
      (state.userProfile?.email || state.quotaData?.groups?.length || pathname.startsWith('/c/'))
  );

  const checks = [];
  if (!isAuthenticatedWorkbench) {
    return {
      ok: true,
      skipped: true,
      reason: 'unauthenticated-or-loading',
      hostVersion,
      prevOkHostVersion: prevOkVersion || null,
      versionUpgraded,
      injectorVersion: INJECT_VERSION,
      failed: [],
      checks: [],
    };
  }

  // 1. Quota & CSRF contract
  const csrf = getLsCsrfToken();
  if (!csrf) {
    checks.push({ id: 'quotaAuth', label: '认证令牌', ok: false, detail: '无法读取 agy_session_csrf_token / csrfToken' });
  } else if (state.quotaCompatBrokenReason) {
    checks.push({ id: 'quotaAuth', label: '配额接口', ok: false, detail: state.quotaCompatBrokenReason });
  } else {
    checks.push({ id: 'quotaAuth', label: '配额与认证接口', ok: true });
  }

  // 2. Composer & quota chip host
  if (isChatRoute) {
    const composerOk = Boolean(findComposerParts()?.rightGroup && document.getElementById('aq-quota-chip'));
    checks.push(
      composerOk
        ? { id: 'composerHost', label: '输入框胶囊宿主', ok: true }
        : { id: 'composerHost', label: '输入框胶囊宿主', ok: false, detail: '输入框底栏结构变更，无法挂载配额胶囊' }
    );
  } else {
    checks.push({ id: 'composerHost', label: '输入框胶囊宿主', ok: true, skipped: true });
  }

  // 3. Sidebar mount anchors (skip in detached chat window or when user collapsed left sidebar)
  const sbRoot = findSidebarRoot();
  const mainLeft =
    document.querySelector('[data-testid="conversation-view"], main')?.getBoundingClientRect?.().left || 0;
  const sidebarExpectedVisible = !state.detachedChatMode && (Boolean(sbRoot) || mainLeft >= 160);
  if (!sidebarExpectedVisible) {
    checks.push({ id: 'sidebarHost', label: '侧边栏挂载锚点', ok: true, skipped: true });
  } else {
    const hasConvList = Boolean(sbRoot?.querySelector?.('[data-testid="conversation-list-sidebar"]'));
    const hasGroupsPanel = Boolean(document.getElementById('aq-conv-groups'));
    checks.push(
      sbRoot && hasConvList && hasGroupsPanel
        ? { id: 'sidebarHost', label: '侧边栏挂载锚点', ok: true }
        : {
            id: 'sidebarHost',
            label: '侧边栏挂载锚点',
            ok: false,
            detail: !sbRoot
              ? '未找到 .bg-sidebar 容器'
              : !hasConvList
                ? '未找到 conversation-list-sidebar 节点'
                : '分组面板 #aq-conv-groups 未成功挂载',
          }
    );
  }

  // 4. Native Redux store (trajectorySummaries + sidebarProjects)
  const store = findNativeReduxStore();
  const st = store?.getState?.();
  const hasTrajSums = Boolean(st?.trajectorySummaries && typeof st.trajectorySummaries === 'object');
  const hasProjects = Boolean(st?.sidebarProjects && Array.isArray(st.sidebarProjects.projects));
  checks.push(
    store && hasTrajSums && hasProjects
      ? { id: 'reduxStore', label: 'Redux 会话数据源', ok: true }
      : {
          id: 'reduxStore',
          label: 'Redux 会话数据源',
          ok: false,
          detail: !store
            ? '无法从 React Fiber 获取 Redux store'
            : 'store 缺少 trajectorySummaries 或 sidebarProjects 结构',
        }
  );

  // 5. TanStack Router instance
  const hasRouter = Boolean(findNativeAppRouter());
  checks.push(
    hasRouter
      ? { id: 'appRouter', label: '前端路由实例', ok: true }
      : { id: 'appRouter', label: '前端路由实例', ok: false, detail: '无法获取 TanStack Router（影响独立窗口无刷切会话）' }
  );

  // 6. Local SQLite conversation DB schema (from daemon)
  const dbCheck = state.hostCompatBackend?.dbSchema;
  if (!dbCheck || dbCheck.ok !== false) {
    checks.push({ id: 'sqliteSchema', label: '本地会话库结构', ok: true, skipped: Boolean(dbCheck?.skipped) });
  } else {
    checks.push({
      id: 'sqliteSchema',
      label: '本地会话库结构',
      ok: false,
      detail: String(dbCheck.reason || '本地会话库 steps 表结构变更'),
    });
  }

  const failed = checks.filter((c) => c.ok === false);
  const sig = failed.length > 0 ? `${hostVersion || 'unknown'}:${failed.map((f) => f.id).sort().join(',')}` : '';
  return {
    ok: failed.length === 0,
    skipped: false,
    hostVersion: hostVersion || null,
    prevOkHostVersion: prevOkVersion || null,
    versionUpgraded,
    injectorVersion: INJECT_VERSION,
    signature: sig,
    failed,
    checks,
  };
}

export function getActiveCompatAlert() {
  const rep = state.compatReport;
  if (!rep || rep.ok || !Array.isArray(rep.failed) || rep.failed.length === 0) return null;
  const dismissedSig = String(state.hostCompatBackend?.dismissedSig || '').trim();
  const dismissed = Boolean(rep.signature && dismissedSig && rep.signature === dismissedSig);
  const verLabel = rep.hostVersion ? `Antigravity ${rep.hostVersion}` : '当前客户端';
  const headerTitle =
    rep.versionUpgraded && rep.prevOkHostVersion
      ? `检测到客户端更新 (${rep.prevOkHostVersion} → ${rep.hostVersion}) · 需适配`
      : `${verLabel} 兼容性提醒（${rep.failed.length} 项需适配）`;
  const summaryTitle = `${headerTitle}：${rep.failed.map((f) => f.label).join('、')}`;
  return {
    ...rep,
    dismissed,
    headerTitle,
    summaryTitle,
  };
}

function formatCompatDiagnosticText(rep = state.compatReport) {
  if (!rep) return '';
  const verPart =
    rep.versionUpgraded && rep.prevOkHostVersion
      ? `${rep.prevOkHostVersion} -> ${rep.hostVersion}`
      : rep.hostVersion || 'unknown';
  const lines = [
    `[Antigravity Quota 兼容性自检] 插件=${rep.injectorVersion} 客户端=${verPart}`,
    ...rep.failed.map((f) => `- ${f.label}: ${f.detail || '结构变更'}`),
  ];
  return lines.join('\n');
}

export function copyCompatReportToClipboard() {
  const text = formatCompatDiagnosticText();
  if (!text) return;
  try {
    void navigator.clipboard?.writeText?.(text);
  } catch {}
  state.compatCopiedUntil = Date.now() + 1800;
  if (state.compatCopyTimer) clearTimeout(state.compatCopyTimer);
  state.compatCopyTimer = setTimeout(() => {
    state.compatCopyTimer = null;
    const tt = document.getElementById('aq-quota-tooltip');
    if (tt) tt.__aqLastHtml = '';
    refreshQuotaTooltipIfVisible();
    syncCompatFallbackPill();
  }, 1850);
  const tt = document.getElementById('aq-quota-tooltip');
  if (tt) tt.__aqLastHtml = '';
  refreshQuotaTooltipIfVisible();
  syncCompatFallbackPill();
}

export function dismissCurrentCompatAlert() {
  const sig = String(state.compatReport?.signature || '').trim();
  if (!sig) return;
  state.hostCompatBackend.dismissedSig = sig;
  sendUiPrefsAction({ type: 'set-compat-state', dismissedSig: sig });
  renderQuotaChipContent();
  const tt = document.getElementById('aq-quota-tooltip');
  if (tt) tt.__aqLastHtml = '';
  refreshQuotaTooltipIfVisible();
  syncCompatFallbackPill();
}

export function renderCompatBannerHtml() {
  const alert = getActiveCompatAlert();
  if (!alert || alert.dismissed) return '';
  const copied = Date.now() < state.compatCopiedUntil;
  const itemsHtml = alert.failed
    .map((f) => `<li><strong>${escapeHtml(f.label)}</strong>：${escapeHtml(f.detail || '需适配')}</li>`)
    .join('');
  return `
    <div class="aq-compat-banner" role="status">
      <div class="aq-compat-hdr">
        <span>${escapeHtml(alert.headerTitle)}</span>
        <span class="aq-compat-actions">
          <button type="button" class="aq-compat-btn" data-aq-compat-copy="1">${copied ? '已复制' : '复制诊断'}</button>
          <button type="button" class="aq-compat-btn" data-aq-compat-dismiss="1" title="在当前版本忽略此提醒">已知晓</button>
        </span>
      </div>
      <ul class="aq-compat-list">${itemsHtml}</ul>
    </div>
  `;
}

export function syncCompatFallbackPill() {
  if (typeof document === 'undefined' || !document.body) return;
  const alert = getActiveCompatAlert();
  const hasChip = Boolean(document.getElementById('aq-quota-chip'));
  if (!alert || alert.dismissed || hasChip) {
    document.getElementById('aq-compat-fallback-pill')?.remove();
    return;
  }
  let pill = document.getElementById('aq-compat-fallback-pill');
  if (!pill) {
    pill = document.createElement('div');
    pill.id = 'aq-compat-fallback-pill';
    document.body.appendChild(pill);
  }
  const copied = Date.now() < state.compatCopiedUntil;
  const label = copied
    ? '✓ 已复制兼容性诊断信息'
    : `⚠ ${alert.headerTitle}（点击复制诊断）`;
  pill.innerHTML = '';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'aq-compat-fb-copy';
  copyBtn.title = formatCompatDiagnosticText(alert);
  copyBtn.textContent = label;
  copyBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    copyCompatReportToClipboard();
  });
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'aq-compat-fb-close';
  closeBtn.title = '已知晓并收起';
  closeBtn.setAttribute('aria-label', '已知晓并收起');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    dismissCurrentCompatAlert();
  });
  pill.appendChild(copyBtn);
  pill.appendChild(closeBtn);
}

function runHostCompatibilityCheck({ isConfirmPass = false } = {}) {
  if (!isInstanceAlive()) return;
  if (document.hidden) {
    scheduleHostCompatibilityCheck(isConfirmPass ? 4000 : 3000);
    return;
  }
  const snap = evaluateHostCompatibilitySnapshot();
  if (snap.skipped) {
    scheduleHostCompatibilityCheck(4500);
    return;
  }
  if (snap.ok) {
    if (state.compatConfirmTimer) {
      clearTimeout(state.compatConfirmTimer);
      state.compatConfirmTimer = null;
    }
    const wasFailed = Boolean(state.compatReport && !state.compatReport.ok);
    state.compatReport = snap;
    const curHostVer = String(snap.hostVersion || '').trim();
    if (curHostVer && curHostVer !== state.hostCompatBackend.lastOkHostVersion) {
      state.hostCompatBackend.lastOkHostVersion = curHostVer;
      sendUiPrefsAction({ type: 'set-compat-state', lastOkHostVersion: curHostVer });
    }
    renderQuotaChipContent();
    if (wasFailed) {
      const tt = document.getElementById('aq-quota-tooltip');
      if (tt) tt.__aqLastHtml = '';
      refreshQuotaTooltipIfVisible();
    }
    syncCompatFallbackPill();
    return;
  }

  // Require a second pass 2.5s later before surfacing an alert to avoid transient startup false alarms
  if (!isConfirmPass) {
    if (state.compatConfirmTimer) clearTimeout(state.compatConfirmTimer);
    state.compatConfirmTimer = setTimeout(() => {
      state.compatConfirmTimer = null;
      runHostCompatibilityCheck({ isConfirmPass: true });
    }, 2500);
    return;
  }

  state.compatReport = snap;
  renderQuotaChipContent();
  const tt = document.getElementById('aq-quota-tooltip');
  if (tt) tt.__aqLastHtml = '';
  refreshQuotaTooltipIfVisible();
  syncCompatFallbackPill();

  // Keep low-frequency recovery checks while unhealthy so slow startup/restore auto-clears once mounted.
  const alertNow = getActiveCompatAlert();
  if (alertNow && !alertNow.dismissed) {
    scheduleHostCompatibilityCheck(15_000);
  }
}

export function scheduleHostCompatibilityCheck(delayMs = 5500) {
  if (state.compatCheckTimer) {
    clearTimeout(state.compatCheckTimer);
  }
  state.compatCheckTimer = setTimeout(() => {
    state.compatCheckTimer = null;
    runHostCompatibilityCheck({ isConfirmPass: false });
  }, Math.max(300, delayMs));
}

export function getLsCsrfToken() {
  try {
    const fromCfg = String(window.__APP_CONFIG__?.csrfToken || '').trim();
    if (fromCfg) return fromCfg;
  } catch {}
  try {
    const fromLs = String(window.localStorage?.getItem('agy_session_csrf_token') || '').trim();
    if (fromLs) return fromLs;
  } catch {}
  return '';
}

function isMacPlatform() {
  try {
    const p = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '');
    return /mac/i.test(p);
  } catch {
    return false;
  }
}

export function clearWindowActionToast({ cancelPending = false } = {}) {
  if (state.windowToastTimer) {
    clearTimeout(state.windowToastTimer);
    state.windowToastTimer = null;
  }
  const reqId = state.windowToastRequestId;
  state.windowToastRequestId = '';
  document.getElementById('aq-window-toast')?.remove();
  if (cancelPending && reqId) {
    sendWindowAction({ type: 'cancel-detach', requestId: reqId });
  }
}

function showWindowActionToast(payload) {
  if (typeof document === 'undefined' || !document.body) return;
  const status = String(payload?.status || '');
  const message = String(payload?.message || '').trim();
  if (!message) {
    clearWindowActionToast();
    return;
  }
  if (state.windowToastTimer) {
    clearTimeout(state.windowToastTimer);
    state.windowToastTimer = null;
  }
  const reqId = String(payload?.requestId || '').trim();
  state.windowToastRequestId = status === 'awaiting-shortcut' ? reqId : '';
  let toast = document.getElementById('aq-window-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'aq-window-toast';
    document.body.appendChild(toast);
  }
  toast.classList.toggle('is-hint', status === 'awaiting-shortcut');
  toast.classList.toggle('is-error', status === 'error');
  toast.innerHTML = '';
  const textEl = document.createElement('span');
  textEl.textContent = message;
  toast.appendChild(textEl);

  if (status === 'awaiting-shortcut') {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'aq-wt-close';
    closeBtn.title = '取消等待';
    closeBtn.setAttribute('aria-label', '取消等待');
    closeBtn.innerHTML = SVG_CLOSE;
    closeBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      clearWindowActionToast({ cancelPending: true });
    });
    toast.appendChild(closeBtn);
  }

  let durationMs = 2200;
  if (status === 'opening') {
    durationMs = 3000;
  } else if (status === 'error') {
    durationMs = 3600;
  } else if (status === 'awaiting-shortcut') {
    const expiresAt = Number(payload?.expiresAt || 0);
    durationMs = expiresAt > Date.now() ? Math.min(25000, Math.max(4000, expiresAt - Date.now())) : 20000;
  }
  state.windowToastTimer = setTimeout(() => {
    state.windowToastTimer = null;
    state.windowToastRequestId = '';
    document.getElementById('aq-window-toast')?.remove();
  }, durationMs);
}

function syncDetachedTitlebarInsets() {
  if (typeof document === 'undefined') return;
  const titlebars = document.querySelectorAll('[class*="@container/titlebar"]');
  const wantMacInset = Boolean(state.detachedChatMode && isMacPlatform());
  for (let i = 0; i < titlebars.length; i += 1) {
    const tb = titlebars[i];
    if (!wantMacInset || titlebars.length <= 1) {
      if (tb.hasAttribute('data-aq-mac-no-inset')) {
        tb.removeAttribute('data-aq-mac-no-inset');
      }
      continue;
    }
    const left = tb.getBoundingClientRect?.().left ?? 0;
    const skipInset = left >= 40;
    if (tb.hasAttribute('data-aq-mac-no-inset') !== skipInset) {
      tb.toggleAttribute('data-aq-mac-no-inset', skipInset);
    }
  }
}

export function applyDetachedChatMode(enabled, { persist = true, notifyDaemon = false } = {}) {
  const on = Boolean(enabled);
  state.detachedChatMode = on;
  try {
    const root = document.documentElement;
    if (root) {
      if (on) {
        root.setAttribute('data-aq-detached-chat', '1');
        if (isMacPlatform()) {
          root.setAttribute('data-aq-platform', 'mac');
        } else {
          root.removeAttribute('data-aq-platform');
        }
      } else {
        root.removeAttribute('data-aq-detached-chat');
        root.removeAttribute('data-aq-platform');
      }
    }
  } catch {}
  if (persist) {
    try {
      if (on) {
        sessionStorage.setItem('aq_detached_chat_v1', '1');
      } else {
        sessionStorage.removeItem('aq_detached_chat_v1');
      }
    } catch {}
  }
  if (notifyDaemon) {
    sendWindowAction({ type: 'set-detached-mode', enabled: on });
  }
  syncDetachedTitlebarInsets();
  syncTitlebarDetachButton();
}

export function clearDetachedNavTimers() {
  if (state.detachedNavEarlyTimer) {
    clearTimeout(state.detachedNavEarlyTimer);
    state.detachedNavEarlyTimer = null;
  }
  if (state.detachedNavTimer) {
    clearTimeout(state.detachedNavTimer);
    state.detachedNavTimer = null;
  }
}

function findNativeAppRouter() {
  if (state.nativeRouter && typeof state.nativeRouter.navigate === 'function') {
    return state.nativeRouter;
  }
  try {
    const rootEl = document.getElementById('root') || document.body?.firstElementChild;
    if (!rootEl) return null;
    const fiberKey = Object.keys(rootEl).find(
      (k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber')
    );
    if (!fiberKey) return null;
    const start = rootEl[fiberKey];
    const stack = [{ node: start, depth: 0 }];
    let visited = 0;
    while (stack.length > 0 && visited < 80) {
      const { node, depth } = stack.pop();
      if (!node) continue;
      visited += 1;
      const mp = node.memoizedProps;
      if (mp && typeof mp === 'object') {
        const cand = mp.router || mp.value;
        if (
          cand &&
          typeof cand === 'object' &&
          typeof cand.navigate === 'function' &&
          cand.history &&
          cand.routeTree
        ) {
          state.nativeRouter = cand;
          return cand;
        }
      }
      if (node.sibling) stack.push({ node: node.sibling, depth });
      if (node.child && depth < 24) stack.push({ node: node.child, depth: depth + 1 });
    }
  } catch {}
  return null;
}

export function tryNativeSpaNavigateToConversation(cid) {
  const router = findNativeAppRouter();
  if (router) {
    try {
      void router.navigate({ to: '/c/$cascadeId', params: { cascadeId: cid } });
      return true;
    } catch {}
  }
  const cidLower = cid.toLowerCase();
  const rows = document.querySelectorAll('.bg-sidebar [data-testid="conversation-row-sidebar"][data-cascade-id]');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.closest('[aria-hidden="true"]')) continue;
    if (String(row.getAttribute('data-cascade-id') || '').trim().toLowerCase() !== cidLower) continue;
    const anchor = row.querySelector('a[href]');
    if (anchor && typeof anchor.click === 'function') {
      anchor.click();
      return true;
    }
  }
  return false;
}

function hasLoadedConversationView(cidLower) {
  const view = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
  const viewCid = String(view?.getAttribute('data-cascade-id') || '').trim().toLowerCase();
  return Boolean(viewCid && viewCid === cidLower);
}

function isAtConversationPathname(cidLower) {
  const curPath = String(window.location?.pathname || '').trim().toLowerCase();
  return Boolean(cidLower && (curPath === `/c/${cidLower}` || curPath.startsWith(`/c/${cidLower}/`)));
}

function forceLocationToConversation(cid) {
  const suffix = `${window.location?.search || ''}${window.location?.hash || ''}`;
  const targetUrl = `/c/${encodeURIComponent(cid)}${suffix}`;
  try {
    window.location.replace(targetUrl);
  } catch {
    window.location.pathname = `/c/${encodeURIComponent(cid)}`;
  }
}

function navigateToDetachedConversation(cascadeId) {
  const cid = String(cascadeId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(cid)) return;
  const cidLower = cid.toLowerCase();
  clearDetachedNavTimers();
  if (hasLoadedConversationView(cidLower) || isAtConversationPathname(cidLower)) return;

  let attempts = 0;
  const trySpaJump = () => {
    state.detachedNavEarlyTimer = null;
    if (!isInstanceAlive() || hasLoadedConversationView(cidLower) || isAtConversationPathname(cidLower)) {
      return;
    }
    if (tryNativeSpaNavigateToConversation(cid)) {
      return;
    }
    attempts += 1;
    if (attempts < 20) {
      state.detachedNavEarlyTimer = setTimeout(trySpaJump, 60);
    }
  };
  trySpaJump();

  // Last-resort fallback ONLY if SPA router never even updated location.pathname to /c/<cid>.
  // Never hard-reload when pathname is already /c/<cid> (cold .db trajectories may still be loading in LS).
  state.detachedNavTimer = setTimeout(() => {
    state.detachedNavTimer = null;
    if (!isInstanceAlive()) return;
    if (!hasLoadedConversationView(cidLower) && !isAtConversationPathname(cidLower)) {
      clearDetachedNavTimers();
      forceLocationToConversation(cid);
    }
  }, 2200);
}

export function requestDetachConversation(cascadeId, title = '') {
  const cid = String(cascadeId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(cid)) {
    showWindowActionToast({ status: 'error', message: '请先打开具体会话再拆出独立聊天窗' });
    return false;
  }
  const resolvedTitle =
    String(title || '').trim() ||
    state.trajMetaById[cid.toLowerCase()]?.title ||
    '';
  const sent = sendWindowAction({
    type: 'detach-conversation',
    cascadeId: cid,
    title: resolvedTitle,
  });
  if (!sent) {
    showWindowActionToast({ status: 'error', message: '独立聊天窗桥接尚未就绪，请稍后重试' });
    return false;
  }
  return true;
}

function hideTitlebarTooltip() {
  const tip = document.getElementById('aq-titlebar-tooltip');
  if (tip) {
    tip.classList.remove('is-visible');
  }
}

function showTitlebarTooltip(btn) {
  if (!btn || !btn.isConnected || !document.body) return;
  const text = String(btn.getAttribute('data-aq-tip') || '').trim();
  if (!text) return;
  let tip = document.getElementById('aq-titlebar-tooltip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'aq-titlebar-tooltip';
    document.body.appendChild(tip);
  }
  tip.textContent = text;
  const rect = btn.getBoundingClientRect();
  tip.style.top = `${Math.round(rect.bottom + 6)}px`;
  tip.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
  tip.style.left = 'auto';
  tip.classList.add('is-visible');
}

export function syncTitlebarDetachButton() {
  if (!isInstanceAlive()) return;
  syncDetachedTitlebarInsets();
  const isDetached = Boolean(state.detachedChatMode);
  const modeKey = isDetached ? 'restore' : 'compact';
  const sig = `1|${modeKey}`;

  if (
    state.titlebarDetachBtnEl?.isConnected &&
    state.titlebarDetachBtnEl.dataset.aqOwner === INSTANCE_TOKEN &&
    state.titlebarDetachSig === sig
  ) {
    return;
  }

  const moreBtn = document.querySelector('[data-testid="titlebar-more-actions"]');
  const host = moreBtn?.parentElement;
  if (!host) return;

  let btn = host.querySelector('[data-aq-titlebar-detach-btn="1"]');
  if (btn && btn.dataset.aqOwner !== INSTANCE_TOKEN) {
    btn.remove();
    btn = null;
  }
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'aq-titlebar-detach-btn';
    btn.dataset.aqOwner = INSTANCE_TOKEN;
    btn.setAttribute('data-aq-titlebar-detach-btn', '1');
    btn.addEventListener('pointerenter', () => showTitlebarTooltip(btn));
    btn.addEventListener('pointerleave', hideTitlebarTooltip);
    btn.addEventListener('focus', () => showTitlebarTooltip(btn));
    btn.addEventListener('blur', hideTitlebarTooltip);
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      hideTitlebarTooltip();
      applyDetachedChatMode(!state.detachedChatMode, { persist: true, notifyDaemon: true });
    });
    host.insertBefore(btn, moreBtn);
  }

  if (btn.dataset.aqMode !== modeKey) {
    btn.dataset.aqMode = modeKey;
    const tipText = isDetached
      ? '显示左侧边栏（恢复完整界面）'
      : '隐藏左侧边栏（切换简洁模式）';
    btn.innerHTML = isDetached ? SVG_SIDEBAR_SHOW : SVG_SIDEBAR_HIDE;
    btn.removeAttribute('title');
    btn.setAttribute('data-aq-tip', tipText);
    btn.setAttribute('aria-label', tipText);
  }
  state.titlebarDetachBtnEl = btn;
  state.titlebarDetachSig = sig;
}

export function renderFileOpenSelectOptionsHtml() {
  const cur = getEffectiveFileOpenDefault();
  const list = [{ id: 'builtin', label: '内置预览' }, ...getDetectedEditorOptions()];
  return list
    .map((opt) => {
      const id = String(opt?.id || '');
      const label = String(opt?.label || id);
      if (!id) return '';
      return `<option value="${escapeHtml(id)}"${id === cur ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    })
    .join('');
}

export function syncFileOpenDefaultControlsInPlace() {
  const cur = getEffectiveFileOpenDefault();
  const optionsHtml = renderFileOpenSelectOptionsHtml();
  const selects = document.querySelectorAll('select[data-aq-file-open-select]');
  for (let i = 0; i < selects.length; i++) {
    const sel = selects[i];
    if (sel.dataset.aqOptSig !== optionsHtml) {
      sel.innerHTML = optionsHtml;
      sel.dataset.aqOptSig = optionsHtml;
    }
    if (sel.value !== cur) {
      sel.value = cur;
    }
  }
}

export function setFileOpenDefaultPref(nextMode, { notifyDaemon = true } = {}) {
  const cleanMode = sanitizeClientFileOpenDefault(nextMode);
  state.fileOpenDefault = cleanMode;
  try {
    localStorage.setItem('aq_file_open_default_v1', cleanMode);
  } catch {}
  syncFileOpenDefaultControlsInPlace();
  if (notifyDaemon) {
    sendUiPrefsAction({ type: 'set-file-open-default', target: cleanMode });
  }
}

export function renderHtmlOpenSelectOptionsHtml() {
  const cur = getEffectiveHtmlOpenDefault();
  const renderOpt = (id, label) =>
    `<option value="${escapeHtml(id)}"${id === cur ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  const browsers = getDetectedBrowserOptions();
  const editors = getDetectedEditorOptions();
  const previewOpts = [
    ...browsers.map((o) => renderOpt(String(o.id || ''), String(o.label || o.id || ''))),
    renderOpt('system-open', '系统默认程序'),
    renderOpt('builtin', '内置面板（源码）'),
  ].join('');
  if (editors.length === 0) {
    return previewOpts;
  }
  const editorOpts = editors
    .map((o) => renderOpt(String(o.id || ''), String(o.label || o.id || '')))
    .join('');
  return `<optgroup label="浏览器与预览">${previewOpts}</optgroup><optgroup label="代码与文本编辑器">${editorOpts}</optgroup>`;
}

export function syncHtmlOpenDefaultControlsInPlace() {
  const cur = getEffectiveHtmlOpenDefault();
  const optionsHtml = renderHtmlOpenSelectOptionsHtml();
  const selects = document.querySelectorAll('select[data-aq-html-open-select]');
  for (let i = 0; i < selects.length; i++) {
    const sel = selects[i];
    if (sel.dataset.aqOptSig !== optionsHtml) {
      sel.innerHTML = optionsHtml;
      sel.dataset.aqOptSig = optionsHtml;
    }
    if (sel.value !== cur) {
      sel.value = cur;
    }
  }
}

export function setHtmlOpenDefaultPref(nextMode, { notifyDaemon = true } = {}) {
  const cleanMode = sanitizeClientHtmlOpenDefault(nextMode);
  state.htmlOpenDefault = cleanMode;
  try {
    localStorage.setItem('aq_html_open_default_v1', cleanMode);
  } catch {}
  syncHtmlOpenDefaultControlsInPlace();
  if (notifyDaemon) {
    sendUiPrefsAction({ type: 'set-html-open-default', target: cleanMode });
  }
}

export const QUOTA_COLOR_THEMES = [
  { id: 'native', label: '原生暖金' },
  { id: 'native-soft', label: '柔墨浅金' },
  { id: 'native-champagne', label: '暖炭香槟' },
  { id: 'native-smoke', label: '烟灰淡金' },
  { id: 'macos', label: '经典三色' },
];

export function sanitizeClientQuotaColorTheme(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return QUOTA_COLOR_THEMES.some((t) => t.id === clean) ? clean : 'native';
}

export function applyQuotaColorThemeAttr(themeId = state.quotaColorTheme) {
  const clean = sanitizeClientQuotaColorTheme(themeId);
  try {
    document.documentElement?.setAttribute?.('data-aq-quota-theme', clean);
  } catch {}
}

export function renderQuotaColorThemeOptionsHtml() {
  const cur = sanitizeClientQuotaColorTheme(state.quotaColorTheme);
  const dotsHtml =
    '<span class="aq-qt-dot is-ok"></span><span class="aq-qt-dot is-warn"></span><span class="aq-qt-dot is-crit"></span>';
  return QUOTA_COLOR_THEMES.map((t) => {
    const active = t.id === cur;
    return `<button type="button" class="aq-qt-opt${active ? ' is-active' : ''}" data-aq-quota-theme-opt="${escapeHtml(t.id)}" aria-pressed="${active ? 'true' : 'false'}"><span class="aq-qt-dots">${dotsHtml}</span><span>${escapeHtml(t.label)}</span></button>`;
  }).join('');
}

export function syncQuotaColorThemeControlsInPlace() {
  const cur = sanitizeClientQuotaColorTheme(state.quotaColorTheme);
  const curObj = QUOTA_COLOR_THEMES.find((t) => t.id === cur) || QUOTA_COLOR_THEMES[0];
  const btns = document.querySelectorAll('[data-aq-quota-theme-opt]');
  for (let i = 0; i < btns.length; i += 1) {
    const b = btns[i];
    const active = b.getAttribute('data-aq-quota-theme-opt') === cur;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  const cycleBtns = document.querySelectorAll('[data-aq-quota-theme-cycle]');
  for (let i = 0; i < cycleBtns.length; i += 1) {
    cycleBtns[i].setAttribute('title', `一键切换配色（当前：${curObj.label}）`);
  }
}

export function cycleQuotaColorThemePref() {
  const cur = sanitizeClientQuotaColorTheme(state.quotaColorTheme);
  const idx = QUOTA_COLOR_THEMES.findIndex((t) => t.id === cur);
  const next = QUOTA_COLOR_THEMES[(idx + 1) % QUOTA_COLOR_THEMES.length] || QUOTA_COLOR_THEMES[0];
  setQuotaColorThemePref(next.id, { notifyDaemon: true });
}

export function setQuotaColorThemePref(nextTheme, { notifyDaemon = true } = {}) {
  const clean = sanitizeClientQuotaColorTheme(nextTheme);
  state.quotaColorTheme = clean;
  applyQuotaColorThemeAttr(clean);
  try {
    localStorage.setItem('aq_quota_color_theme_v1', clean);
  } catch {}
  syncQuotaColorThemeControlsInPlace();
  if (notifyDaemon) {
    sendUiPrefsAction({ type: 'set-quota-color-theme', theme: clean });
  }
}

function parseFileUriForClient(rawUri) {
  const raw = String(rawUri || '').trim();
  if (!/^file:\/\//i.test(raw)) return null;
  let cleanUri = raw;
  let fragment = '';
  const hashIdx = raw.indexOf('#');
  if (hashIdx >= 0) {
    cleanUri = raw.slice(0, hashIdx);
    fragment = raw.slice(hashIdx + 1);
  }
  let line = null;
  let column = null;
  if (fragment) {
    const m = /^L?(\d+)(?:(?:-L?\d+)|(?::(\d+))|(?:C(\d+)))?/i.exec(fragment.trim());
    if (m) {
      const ln = Number.parseInt(m[1], 10);
      const col = m[2] || m[3] ? Number.parseInt(m[2] || m[3], 10) : null;
      if (Number.isInteger(ln) && ln > 0) line = ln;
      if (Number.isInteger(col) && col > 0) column = col;
    }
  }
  let localPath = cleanUri;
  try {
    const u = new URL(cleanUri);
    let decoded = decodeURIComponent(u.pathname || '');
    if (state.externalEditors?.platform === 'win32' || /^\/[A-Za-z]:\//.test(decoded)) {
      if (/^\/[A-Za-z]:\//.test(decoded)) {
        decoded = decoded.slice(1);
      }
      if (state.externalEditors?.platform === 'win32') {
        decoded = decoded.replace(/\//g, '\\');
      }
    }
    if (decoded) localPath = decoded;
  } catch {}
  return { rawUri: raw, cleanUri, localPath, line, column };
}

const FILE_TARGET_SKIP_SELECTOR =
  '#aq-conv-groups, #aq-group-menu, #aq-grp-ctx-menu, #aq-file-ctx-menu, #aq-file-open-tooltip, #aq-key-settings-modal, #aq-usage-stats-modal, #aq-quota-tooltip, #aq-acct-quota-tooltip, #aq-qcap-tooltip, #aq-context-tooltip, #aq-turn-tooltip, .settings-modal-container, [data-aq-settings-ext], [data-lexical-editor]';

// 1. 内置预览类（图片、PDF、音视频）：默认放行给 Antigravity 内置预览
const BUILTIN_PREVIEW_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'icns', 'heic', 'heif', 'avif', 'tif', 'tiff',
  'svg', 'pdf',
  'mp4', 'mov', 'webm', 'm4v', 'mkv', 'avi', 'mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac',
]);

// 2. 办公文档类：Antigravity 内置不擅长预览，左键直接调用系统默认程序打开
const OFFICE_DOC_EXTS = new Set([
  'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'xlsb', 'ppt', 'pptx',
  'odt', 'ods', 'odp', 'pages', 'numbers', 'key', 'rtf', 'epub',
]);

// 2.5 HTML 网页类：走独立的「HTML 默认打开方式」（默认 Chrome），右键展示全部本机浏览器与编辑器
const HTML_PAGE_EXTS = new Set(['html', 'htm', 'xhtml']);

// 3. 文本 / 代码 / 配置白名单：仅此类由外部代码/文本编辑器接管
const TEXT_CODE_EXTS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'tex', 'log', 'csv', 'tsv',
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'config',
  'properties', 'prop', 'env', 'xml', 'xsd', 'xsl', 'plist',
  'css', 'scss', 'sass', 'less', 'styl',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro', 'dts', 'map',
  'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'clj', 'cljs',
  'py', 'pyi', 'pyw', 'rb', 'php', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx',
  'cs', 'fs', 'swift', 'm', 'mm', 'dart', 'lua', 'r', 'pl', 'pm', 'ex', 'exs', 'erl', 'hs', 'zig', 'nim', 'v', 'jl',
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'ps1', 'psm1', 'bat', 'cmd',
  'sql', 'graphql', 'gql', 'proto', 'pbtxt', 'thrift', 'avsc',
  'dockerfile', 'makefile', 'mk', 'cmake', 'ninja', 'tf', 'tfvars', 'hcl', 'nix', 'vim',
  'diff', 'patch', 'lock', 'http', 'rest', 'reg', 'inf', 'service', 'socket', 'timer', 'desktop',
  'editorconfig', 'gitignore', 'gitattributes', 'dockerignore', 'npmrc', 'yarnrc', 'nvmrc',
  'bashrc', 'zshrc', 'profile', 'zprofile', 'sshconfig',
]);

// 常见无后缀纯文本/构建文件名
const TEXT_BASENAMES = new Set([
  'makefile', 'gnumakefile', 'dockerfile', 'containerfile', 'jenkinsfile', 'vagrantfile',
  'procfile', 'brewfile', 'podfile', 'gemfile', 'rakefile', 'fastfile', 'appfile', 'matchfile',
  'guardfile', 'caddyfile', 'justfile', 'taskfile', 'earthfile', 'tiltfile', 'cmakelists',
  'readme', 'license', 'licence', 'copying', 'authors', 'contributors', 'notice', 'changelog',
  'history', 'news', 'todo', 'codeowners', 'owners', 'hosts', 'fstab', 'passwd',
]);

// 安装包与可执行文件：禁止系统直接执行，仅定位显示
const PACKAGE_EXEC_EXTS = new Set([
  'dmg', 'pkg', 'mpkg', 'app', 'exe', 'msi', 'msp', 'msix', 'appx',
  'bat', 'cmd', 'com', 'scr', 'vbs', 'vbe', 'jse', 'wsf', 'wsh', 'ps1',
  'apk', 'xapk', 'aab', 'ipa', 'deb', 'rpm', 'appimage', 'run', 'command',
]);

/**
 * 统一本地文件分流判定（左键路由与右键菜单共用）：
 * - 'html': HTML 网页文件，走独立的「HTML 默认打开方式」（默认 Chrome）；带明确 #L 行号时仍归为源码跳行
 * - 'text': 代码/纯文本/配置，走所选外部编辑器
 * - 'preview': 图片/PDF/音视频/Antigravity brain 会话产物，放行给内置预览
 * - 'office': 办公文档，用系统默认程序打开
 * - 'reveal': 安装包/压缩包/二进制等，直接在文件管理器中定位显示
 */
function classifyLocalFileTarget(localPath, { line = null, isDirectory = false } = {}) {
  if (isDirectory) {
    return {
      fileKind: 'dir',
      isHtmlPage: false,
      isTextEditable: false,
      isBrainArtifact: false,
      isUnsafePackage: false,
    };
  }
  const norm = String(localPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const isBrainArtifact = /(?:^|\/)\.gemini\/antigravity\/brain\/[^/]+\//i.test(norm);
  const slashIdx = norm.lastIndexOf('/');
  const baseName = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
  const baseLower = baseName.toLowerCase();
  const dotIdx = baseLower.lastIndexOf('.');
  const ext = dotIdx > 0 && dotIdx < baseLower.length - 1 ? baseLower.slice(dotIdx + 1) : '';

  const isHtmlPage = Boolean(ext && HTML_PAGE_EXTS.has(ext));
  const isKnownDotfileText =
    baseLower.startsWith('.') &&
    baseLower !== '.ds_store' &&
    (!ext || TEXT_CODE_EXTS.has(ext) || baseLower.startsWith('.env.'));
  const isTextByName =
    Boolean(ext && TEXT_CODE_EXTS.has(ext)) ||
    (!ext && TEXT_BASENAMES.has(baseLower)) ||
    isKnownDotfileText;
  const isSvg = ext === 'svg';
  const isTextEditable = isTextByName || isHtmlPage || isSvg;
  const isPreviewMedia = Boolean(ext && BUILTIN_PREVIEW_EXTS.has(ext));
  const isOfficeDoc = Boolean(ext && OFFICE_DOC_EXTS.has(ext));
  const isUnsafePackage = Boolean(ext && PACKAGE_EXEC_EXTS.has(ext));

  // HTML 文件（含 brain 产物）：带明确 #L 行号锚点时优先视为源码跳行，否则按 HTML 独立设置打开
  if (isHtmlPage) {
    if (Number.isInteger(line) && line > 0) {
      return { fileKind: 'text', isHtmlPage: true, isTextEditable: true, isBrainArtifact, isUnsafePackage: false };
    }
    return { fileKind: 'html', isHtmlPage: true, isTextEditable: true, isBrainArtifact, isUnsafePackage: false };
  }

  // Antigravity brain 会话产物优先与 Artifact 卡片统一：文本/图片/PDF 保留内置预览，办公文档与安装包按自身类型走
  if (isBrainArtifact) {
    if (isOfficeDoc) {
      return { fileKind: 'office', isHtmlPage: false, isTextEditable: false, isBrainArtifact: true, isUnsafePackage: false };
    }
    if (isPreviewMedia || isTextByName) {
      return { fileKind: 'preview', isHtmlPage: false, isTextEditable, isBrainArtifact: true, isUnsafePackage: false };
    }
    return { fileKind: 'reveal', isHtmlPage: false, isTextEditable: false, isBrainArtifact: true, isUnsafePackage };
  }

  // 带明确 #L 行号锚点时优先视为源码跳转（例如 .svg#L12）
  if (Number.isInteger(line) && line > 0 && isTextEditable) {
    return { fileKind: 'text', isHtmlPage: false, isTextEditable: true, isBrainArtifact: false, isUnsafePackage };
  }
  if (isPreviewMedia) {
    return { fileKind: 'preview', isHtmlPage: false, isTextEditable: isSvg, isBrainArtifact: false, isUnsafePackage: false };
  }
  if (isOfficeDoc) {
    return { fileKind: 'office', isHtmlPage: false, isTextEditable: false, isBrainArtifact: false, isUnsafePackage: false };
  }
  if (isTextByName) {
    return { fileKind: 'text', isHtmlPage: false, isTextEditable: true, isBrainArtifact: false, isUnsafePackage };
  }
  return { fileKind: 'reveal', isHtmlPage: false, isTextEditable: false, isBrainArtifact: false, isUnsafePackage };
}

export function resolveFileTargetFromNode(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  if (!el || typeof el.closest !== 'function') return null;

  let hitEl = null;
  let rawUri = '';
  let isReviewRow = false;

  const dataUriEl = el.closest('[data-uri]');
  if (dataUriEl) {
    const candidate = String(dataUriEl.getAttribute('data-uri') || '').trim();
    if (/^file:\/\//i.test(candidate)) {
      hitEl = dataUriEl;
      rawUri = candidate;
    }
  }
  if (!hitEl) {
    const fileUriEl = el.closest('[data-testid="changed-file-row"][data-file-uri]');
    if (fileUriEl) {
      const candidate = String(fileUriEl.getAttribute('data-file-uri') || '').trim();
      if (/^file:\/\//i.test(candidate)) {
        hitEl = fileUriEl;
        rawUri = candidate;
        isReviewRow = true;
      }
    }
  }
  if (!hitEl) {
    const anchorEl = el.closest('a[href]');
    if (anchorEl) {
      const candidate = String(anchorEl.getAttribute('href') || '').trim();
      if (/^file:\/\//i.test(candidate)) {
        hitEl = anchorEl;
        rawUri = candidate;
      }
    }
  }
  if (!hitEl || !rawUri) return null;
  // 命中文件链接后再检查跳过容器，避免 pointerover 热路径对页面任意元素执行 14 项选择器全链扫描
  if (hitEl.closest(FILE_TARGET_SKIP_SELECTOR)) return null;

  const parsed = parseFileUriForClient(rawUri);
  if (!parsed) return null;

  const isArtifactCard = Boolean(
    hitEl.closest('[data-testid="artifact-card"], [data-testid="bubble-artifact-card"]')
  );
  const breadcrumbNav = hitEl.closest('[aria-label="File path breadcrumbs"]');
  const isBreadcrumb = Boolean(breadcrumbNav);
  const bcItems = breadcrumbNav?.querySelectorAll?.('[data-uri]') || null;
  const isAncestorBreadcrumb = Boolean(
    bcItems && bcItems.length > 1 && bcItems[bcItems.length - 1] !== hitEl
  );
  const symText = String(hitEl.querySelector?.('.google-symbols')?.textContent || '').trim();
  const isDirectory =
    isAncestorBreadcrumb ||
    parsed.cleanUri.endsWith('/') ||
    Boolean(
      hitEl.querySelector?.('[data-project-glyph="folder"], svg.lucide-folder, svg.lucide-folder-open')
    ) ||
    symText === 'folder' ||
    symText === 'folder_open';

  const kindInfo = classifyLocalFileTarget(parsed.localPath, {
    line: parsed.line,
    isDirectory,
  });

  return {
    element: hitEl,
    ...parsed,
    isArtifactCard,
    isReviewRow,
    isBreadcrumb,
    isDirectory,
    ...kindInfo,
  };
}

export function triggerExternalFileOpen(mode, fileTarget) {
  if (!fileTarget?.rawUri) return;
  const sent = sendFileAction({
    type: 'open',
    mode,
    uri: fileTarget.rawUri,
    line: fileTarget.line,
    column: fileTarget.column,
  });
  if (!sent) {
    showFileActionToast('后台守护进程未就绪，请稍后重试', true);
  }
}

export function triggerSystemFileOpen(fileTarget) {
  if (!fileTarget?.rawUri) return;
  const sent = sendFileAction({
    type: 'system-open',
    uri: fileTarget.rawUri,
  });
  if (!sent) {
    showFileActionToast('后台守护进程未就绪，请稍后重试', true);
  }
}

function openFileTargetInBuiltinPanel(fileTarget) {
  const el = fileTarget?.element;
  if (!el || typeof el.click !== 'function') return;
  state.bypassFileClickInterceptOnce = true;
  try {
    el.click();
  } finally {
    state.bypassFileClickInterceptOnce = false;
  }
}

export function revealFileTargetInSystem(fileTarget) {
  if (!fileTarget) return;
  const nativeReveal = window.electronNative?.revealInFilePicker;
  if (typeof nativeReveal === 'function') {
    try {
      Promise.resolve(nativeReveal(fileTarget.cleanUri)).catch(() => {
        sendFileAction({ type: 'reveal', uri: fileTarget.rawUri });
      });
      return;
    } catch {}
  }
  sendFileAction({ type: 'reveal', uri: fileTarget.rawUri });
}

async function copyFileTargetPath(fileTarget) {
  const text = String(fileTarget?.localPath || '').trim();
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showFileActionToast('已复制文件路径');
      return;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select?.();
    document.execCommand?.('copy');
    ta.remove();
    showFileActionToast('已复制文件路径');
  } catch {}
}

export function closeFileCtxMenu() {
  state.fileCtxMenuTarget = null;
  const el = document.getElementById('aq-file-ctx-menu');
  if (el) el.classList.remove('is-visible');
}

function ensureFileCtxMenuEl() {
  let menu = document.getElementById('aq-file-ctx-menu');
  if (menu && menu.dataset.aqOwner !== INSTANCE_TOKEN) {
    menu.remove();
    menu = null;
  }
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'aq-file-ctx-menu';
    menu.dataset.aqOwner = INSTANCE_TOKEN;
    menu.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('[data-aq-fctx]');
      if (!btn) return;
      ev.preventDefault();
      ev.stopPropagation();
      const act = btn.getAttribute('data-aq-fctx') || '';
      const target = state.fileCtxMenuTarget;
      closeFileCtxMenu();
      if (!target) return;
      if (act === 'builtin') {
        openFileTargetInBuiltinPanel(target);
      } else if (act === 'system-open') {
        triggerSystemFileOpen(target);
      } else if (act === 'reveal') {
        revealFileTargetInSystem(target);
      } else if (act === 'copy-path') {
        void copyFileTargetPath(target);
      } else if (isExternalOpenModeAvailable(act)) {
        triggerExternalFileOpen(act, target);
      }
    });
    document.body.appendChild(menu);
  }
  return menu;
}

export function hideFileOpenTooltip() {
  if (state.fileOpenTooltipTimer) {
    clearTimeout(state.fileOpenTooltipTimer);
    state.fileOpenTooltipTimer = null;
  }
  state.fileOpenTooltipAnchor = null;
  const tip = document.getElementById('aq-file-open-tooltip');
  if (tip) {
    tip.classList.remove('is-visible');
  }
}

function describeFileLeftClickAction(fileTarget) {
  if (!fileTarget) return '';
  const kind = fileTarget.fileKind;
  if (kind === 'html') {
    const htmlMode = getEffectiveHtmlOpenDefault();
    if (htmlMode === 'builtin') return '内置预览';
    if (htmlMode === 'system-open') return '系统默认程序打开';
    const opt =
      getDetectedBrowserOptions().find((o) => o?.id === htmlMode) ||
      getDetectedEditorOptions().find((o) => o?.id === htmlMode);
    return `${String(opt?.label || htmlMode)} 打开`;
  }
  const defMode = getEffectiveFileOpenDefault();
  if (kind === 'text' && defMode !== 'builtin') {
    const opt = getDetectedEditorOptions().find((o) => o?.id === defMode);
    const label = String(opt?.label || defMode);
    const linePart =
      opt?.supportsLine && Number.isInteger(fileTarget.line) && fileTarget.line > 0
        ? ` (:${fileTarget.line})`
        : '';
    return `${label} 打开${linePart}`;
  }
  if (kind === 'office') {
    return '系统默认程序打开';
  }
  if (kind === 'reveal') {
    return state.externalEditors?.platform === 'win32' ? '在资源管理器中显示' : '在访达中显示';
  }
  return '内置预览';
}

function showFileOpenTooltipNow(fileTarget) {
  const anchor = fileTarget?.element;
  if (!anchor || !anchor.isConnected || !document.body) return;
  if (state.fileCtxMenuTarget) return;
  const actionLabel = describeFileLeftClickAction(fileTarget);
  if (!actionLabel) return;

  let tip = document.getElementById('aq-file-open-tooltip');
  if (tip && tip.dataset.aqOwner !== INSTANCE_TOKEN) {
    tip.remove();
    tip = null;
  }
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'aq-file-open-tooltip';
    tip.dataset.aqOwner = INSTANCE_TOKEN;
    document.body.appendChild(tip);
  }
  const pathText = String(fileTarget.localPath || '').trim();
  const pathHtml = pathText
    ? `<span class="aq-fot-path">${escapeHtml(pathText)}</span>`
    : '';
  tip.innerHTML = `<span class="aq-fot-act">${escapeHtml(actionLabel)}</span>${pathHtml}`;

  const rect = anchor.getBoundingClientRect();
  if (!(rect.width > 0 || rect.height > 0)) return;
  // 先置于屏幕内测量尺寸，默认优先显示在链接上方，顶部空间不足时自动翻到下方
  tip.style.left = '0px';
  tip.style.top = '0px';
  const tipRect = tip.getBoundingClientRect();
  const tw = tipRect.width || 160;
  const th = tipRect.height || 26;
  const topAbove = rect.top - th - 6;
  const top = topAbove >= 8 ? topAbove : Math.min(window.innerHeight - th - 8, rect.bottom + 6);
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - tw - 8));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.classList.add('is-visible');
}

export function scheduleFileOpenTooltip(fileTarget) {
  const anchor = fileTarget?.element;
  if (!anchor || !anchor.isConnected) {
    hideFileOpenTooltip();
    return;
  }
  if (state.fileCtxMenuTarget) return;
  if (state.fileOpenTooltipAnchor === anchor) return;
  hideFileOpenTooltip();
  state.fileOpenTooltipAnchor = anchor;
  state.fileOpenTooltipTimer = setTimeout(() => {
    state.fileOpenTooltipTimer = null;
    if (!isInstanceAlive() || state.fileOpenTooltipAnchor !== anchor || !anchor.isConnected) {
      return;
    }
    showFileOpenTooltipNow(fileTarget);
  }, 250);
}

export function openFileCtxMenu(clientX, clientY, fileTarget) {
  if (!fileTarget) return;
  hideFileOpenTooltip();
  closeGroupMenu();
  closeGroupCtxMenu();
  const openNativeMenus = findActiveNativeMenus();
  for (let i = 0; i < openNativeMenus.length; i++) {
    closeNativeBaseUiMenu(openNativeMenus[i]);
  }

  state.fileCtxMenuTarget = fileTarget;
  const menu = ensureFileCtxMenuEl();
  const lineHint =
    !fileTarget.isDirectory && fileTarget.line
      ? `<span class="aq-ctx-item-sub">:${fileTarget.line}</span>`
      : '';

  const kind = fileTarget.fileKind || (fileTarget.isDirectory ? 'dir' : 'text');
  const canOpenBuiltin =
    !fileTarget.isReviewRow && !fileTarget.isDirectory && !fileTarget.isBreadcrumb;
  const sections = [];

  if (kind === 'html' || fileTarget.isHtmlPage) {
    // HTML 文件：分组展示本机全部已识别浏览器 + 全部代码/文本编辑器
    const browserRows = [];
    const browserOpts = getDetectedBrowserOptions();
    for (let i = 0; i < browserOpts.length; i++) {
      const opt = browserOpts[i];
      if (!opt?.id || !opt.menuLabel) continue;
      browserRows.push(
        `<button type="button" class="aq-ctx-item" data-aq-fctx="${escapeHtml(opt.id)}"><span class="aq-ctx-item-label">${escapeHtml(opt.menuLabel)}</span></button>`
      );
    }
    browserRows.push(
      '<button type="button" class="aq-ctx-item" data-aq-fctx="system-open"><span class="aq-ctx-item-label">用系统默认程序打开</span></button>'
    );
    sections.push(browserRows.join(''));

    const editorRows = [];
    if (canOpenBuiltin) {
      editorRows.push(
        '<button type="button" class="aq-ctx-item" data-aq-fctx="builtin"><span class="aq-ctx-item-label">在内置面板打开</span></button>'
      );
    }
    const editorOpts = getDetectedEditorOptions();
    for (let i = 0; i < editorOpts.length; i++) {
      const opt = editorOpts[i];
      if (!opt?.id || !opt.menuLabel) continue;
      editorRows.push(
        `<button type="button" class="aq-ctx-item" data-aq-fctx="${escapeHtml(opt.id)}"><span class="aq-ctx-item-label">${escapeHtml(opt.menuLabel)}</span>${opt.supportsLine ? lineHint : ''}</button>`
      );
    }
    if (editorRows.length > 0) {
      sections.push(editorRows.join(''));
    }
  } else {
    const openRows = [];
    const showBuiltinRow =
      canOpenBuiltin &&
      ((kind === 'text' && getEffectiveFileOpenDefault() !== 'builtin') || kind === 'preview');
    const showSystemOpenRow =
      !fileTarget.isDirectory &&
      !fileTarget.isUnsafePackage &&
      (kind === 'preview' || kind === 'office' || kind === 'reveal');
    const showExternalEditors =
      fileTarget.isDirectory || kind === 'text' || (kind === 'preview' && fileTarget.isTextEditable);

    if (showBuiltinRow) {
      openRows.push(
        '<button type="button" class="aq-ctx-item" data-aq-fctx="builtin"><span class="aq-ctx-item-label">在内置面板打开</span></button>'
      );
    }
    if (showSystemOpenRow) {
      openRows.push(
        '<button type="button" class="aq-ctx-item" data-aq-fctx="system-open"><span class="aq-ctx-item-label">用系统默认程序打开</span></button>'
      );
    }

    if (showExternalEditors) {
      const editorOpts = getDetectedEditorOptions();
      for (let i = 0; i < editorOpts.length; i++) {
        const opt = editorOpts[i];
        if (!opt?.id || !opt.menuLabel) continue;
        if (fileTarget.isDirectory && !opt.supportsDirectory) continue;
        openRows.push(
          `<button type="button" class="aq-ctx-item" data-aq-fctx="${escapeHtml(opt.id)}"><span class="aq-ctx-item-label">${escapeHtml(opt.menuLabel)}</span>${opt.supportsLine ? lineHint : ''}</button>`
        );
      }
    }
    if (openRows.length > 0) {
      sections.push(openRows.join(''));
    }
  }

  const revealLabel =
    state.externalEditors?.platform === 'win32' ? '在资源管理器中显示' : '在访达中显示';
  const utilRows = [
    `<button type="button" class="aq-ctx-item" data-aq-fctx="reveal"><span class="aq-ctx-item-label">${revealLabel}</span></button>`,
    '<button type="button" class="aq-ctx-item" data-aq-fctx="copy-path"><span class="aq-ctx-item-label">复制路径</span></button>',
  ];
  sections.push(utilRows.join(''));

  menu.innerHTML = sections.join('<div class="aq-ctx-sep"></div>');
  menu.classList.add('is-visible');

  const rect = menu.getBoundingClientRect();
  const mw = rect.width || 196;
  const mh = rect.height || 156;
  const x = Math.max(8, Math.min(Number(clientX) || 0, window.innerWidth - mw - 8));
  const y = Math.max(8, Math.min(Number(clientY) || 0, window.innerHeight - mh - 8));
  menu.style.left = `${Math.round(x)}px`;
  menu.style.top = `${Math.round(y)}px`;
}

function applyShowCollapsedGroupCountDom(show) {
  const root = document.documentElement;
  if (!root) return;
  const hide = show === false;
  if (typeof root.toggleAttribute === 'function') {
    root.toggleAttribute('data-aq-hide-collapsed-grp-count', hide);
  } else if (hide) {
    root.setAttribute?.('data-aq-hide-collapsed-grp-count', '');
  } else {
    root.removeAttribute?.('data-aq-hide-collapsed-grp-count');
  }
}

export function syncCollapsedGroupCountSwitchesInPlace() {
  const isOn = state.showCollapsedGroupCount !== false;
  const ksBtn = document.querySelector('#aq-key-settings-modal [data-aq-ks-collapsed-count]');
  if (ksBtn) {
    ksBtn.classList.toggle('is-on', isOn);
    ksBtn.setAttribute('aria-checked', isOn ? 'true' : 'false');
  }
  const stgBtns = document.querySelectorAll('[data-aq-stg-collapsed-count]');
  for (let i = 0; i < stgBtns.length; i++) {
    const btn = stgBtns[i];
    btn.setAttribute('aria-checked', isOn ? 'true' : 'false');
    btn.classList.toggle('bg-primary', isOn);
    btn.classList.toggle('bg-secondary', !isOn);
    const thumb = btn.firstElementChild;
    if (thumb?.style) {
      thumb.style.transform = isOn ? 'translateX(24px)' : 'translateX(4px)';
    }
  }
}

export function setShowCollapsedGroupCountPref(nextShow, { notifyDaemon = true } = {}) {
  const cleanShow = nextShow !== false;
  const changed = state.showCollapsedGroupCount !== cleanShow;
  state.showCollapsedGroupCount = cleanShow;
  try {
    localStorage.setItem('aq_show_collapsed_grp_count_v1', cleanShow ? '1' : '0');
  } catch {}
  applyShowCollapsedGroupCountDom(cleanShow);
  syncCollapsedGroupCountSwitchesInPlace();
  if (changed) {
    renderSidebarGroupsPanel(false);
  }
  if (notifyDaemon) {
    sendUiPrefsAction({ type: 'set-show-collapsed-group-count', show: cleanShow });
  }
}

export function syncShowClaudeQuotaSwitchesInPlace() {
  const isOn = state.showClaudeQuota === true;
  const ksBtn = document.querySelector('#aq-key-settings-modal [data-aq-ks-claude-quota]');
  if (ksBtn) {
    ksBtn.classList.toggle('is-on', isOn);
    ksBtn.setAttribute('aria-checked', isOn ? 'true' : 'false');
  }
  const stgBtns = document.querySelectorAll('[data-aq-stg-claude-quota]');
  for (let i = 0; i < stgBtns.length; i++) {
    const btn = stgBtns[i];
    btn.setAttribute('aria-checked', isOn ? 'true' : 'false');
    btn.classList.toggle('bg-primary', isOn);
    btn.classList.toggle('bg-secondary', !isOn);
    const thumb = btn.firstElementChild;
    if (thumb?.style) {
      thumb.style.transform = isOn ? 'translateX(24px)' : 'translateX(4px)';
    }
  }
}

export function setShowClaudeQuotaPref(nextShow, { notifyDaemon = true } = {}) {
  const cleanShow = nextShow === true;
  const changed = state.showClaudeQuota !== cleanShow;
  state.showClaudeQuota = cleanShow;
  try {
    localStorage.setItem('aq_show_claude_quota_v1', cleanShow ? '1' : '0');
  } catch {}
  syncShowClaudeQuotaSwitchesInPlace();
  if (changed) {
    renderQuotaChipContent();
    const tt = document.getElementById('aq-quota-tooltip');
    if (tt && tt.getAttribute('data-visible') === '1' && state.quotaTooltipAnchor) {
      showQuotaTooltip(state.quotaTooltipAnchor);
    }
    hideAccountQuotaTooltip();
    if (state.usageStats.open) {
      renderUsageStatsModal();
    }
    scheduleKeepAliveDeadlineTimer();
    if (cleanShow) {
      void maybeRunKeepAlives();
    }
  }
  if (notifyDaemon) {
    sendUiPrefsAction({ type: 'set-show-claude-quota', show: cleanShow });
  }
}

export function closeKeySettingsModal() {
  if (state.keySettingsTimer) {
    clearTimeout(state.keySettingsTimer);
    state.keySettingsTimer = null;
  }
  state.keySettingsOpen = false;
  state.keySettingsSaving = false;
  state.keySettingsRequestId = '';
  document.getElementById('aq-key-settings-modal')?.remove();
}

export function openKeySettingsModal() {
  closeKeySettingsModal();
  state.keySettingsOpen = true;
  sendUiPrefsAction({ type: 'get' });

  const aiCfg = state.aiConfigMeta || {};
  const overlay = document.createElement('div');
  overlay.id = 'aq-key-settings-modal';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '注入器设置');

  const keyPlaceholder =
    !aiCfg.apiKey && aiCfg.hasEnvKey
      ? '当前正使用环境变量 Key，填写后优先使用此处配置'
      : '粘贴智谱 BigModel 或 OpenAI 兼容 API Key';
  const showCollapsedCount = state.showCollapsedGroupCount !== false;
  const showClaudeQuota = state.showClaudeQuota === true;

  overlay.innerHTML = `
    <div class="aq-ks-dialog">
      <div class="aq-ks-hdr">
        <span class="aq-ks-title-wrap">
          <span class="aq-ks-title">注入器设置</span>
        </span>
        <button type="button" class="aq-ks-close" data-aq-ks-close="1" title="关闭" aria-label="关闭">×</button>
      </div>
      <div class="aq-ks-toggle-row">
        <div class="aq-ks-toggle-copy">
          <span class="aq-ks-toggle-title">点击文件名默认打开</span>
          <span class="aq-ks-note">作用于文本/代码；图片保留内置、办公文档系统打开、安装包自动定位</span>
        </div>
        <select class="aq-ks-select" data-aq-file-open-select="1" aria-label="点击文件名默认打开方式">${renderFileOpenSelectOptionsHtml()}</select>
      </div>
      <div class="aq-ks-toggle-row">
        <div class="aq-ks-toggle-copy">
          <span class="aq-ks-toggle-title">HTML 文件默认打开</span>
          <span class="aq-ks-note">默认 Chrome 打开（带行号跳源码），右键可自选本机全部浏览器与编辑器</span>
        </div>
        <select class="aq-ks-select" data-aq-html-open-select="1" aria-label="HTML 文件默认打开方式">${renderHtmlOpenSelectOptionsHtml()}</select>
      </div>
      <div class="aq-ks-toggle-row">
        <div class="aq-ks-toggle-copy">
          <span class="aq-ks-toggle-title">显示收起文件夹数字</span>
          <span class="aq-ks-note">文件夹收起时在右侧淡化显示包含的对话数</span>
        </div>
        <button type="button" role="switch" class="aq-ks-switch ${showCollapsedCount ? 'is-on' : ''}" data-aq-ks-collapsed-count="1" aria-checked="${showCollapsedCount ? 'true' : 'false'}" aria-label="显示收起文件夹数字"><span class="aq-ks-switch-thumb"></span></button>
      </div>
      <div class="aq-ks-toggle-row">
        <div class="aq-ks-toggle-copy">
          <span class="aq-ks-toggle-title">显示 Claude 额度</span>
          <span class="aq-ks-note">关闭时隐藏全部 Claude 额度并停止其自动与批量唤醒</span>
        </div>
        <button type="button" role="switch" class="aq-ks-switch ${showClaudeQuota ? 'is-on' : ''}" data-aq-ks-claude-quota="1" aria-checked="${showClaudeQuota ? 'true' : 'false'}" aria-label="显示 Claude 额度"><span class="aq-ks-switch-thumb"></span></button>
      </div>
      <div class="aq-ks-quota-row">
        <div class="aq-ks-toggle-copy">
          <span class="aq-ks-toggle-title">配额百分比配色</span>
          <span class="aq-ks-note">点选即刻生效（充足 / 偏低 / 告急三档同步）</span>
        </div>
        <div class="aq-qt-swatches">${renderQuotaColorThemeOptionsHtml()}</div>
      </div>
      <div class="aq-ks-sep"></div>
      <div class="aq-ks-field">
        <label class="aq-ks-lbl">API Key（默认免费支持智谱 glm-4-flash-250414）</label>
        <input type="text" class="aq-ks-input" data-aq-ks-key="1" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(keyPlaceholder)}" value="${escapeHtml(aiCfg.apiKey || '')}" />
      </div>
      <div class="aq-ks-row2">
        <div class="aq-ks-field">
          <label class="aq-ks-lbl">模型名称（可选）</label>
          <input type="text" class="aq-ks-input" data-aq-ks-model="1" autocomplete="off" spellcheck="false" placeholder="glm-4-flash-250414" value="${escapeHtml(aiCfg.model || '')}" />
        </div>
        <div class="aq-ks-field">
          <label class="aq-ks-lbl">接口地址（可选）</label>
          <input type="text" class="aq-ks-input" data-aq-ks-endpoint="1" autocomplete="off" spellcheck="false" placeholder="默认智谱官方接口" value="${escapeHtml(aiCfg.endpoint || '')}" />
        </div>
      </div>
      <div class="aq-ks-note">密钥仅以 600 权限保存在本机 ~/.gemini/antigravity/antigravity-hub/config.json，不进入 Git 仓库。</div>
      <div class="aq-ks-err" data-aq-ks-err="1" hidden></div>
      <div class="aq-ks-ftr">
        <div class="aq-ks-ftr-right">
          <button type="button" class="aq-ks-btn" data-aq-ks-cancel="1">取消</button>
          <button type="button" class="aq-ks-btn is-primary" data-aq-ks-save="1">保存</button>
        </div>
      </div>
    </div>
  `;

  const keyInput = overlay.querySelector('[data-aq-ks-key]');
  const modelInput = overlay.querySelector('[data-aq-ks-model]');
  const endpointInput = overlay.querySelector('[data-aq-ks-endpoint]');
  const errEl = overlay.querySelector('[data-aq-ks-err]');
  const saveBtn = overlay.querySelector('[data-aq-ks-save]');
  let keyEdited = false;

  const showModalError = (msg) => {
    if (!errEl) return;
    const clean = String(msg || '').trim();
    errEl.textContent = clean;
    errEl.hidden = !clean;
  };

  const resetSavingButton = () => {
    state.keySettingsSaving = false;
    state.keySettingsRequestId = '';
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
    }
  };

  keyInput?.addEventListener?.('input', () => {
    keyEdited = true;
    keyInput.setAttribute('data-aq-dirty', '1');
  });
  modelInput?.addEventListener?.('input', () => {
    modelInput.setAttribute('data-aq-dirty', '1');
  });
  endpointInput?.addEventListener?.('input', () => {
    endpointInput.setAttribute('data-aq-dirty', '1');
  });

  const submitConfig = () => {
    if (state.keySettingsSaving) return;
    showModalError('');
    const rawKey = String(keyInput?.value || '').trim();
    const rawModel = String(modelInput?.value || '').trim();
    const rawEndpoint = String(endpointInput?.value || '').trim();
    const reqId = `ks-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    state.keySettingsSaving = true;
    state.keySettingsRequestId = reqId;
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
    }
    const sent = sendUiPrefsAction({
      type: 'set-ai-config',
      requestId: reqId,
      apiKey: rawKey,
      model: rawModel,
      endpoint: rawEndpoint,
    });
    if (!sent) {
      resetSavingButton();
      showModalError('后台守护进程未连接，请重启注入器后重试');
      return;
    }
    if (state.keySettingsTimer) clearTimeout(state.keySettingsTimer);
    state.keySettingsTimer = setTimeout(() => {
      state.keySettingsTimer = null;
      if (state.keySettingsOpen && state.keySettingsRequestId === reqId) {
        resetSavingButton();
        showModalError('保存响应超时，请确认注入器后台正在运行');
      }
    }, 4000);
  };

  const ksFileOpenSelect = overlay.querySelector('select[data-aq-file-open-select]');
  ksFileOpenSelect?.addEventListener?.('change', () => {
    setFileOpenDefaultPref(ksFileOpenSelect.value || 'builtin', { notifyDaemon: true });
  });
  const ksHtmlOpenSelect = overlay.querySelector('select[data-aq-html-open-select]');
  ksHtmlOpenSelect?.addEventListener?.('change', () => {
    setHtmlOpenDefaultPref(ksHtmlOpenSelect.value || 'chrome', { notifyDaemon: true });
  });

  overlay.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation();
  });
  overlay.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (ev.target === overlay || ev.target?.closest?.('[data-aq-ks-close], [data-aq-ks-cancel]')) {
      closeKeySettingsModal();
      return;
    }
    const quotaThemeBtn = ev.target?.closest?.('[data-aq-quota-theme-opt]');
    if (quotaThemeBtn) {
      setQuotaColorThemePref(quotaThemeBtn.getAttribute('data-aq-quota-theme-opt'), { notifyDaemon: true });
      return;
    }
    if (ev.target?.closest?.('[data-aq-ks-collapsed-count]')) {
      setShowCollapsedGroupCountPref(!state.showCollapsedGroupCount, { notifyDaemon: true });
      return;
    }
    if (ev.target?.closest?.('[data-aq-ks-claude-quota]')) {
      setShowClaudeQuotaPref(!state.showClaudeQuota, { notifyDaemon: true });
      return;
    }
    if (ev.target?.closest?.('[data-aq-ks-save]')) {
      submitConfig();
    }
  });
  overlay.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeKeySettingsModal();
    } else if (ev.key === 'Enter' && ev.target?.tagName === 'INPUT') {
      ev.preventDefault();
      submitConfig();
    }
  });

  document.body.appendChild(overlay);
  setTimeout(() => {
    try {
      if (!keyEdited) keyInput?.focus?.();
    } catch {}
  }, 0);
}

export function classifyClientPoolKey(group) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const bucketIds = buckets.map((b) => String(b?.bucketId || '').toLowerCase()).join(' ');
  const hay = `${group?.displayName || ''} ${group?.description || ''} ${bucketIds}`.toLowerCase();
  if (/\b3p\b|3p-|claude|gpt|opus|sonnet|haiku|第三方/.test(hay)) return 'third_party';
  if (/argon/.test(hay) && !/gemini\s*models/.test(hay)) return 'argon';
  if (/gemini/.test(hay)) return 'gemini';
  const slug = String(group?.displayName || 'other')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'other';
}

export function initCompatWindowFiles() {
  onDaemonTopic('fileToast', (payload) => {
    if (payload?.message) {
      showFileActionToast(payload.message, payload.ok === false);
    }
  });

  window.__aqGetCompatReport = function () {
    if (!isInstanceAlive()) return null;
    const live = evaluateHostCompatibilitySnapshot();
    return live.skipped && state.compatReport ? state.compatReport : live;
  };

  onDaemonTopic('detachedWindow', (payload) => {
    applyDetachedChatMode(Boolean(payload?.enabled), { persist: true, notifyDaemon: false });
    const cid = String(payload?.cascadeId || '').trim();
    if (cid) {
      navigateToDetachedConversation(cid);
    }
  });

  onDaemonTopic('windowActionStatus', (payload) => {
    showWindowActionToast(payload);
  });

  window.__aqRestoreInputFocus = function (opts = {}) {
    if (!isInstanceAlive() || state.disposed) return false;
    if (state.restoreInputFocusCleanup) {
      try {
        state.restoreInputFocusCleanup();
      } catch {}
      state.restoreInputFocusCleanup = null;
    }
  
    const rawCid = String(opts?.cascadeId || '').trim();
    const targetCidLower = /^[0-9a-f-]{36}$/i.test(rawCid) ? rawCid.toLowerCase() : '';
  
    const isForeignFocused = () => {
      const ae = document.activeElement;
      if (!ae || ae === document.body || ae === document.documentElement) return false;
      if (ae.closest?.('#aq-usage-stats-modal, #aq-key-settings-modal, .settings-modal-container')) return true;
      return ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT';
    };
  
    const isTargetViewMounted = () => !targetCidLower || hasLoadedConversationView(targetCidLower);
  
    const findVisibleEditor = () => {
      const scope = targetCidLower
        ? document.querySelector(`[data-testid="conversation-view"][data-cascade-id="${rawCid}"]`) ||
          document.querySelector('[data-testid="conversation-view"]')
        : null;
      const candidates = [
        scope?.querySelector?.('[data-lexical-editor="true"]'),
        document.querySelector('#antigravity\\.agentSidePanelInputBox [data-lexical-editor="true"]'),
        ...document.querySelectorAll('[data-lexical-editor="true"]'),
      ].filter(Boolean);
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return el;
      }
      return null;
    };
  
    const focusEditor = (ed) => {
      if (!ed?.isConnected || !isInstanceAlive() || isForeignFocused()) return false;
      try {
        ed.focus({ preventScroll: true });
        if (ed.textContent) {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(ed);
          range.collapse(false);
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        return document.activeElement === ed || ed.contains(document.activeElement);
      } catch {
        return false;
      }
    };
  
    const immediate = isTargetViewMounted() ? findVisibleEditor() : null;
    if (immediate) {
      requestAnimationFrame(() => focusEditor(immediate));
      return true;
    }
  
    let obs = null;
    let timer = 0;
    const stopWait = () => {
      if (obs) {
        try {
          obs.disconnect();
        } catch {}
        obs = null;
      }
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
      window.removeEventListener('pointerdown', onUserAct, true);
      window.removeEventListener('keydown', onUserAct, true);
      if (state.restoreInputFocusCleanup === stopWait) {
        state.restoreInputFocusCleanup = null;
      }
    };
    const onUserAct = () => stopWait();
    window.addEventListener('pointerdown', onUserAct, true);
    window.addEventListener('keydown', onUserAct, true);
    obs = new MutationObserver(() => {
      if (!isTargetViewMounted()) return;
      const ed = findVisibleEditor();
      if (!ed) return;
      stopWait();
      requestAnimationFrame(() => focusEditor(ed));
    });
    obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
    timer = setTimeout(stopWait, 3000);
    state.restoreInputFocusCleanup = stopWait;
    return false;
  };

  onDaemonTopic('detachedWindows', (payload) => {
    const ids = Array.isArray(payload?.cascadeIds) ? payload.cascadeIds : [];
    const next = new Set();
    for (let i = 0; i < ids.length; i += 1) {
      const cid = String(ids[i] || '').trim().toLowerCase();
      if (/^[0-9a-f-]{36}$/i.test(cid)) next.add(cid);
    }
    state.detachedCascadeIds = next;
  });

  window.__aqFallbackOpenConversation = function (payload) {
    if (!isInstanceAlive()) return;
    const isObj = payload && typeof payload === 'object';
    const cid = String(isObj ? payload.cascadeId : payload || '').trim();
    const keepDetached = Boolean(isObj && payload.keepDetached);
    if (/^[0-9a-f-]{36}$/i.test(cid)) {
      if (!keepDetached) {
        state.detachedCascadeIds.delete(cid.toLowerCase());
      }
      navigateToConversation(cid);
    }
  };

  applyShowCollapsedGroupCountDom(state.showCollapsedGroupCount);
}
