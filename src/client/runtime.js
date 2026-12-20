import BASE_STYLE_CSS from './styles.css';

export const INJECT_VERSION = '__AQ_VERSION__';
const CODEX_THEME_CSS = __AQ_CODEX_THEME_CSS__;
const ZH_UI_ENABLED = __AQ_ZH_UI__;

// 方案二：通过 WebSocket 仅针对 GetMendelFlags 对应 streamId 放行官方实验开关 `enable-i18n`，
// 不改 app.asar、不开 devMode，且不会误伤同一多路复用连接上的会话/工具流消息；
// 原有 src/i18n-zh.mjs 与 src/client/i18n-dom.js 保留不删，运行期停用 DOM 文本替换。
function installOfficialI18nGate() {
  if (!ZH_UI_ENABLED || typeof window === 'undefined' || typeof window.WebSocket !== 'function') return;
  if (window.__aqOfficialI18nPatched) return;
  const OrigWS = window.WebSocket;
  const onMsgDesc = Object.getOwnPropertyDescriptor(OrigWS.prototype, 'onmessage');
  const MENDEL_PROCEDURE = '/exa.language_server_pb.LanguageServerService/GetMendelFlags';
  const PatchedWS = function (url, protocols) {
    const sock = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
    if (!String(url || '').includes('/connect-websocket')) {
      return sock;
    }
    const mendelStreamIds = new Set();
    const origSend = sock.send.bind(sock);
    sock.send = function (data) {
      if (typeof data === 'string' && data.includes('/GetMendelFlags')) {
        try {
          const frame = JSON.parse(data);
          if (
            frame?.type === 'start' &&
            frame?.procedure === MENDEL_PROCEDURE &&
            typeof frame?.streamId === 'string' &&
            frame.streamId
          ) {
            if (mendelStreamIds.size > 32) mendelStreamIds.clear();
            mendelStreamIds.add(frame.streamId);
          }
        } catch {}
      }
      return origSend(data);
    };
    const wrapMessageEvent = (ev) => {
      if (!mendelStreamIds.size || !ev || typeof ev.data !== 'string') return ev;
      const raw = ev.data;
      let hitStreamId = '';
      for (const sid of mendelStreamIds) {
        if (raw.includes(sid)) {
          hitStreamId = sid;
          break;
        }
      }
      if (!hitStreamId) return ev;
      try {
        const frame = JSON.parse(raw);
        if (!frame || frame.streamId !== hitStreamId) return ev;
        if (frame.type === 'end') {
          mendelStreamIds.delete(hitStreamId);
          return ev;
        }
        if (frame.type !== 'data') return ev;
        const exps = frame.payload?.experimentConfig?.experiments;
        if (!Array.isArray(exps)) return ev;
        let changed = false;
        for (let i = 0; i < exps.length; i += 1) {
          const item = exps[i];
          if (item && item.keyString === 'enable-i18n' && item.disabled !== false) {
            item.disabled = false;
            changed = true;
          }
        }
        if (!changed) return ev;
        return new MessageEvent('message', {
          data: JSON.stringify(frame),
          origin: ev.origin,
          lastEventId: ev.lastEventId,
          source: ev.source,
          ports: ev.ports,
        });
      } catch {
        return ev;
      }
    };
    const origAdd = sock.addEventListener.bind(sock);
    origAdd('close', () => mendelStreamIds.clear());
    sock.addEventListener = function (type, listener, opts) {
      if (type === 'message' && typeof listener === 'function') {
        return origAdd(type, (ev) => listener.call(sock, wrapMessageEvent(ev)), opts);
      }
      if (type === 'message' && listener && typeof listener.handleEvent === 'function') {
        return origAdd(type, { handleEvent: (ev) => listener.handleEvent(wrapMessageEvent(ev)) }, opts);
      }
      return origAdd(type, listener, opts);
    };
    if (onMsgDesc?.set) {
      let userHandler = null;
      Object.defineProperty(sock, 'onmessage', {
        get: () => userHandler,
        set: (fn) => {
          userHandler = fn;
          onMsgDesc.set.call(
            sock,
            typeof fn === 'function' ? (ev) => fn.call(sock, wrapMessageEvent(ev)) : fn
          );
        },
        configurable: true,
      });
    }
    return sock;
  };
  PatchedWS.prototype = OrigWS.prototype;
  PatchedWS.CONNECTING = OrigWS.CONNECTING;
  PatchedWS.OPEN = OrigWS.OPEN;
  PatchedWS.CLOSING = OrigWS.CLOSING;
  PatchedWS.CLOSED = OrigWS.CLOSED;
  window.WebSocket = PatchedWS;
  window.__aqOfficialI18nPatched = true;
}

installOfficialI18nGate();

export function translateUiText(_text, _allowRules = true) {
  return null;
}

export const TURN_TOOLTIP_DELAY_MS = 180;
export const QUOTA_TOOLTIP_DELAY_MS = 160;
export const QUOTA_FORCE_COOLDOWN_MS = 15_000;
export const QUOTA_RUNNING_INTERVAL_MS = 30_000;
export const TRAJ_STATUS_POLL_MS = 4_000;
export const OPTIMISTIC_SEND_GRACE_MS = 10_000;
export const COMPOSER_BUSY_SELECTOR =
  '[data-testid="cancel-button"], [data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Cancel" i], button[aria-label*="停止"], button[aria-label*="取消"]';

export const MIN_CONV_WIDTH = 560;
export const MAX_CONV_WIDTH = 8192;
export const DEFAULT_CONV_WIDTH = 768;

export let INSTANCE_TOKEN = '';
export let state = null;
export const daemonTopicHandlers = new Map();
let renderFlushFn = null;

export function registerRenderCallback(fn) {
  renderFlushFn = typeof fn === 'function' ? fn : null;
}

export function scheduleRender(flags) {
  if (!state || state.disposed) return;
  const d = state.renderDirty;
  if (flags) {
    if (flags.chip) d.chip = true;
    if (flags.sidebar) d.sidebar = true;
    if (flags.turns) d.turns = true;
    if (flags.menus) d.menus = true;
  } else {
    d.chip = true;
    d.sidebar = true;
    d.turns = true;
    d.menus = true;
  }
  if (!state.renderRaf && renderFlushFn) {
    state.renderRaf = requestAnimationFrame(renderFlushFn);
  }
}

export function parseConvWidthStorageValue(raw) {
  if (raw === 'full') return { mode: 'full', width: 0 };
  const v = Number(raw);
  if (raw !== null && raw !== '' && Number.isFinite(v) && v >= MIN_CONV_WIDTH) {
    return { mode: 'custom', width: Math.min(MAX_CONV_WIDTH, Math.round(v)) };
  }
  return { mode: 'unset', width: DEFAULT_CONV_WIDTH };
}


export function isInstanceAlive() {
  return Boolean(state && !state.disposed && window.__aq_active_token === INSTANCE_TOKEN);
}

export function callDaemon(topic, payload = {}) {
  if (typeof window.__aqRpc !== 'function') return false;
  try {
    window.__aqRpc(JSON.stringify({ topic, payload }));
    return true;
  } catch {
    return false;
  }
}

export function onDaemonTopic(topic, handler) {
  if (typeof handler === 'function') {
    daemonTopicHandlers.set(String(topic), handler);
  }
}

export function clearRegisteredListeners() {
  if (!Array.isArray(window.__aqRegisteredListeners)) return;
  while (window.__aqRegisteredListeners.length > 0) {
    const rec = window.__aqRegisteredListeners.pop();
    try {
      rec?.target?.removeEventListener?.(rec.type, rec.fn, rec.capture);
    } catch {}
  }
}

export function registerGlobalListener(target, type, fn, optionsOrCapture = false) {
  const capture =
    typeof optionsOrCapture === 'boolean'
      ? optionsOrCapture
      : Boolean(optionsOrCapture?.capture);
  target.addEventListener(type, fn, optionsOrCapture);
  if (Array.isArray(window.__aqRegisteredListeners)) {
    window.__aqRegisteredListeners.push({ target, type, fn, capture });
  }
}

export function bindTooltipTrigger(triggerEl, { tooltipId, delayMs, showTimerKey, hideTimerKey, anchorKey, showFn, hideFn }) {
  const clearShowTimer = () => {
    if (state[showTimerKey]) {
      clearTimeout(state[showTimerKey]);
      state[showTimerKey] = null;
    }
  };
  triggerEl.addEventListener('pointerenter', () => {
    clearShowTimer();
    const tt = document.getElementById(tooltipId);
    if (tt?.getAttribute('data-visible') === '1' && state[anchorKey] === triggerEl) {
      if (state[hideTimerKey]) {
        clearTimeout(state[hideTimerKey]);
        state[hideTimerKey] = null;
      }
      return;
    }
    state[showTimerKey] = setTimeout(() => {
      state[showTimerKey] = null;
      if (triggerEl.isConnected) showFn(triggerEl);
    }, delayMs);
  });
  triggerEl.addEventListener('pointerleave', (ev) => {
    clearShowTimer();
    const tt = document.getElementById(tooltipId);
    if (tt && ev.relatedTarget && tt.contains(ev.relatedTarget)) return;
    hideFn();
  });
  triggerEl.addEventListener('focus', () => {
    clearShowTimer();
    showFn(triggerEl);
  });
  triggerEl.addEventListener('blur', () => {
    clearShowTimer();
    hideFn();
  });
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function injectStyles() {
  let themeStyle = document.getElementById('aq-codex-theme');
  if (CODEX_THEME_CSS) {
    if (!themeStyle) {
      themeStyle = document.createElement('style');
      themeStyle.id = 'aq-codex-theme';
      (document.head || document.documentElement).appendChild(themeStyle);
    }
    if (themeStyle.textContent !== CODEX_THEME_CSS) {
      themeStyle.textContent = CODEX_THEME_CSS;
    }
  } else if (themeStyle) {
    themeStyle.remove();
  }

  let style = document.getElementById('aq-style');
  if (!style) {
    style = document.createElement('style');
    style.id = 'aq-style';
    (document.head || document.documentElement).appendChild(style);
  }
  document.getElementById('aq-detach-boot-style')?.remove();
  style.textContent = BASE_STYLE_CSS;
}

export function initRuntime(fromDcl = false, retryBoot = null) {
  const isHost = () => {
    try {
      if (window.__APP_CONFIG__?.productName === 'antigravity') return true;
    } catch {}
    return Boolean(document.getElementById('antigravity.agentSidePanelInputBox'));
  };

  if (typeof document === 'undefined' || !document.body) {
    if (typeof document !== 'undefined' && !fromDcl && document.readyState === 'loading' && retryBoot) {
      document.addEventListener('DOMContentLoaded', () => retryBoot(true), { once: true });
    }
    return false;
  }

  if (!isHost()) {
    if (!fromDcl && document.readyState === 'loading' && retryBoot) {
      document.addEventListener('DOMContentLoaded', () => retryBoot(true), { once: true });
    }
    return false;
  }

  if (
    window.__aq_version === INJECT_VERSION &&
    window.__aq_active_token &&
    document.getElementById('aq-style')
  ) {
    return false;
  }

  INSTANCE_TOKEN = `${INJECT_VERSION}:${Math.random().toString(36).slice(2, 10)}`;

  if (Array.isArray(window.__aqRegisteredListeners)) {
    clearRegisteredListeners();
  } else {
    window.__aqRegisteredListeners = [];
  }

  if (Array.isArray(window.__aqCleanupRegistry)) {
    while (window.__aqCleanupRegistry.length > 0) {
      const fn = window.__aqCleanupRegistry.pop();
      try {
        if (typeof fn === 'function') fn();
      } catch {}
    }
  } else {
    window.__aqCleanupRegistry = [];
  }

  window.__aq_active_token = INSTANCE_TOKEN;
  daemonTopicHandlers.clear();
  renderFlushFn = null;

  const initConvWidthPref = parseConvWidthStorageValue();

  state = {
    disposed: false,
    cascadeId: '',
    turnsPayload: null,
    quotaData: null,
    quotaFetchedAt: 0,
    quotaForceFetchedAt: 0,
    userStatusFetchedAt: 0,
    quotaFetching: false,
    quotaPendingRefresh: false,
    quotaPendingForce: false,
    quotaDebounceTimer: null,
    quotaError: '',
    quotaCompatBrokenReason: '',
    hostCompatBackend: {
      hostVersion: '',
      lastOkHostVersion: '',
      dismissedSig: '',
      dbSchema: null,
    },
    compatReport: null,
    compatCheckTimer: null,
    compatConfirmTimer: null,
    compatCopiedUntil: 0,
    compatCopyTimer: null,
    selectedModelLabel: '',
    renderRaf: 0,
    renderDirty: {
      chip: false,
      sidebar: false,
      turns: false,
      menus: false,
    },
    quotaTimer: null,
    trajStatusTimer: null,
    lastTurnsCid: '',
    lastTurnActivitySig: '',
    lastTurnCompleted: true,
    liveTurnTimer: null,
    liveTurnKey: '',
    turnConfirmedPeakMsByKey: new Map(),
    liveTurnMainIdleSince: 0,
    wasTurnLiveRunning: false,
    nonDaemonBgTaskCids: new Set(),
    postSendTurnsTimer: null,
    routeTimer: null,
    domObserver: null,
    footerObserver: null,
    observedFooterBox: null,
    footerResizeObserver: null,
    observedResizeFooter: null,
    slimScrollState: null,
    suppressSlimScrollUntil: 0,
    chipResizeRaf: 0,
    turnTooltipAnchor: null,
    turnTooltipShowTimer: null,
    turnTooltipHideTimer: null,
    ctxTooltipAnchor: null,
    ctxTooltipShowTimer: null,
    ctxTooltipHideTimer: null,
    quotaTooltipAnchor: null,
    quotaTooltipShowTimer: null,
    quotaTooltipHideTimer: null,
    quotaTooltipPinned: false,
    acctQuotaTooltipId: '',
    acctQuotaTooltipShowTimer: null,
    acctQuotaTooltipHideTimer: null,
    lastSyncedQuotaSnapSig: '',
    userProfile: null,
    accounts: [],
    accountsMetaLoaded: false,
    accountsSupported: true,
    accountsUnsupportedReason: '',
    accountsBusy: false,
    accountsStatus: '',
    accountsError: '',
    pendingSwitchConfirmId: '',
    pendingSwitchTimer: null,
    pendingBatchConfirm: false,
    pendingBatchConfirmTimer: null,
    keepAliveLoaded: false,
    batchKeepAlive: null,
    batchSummary: null,
    shownBatchToastRunId: '',
    batchToastTimer: null,
    batchWakeRunningToken: '',
    batchFreshQuotaStepSeq: 0,
    batchFreshQuotaAttemptAt: 0,
    batchReadySentStepSeq: 0,
    batchReadyRetryTimer: null,
    autoSavedSignature: '',
    updateInfo: null,
    updateOpening: false,
    updateRequestId: '',
    groupsLoaded: false,
    groupsCollapsedSection: false,
    groups: [],
    groupsError: '',
    groupCreating: false,
    groupCreateParentId: '',
    groupCreateInitialItem: null,
    groupRenamingId: '',
    convRenaming: null,
    groupDeleteConfirmId: '',
    groupDeleteConfirmTimer: null,
    groupMenuTarget: null,
    groupRenderKey: '',
    smartActiveCollapsed: (() => {
      try {
        const raw = localStorage.getItem('aq_smart_groups_collapsed_v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          return Boolean(parsed?.active);
        }
      } catch {}
      return false;
    })(),
    foldersCollapsed: (() => {
      try {
        const raw = localStorage.getItem('aq_smart_groups_collapsed_v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          return Boolean(parsed?.folders);
        }
      } catch {}
      return false;
    })(),
    recentCollapsed: (() => {
      try {
        const raw = localStorage.getItem('aq_smart_groups_collapsed_v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          return Boolean(parsed?.recent);
        }
      } catch {}
      return false;
    })(),
    smartStableMap: new Map(),
    smartNextSeq: 1,
    smartGraceTimer: null,
    optimisticRunningById: new Map(),
    optimisticExpiryTimer: null,
    pendingNewChatSendAt: 0,
    postSendRefreshTimers: [],
    wasComposerBusy: false,
    clientModelConfigs: [],
    acctDrag: null,
    keepAliveState: { accountId: '', pools: {}, hiddenCascadeIds: [] },
    keepAliveClaims: new Map(),
    keepAliveDeadlineTimer: null,
    keepAliveAutoSweepRunning: false,
    keepAliveAutoSweepPending: false,
    keepAliveRunningPools: new Set(),
    keepAliveResetJitterByTs: new Map(),
    keepAlivePoolWakeAfterByKey: new Map(),
    lastKeepAlivePrompt: '',
    recentKeepAlivePrompts: [],
    activeKeepAliveCids: new Set(),
    hiddenKeepAliveCids: new Set(),
    purgingKeepAliveFromRedux: false,
    localViewedAtById: Object.create(null),
    localUserInputAtById: Object.create(null),
    localRenamedTitleById: Object.create(null),
    sidebarTab: (() => {
      try {
        return localStorage.getItem('aq_sidebar_tab_v1') === 'projects' ? 'projects' : 'groups';
      } catch {
        return 'groups';
      }
    })(),
    cachedProjSplit: null,
    cachedNativeItemsRef: null,
    cachedNativeProjIndex: null,
    cachedGroupsRef: null,
    cachedGroupedCids: null,
    projScrollEl: null,
    onProjScroll: null,
    projScrollRaf: 0,
    convDragRaf: 0,
    historyTimers: new Set(),
    turnsRenderSeq: 0,
    latestSidebarDomInfo: null,
    groupsBodyHeight: (() => {
      try {
        const v = Number(localStorage.getItem('aq_groups_body_height_v1'));
        return Number.isFinite(v) && v >= 64 ? Math.round(v) : 0;
      } catch {
        return 0;
      }
    })(),
    groupResizeDrag: null,
    groupResizeSnapTimer: null,
    convWidthMode: initConvWidthPref.mode,
    convMaxWidth: initConvWidthPref.width,
    detachedChatMode: (() => {
      try {
        return sessionStorage.getItem('aq_detached_chat_v1') === '1';
      } catch {
        return false;
      }
    })(),
    windowToastTimer: null,
    windowToastRequestId: '',
    quota401RetryTimer: null,
    detachedNavTimer: null,
    detachedNavEarlyTimer: null,
    nativeRouter: null,
    nativeReduxStore: null,
    reduxUnsubscribe: null,
    reduxSyncTimer: null,
    lastReduxSummariesRef: null,
    lastReduxExtSummariesRef: null,
    lastReduxProjectsRef: null,
    hasReduxTrajSource: false,
    detachedCascadeIds: new Set(),
    titlebarDetachBtnEl: null,
    titlebarDetachSig: '',
    showCollapsedGroupCount: (() => {
      try {
        return localStorage.getItem('aq_show_collapsed_grp_count_v1') !== '0';
      } catch {
        return true;
      }
    })(),
    fileOpenDefault: (() => {
      try {
        const v = String(localStorage.getItem('aq_file_open_default_v1') || '').trim().toLowerCase();
        return [
          'idea-project',
          'idea-light',
          'vscode',
          'cursor',
          'notepad--',
          'notepad++',
          'sublime',
          'zed',
          'system-text',
        ].includes(v)
          ? v
          : 'builtin';
      } catch {
        return 'builtin';
      }
    })(),
    htmlOpenDefault: (() => {
      try {
        const v = String(localStorage.getItem('aq_html_open_default_v1') || '').trim().toLowerCase();
        return [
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
        ].includes(v)
          ? v
          : 'chrome';
      } catch {
        return 'chrome';
      }
    })(),
    quotaColorTheme: (() => {
      try {
        const v = String(localStorage.getItem('aq_quota_color_theme_v1') || '').trim().toLowerCase();
        return ['native', 'native-soft', 'native-champagne', 'native-smoke', 'macos'].includes(v)
          ? v
          : 'native';
      } catch {
        return 'native';
      }
    })(),
    showClaudeQuota: (() => {
      try {
        return localStorage.getItem('aq_show_claude_quota_v1') === '1';
      } catch {
        return false;
      }
    })(),
    externalEditors: (() => {
      const plat =
        typeof window.process?.platform === 'string' && window.process.platform
          ? window.process.platform
          : /Win/i.test(String(globalThis.navigator?.userAgent || ''))
            ? 'win32'
            : 'darwin';
      return {
        platform: plat,
        options: [
          plat === 'win32'
            ? {
                id: 'system-text',
                label: '记事本',
                menuLabel: '在记事本中打开',
                supportsLine: false,
                supportsDirectory: false,
              }
            : {
                id: 'system-text',
                label: '文本编辑',
                menuLabel: '在文本编辑中打开',
                supportsLine: false,
                supportsDirectory: false,
              },
        ],
        browserOptions: [],
      };
    })(),
    fileCtxMenuTarget: null,
    fileOpenTooltipTimer: null,
    fileOpenTooltipAnchor: null,
    bypassFileClickInterceptOnce: false,
    fileToastTimer: null,
    uiPrefsLoaded: false,
    uiPrefsMigrated: false,
    convLastCustomWidth: (() => {
      try {
        const v = Number(localStorage.getItem('aq_conv_last_custom_width_v1'));
        return Number.isFinite(v) && v >= 560 ? Math.round(v) : 768;
      } catch {
        return 768;
      }
    })(),
    convWidthDrag: null,
    convWidthDragRaf: 0,
    convWidthHoverTimer: null,
    convWidthBadgeTimer: null,
    convDrag: null,
    convDragLongPressTimer: null,
    convDragExpandTimer: null,
    convDragHoverGroupTimer: null,
    convDragHoverGroupId: '',
    lastPathname: '',
    convScrollMemory: (() => {
      const map = new Map();
      try {
        if (typeof sessionStorage !== 'undefined') {
          try {
            sessionStorage.removeItem('aq_conv_scroll_v1');
            sessionStorage.removeItem('aq_conv_scroll_v2');
            sessionStorage.removeItem('aq_conv_scroll_v3');
            sessionStorage.removeItem('aq_conv_scroll_v4');
          } catch {}
        }
        const raw =
          typeof sessionStorage !== 'undefined'
            ? sessionStorage.getItem('aq_conv_scroll_v5')
            : null;
        const parsed = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed)) {
          for (let i = 0; i < parsed.length; i++) {
            const pair = parsed[i];
            if (
              Array.isArray(pair) &&
              typeof pair[0] === 'string' &&
              pair[0] &&
              pair[1] &&
              typeof pair[1] === 'object'
            ) {
              map.set(pair[0], pair[1]);
            }
          }
        }
      } catch {}
      return map;
    })(),
    convScrollPersistTimer: null,
    convScrollIdleDirty: false,
    activeScrollRestore: null,
    routeEnterUnread: null,
    unreadOnEnterByCid: new Map(),
    initialRouteSynced: false,
    initialViewportBootstrapped: false,
    mountedViewportCid: '',
    autoUnpinnedCids: (() => {
      try {
        const raw = localStorage.getItem('aq_auto_unpinned_cids_v1');
        const arr = raw ? JSON.parse(raw) : [];
        return new Set(
          Array.isArray(arr)
            ? arr.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
            : []
        );
      } catch {
        return new Set();
      }
    })(),
    pendingUnpinCascadeIds: new Set(),
    pendingRestorePinCascadeIds: new Set(),
    suppressGroupClickUntil: 0,
    trajMetaById: Object.create(null),
    trajFetchedAt: 0,
    lastMetaSyncKey: '',
    isTranslating: false,
    lastNativeMenuConv: null,
    contextMenuPatched: false,
    contextMenuProto: null,
    contextMenuProviderFiber: null,
    thinkingReqSeq: 0,
    thinkingAutoTimer: null,
    thinkingSourcePref: (() => {
      try {
        const raw = String(localStorage.getItem('aq_thinking_source_v1') || '').trim().toLowerCase();
        const legacyMap = {
          'easydict-ai-brief': 'ai-brief',
          'easydict-builtin-ai': 'ai-translate',
          'easydict-google': 'google',
          'web-google': 'google',
          'easydict-deepl': 'deepl',
          'easydict-bing': 'bing',
          'easydict-youdao': 'youdao',
        };
        const mapped = legacyMap[raw] || raw;
        return ['auto', 'ai-brief', 'ai-translate', 'google', 'deepl', 'bing', 'youdao'].includes(mapped)
          ? mapped
          : 'auto';
      } catch {
        return 'auto';
      }
    })(),
    aiConfigMeta: {
      configured: false,
      apiKey: '',
      hasEnvKey: false,
      source: '',
      endpoint: '',
      model: '',
    },
    keySettingsOpen: false,
    keySettingsSaving: false,
    keySettingsRequestId: '',
    keySettingsTimer: null,
    qcapTooltipTimer: null,
    quotaSummary: null,
    usageStats: {
      open: false,
      tab: 'history',
      currency: 'cny',
      metric: 'cost',
      historyEmail: '',
      historyWindow: 'all',
      historyOnlyActual: false,
      historySortKey: '',
      historySortDir: 'desc',
      historyLoading: false,
      historyRequestId: '',
      historyData: null,
      historyError: '',
      usagePreset: '7d',
      customStartDate: '',
      customEndDate: '',
      usageLoading: false,
      usageRequestId: '',
      usageData: null,
      usageError: '',
      historyCardsHeight: 0,
      dialogWidth: 0,
      dialogHeight: 0,
      dialogOffsetX: 0,
      dialogOffsetY: 0,
    },
    usageStatsDrag: null,
    modalSlimScrollState: null,
    thinkingTranslate: {
      cascadeId: '',
      turnKey: '',
      requestId: '',
      open: false,
      loading: false,
      switchingSource: false,
      showOriginal: false,
      stepIdx: -1,
      thinkingCount: 0,
      lastUploadedClientSig: '',
      hasOriginal: false,
      sourceText: '',
      translatedText: '',
      translatedSourceText: '',
      activeSourcePref: '',
      providerLabel: '',
      error: '',
      errorRetryAfter: 0,
      empty: false,
      btnEl: null,
      cardEl: null,
      cardParts: null,
      hostEl: null,
    },
    mentionConvCat: null,
    mentionConvCache: [],
    mentionConvCacheAt: 0,
    mentionConvCachePromise: null,
  };

  window.__aqDispatch = function (topic, payload) {
    if (!isInstanceAlive()) return;
    const fn = daemonTopicHandlers.get(String(topic || ''));
    if (fn) fn(payload);
  };

  return true;
}
