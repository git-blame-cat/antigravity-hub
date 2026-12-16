import {
  applyDetachedChatMode,
  applyQuotaColorThemeAttr,
  clearDetachedNavTimers,
  clearWindowActionToast,
  closeFileCtxMenu,
  closeKeySettingsModal,
  getEffectiveFileOpenDefault,
  getEffectiveHtmlOpenDefault,
  hideFileOpenTooltip,
  openFileCtxMenu,
  requestDetachConversation,
  resolveFileTargetFromNode,
  revealFileTargetInSystem,
  scheduleFileOpenTooltip,
  scheduleHostCompatibilityCheck,
  setFileOpenDefaultPref,
  setHtmlOpenDefaultPref,
  setQuotaColorThemePref,
  setShowClaudeQuotaPref,
  setShowCollapsedGroupCountPref,
  syncCompatFallbackPill,
  syncFileOpenDefaultControlsInPlace,
  syncHtmlOpenDefaultControlsInPlace,
  syncTitlebarDetachButton,
  triggerExternalFileOpen,
  triggerSystemFileOpen,
} from './compat-window-files.js';
import {
  TURN_CHROME_SELECTOR,
  applyUiTranslations,
} from './i18n-dom.js';
import {
  ensureMentionProvidersPatched,
  forEachLiveMentionProvider,
} from './mention.js';
import {
  buildCurrentQuotaSnapshot,
  cleanupAccountDrag,
  closeQuotaTooltip,
  commitAccountDrag,
  ensureQuotaChip,
  fetchQuota,
  hasExpiredEnabledKeepAlive,
  hasExpiredQuotaBucket,
  maybeExecuteBatchWakeStep,
  maybeRunKeepAlives,
  refreshQuotaTooltipIfVisible,
  renderBatchWakePanel,
  renderQuotaChipContent,
  resolveActiveAccountEmail,
  scheduleHideContextTooltip,
  scheduleHideQuotaTooltip,
  scheduleKeepAliveDeadlineTimer,
  scheduleQuotaForceRefresh,
  sendAccountAction,
  syncCurrentAccountQuotaSnapshot,
  syncHiddenKeepAliveState,
  syncQuotaTooltipKeepAliveInPlace,
  updateAccountDragTarget,
} from './quota-keepalive.js';
import {
  DEFAULT_CONV_WIDTH,
  INJECT_VERSION,
  INSTANCE_TOKEN,
  MAX_CONV_WIDTH,
  MIN_CONV_WIDTH,
  QUOTA_RUNNING_INTERVAL_MS,
  TRAJ_STATUS_POLL_MS,
  callDaemon,
  clearRegisteredListeners,
  daemonTopicHandlers,
  injectStyles,
  isInstanceAlive,
  onDaemonTopic,
  parseConvWidthStorageValue,
  registerGlobalListener,
  registerRenderCallback,
  scheduleRender,
  state,
} from './runtime.js';
import {
  applyConversationMaxWidthVar,
  applyOptimisticChildReorder,
  applyOptimisticConversationDrop,
  buildConversationInfoById,
  bumpContextMenuProvider,
  cancelGroupConversationRename,
  clampGroupsBodyHeight,
  cleanupConversationWidthDrag,
  cleanupGroupResizeDrag,
  clearGroupDeleteConfirm,
  clearPostSendRefreshTimers,
  closeGroupCtxMenu,
  closeGroupMenu,
  closeNativeBaseUiMenu,
  computeConversationAvailBounds,
  ensureConversationWidthResizers,
  ensureWebContextMenuMode,
  extractRowConversationInfo,
  findActiveConversationColumn,
  findActiveNativeMenus,
  findConversationSidebarRow,
  formatConversationWidthLabel,
  isActiveComposerBusy,
  isConversationGrouped,
  isGroupDescendant,
  markAutoUnpinned,
  markConversationSendCanceled,
  markConversationSendStarted,
  refreshOpenNativeMenuFolders,
  refreshTrajectoryMetadata,
  renderGroupMenuContent,
  resolveNativeMenuConversation,
  restorePinConversation,
  schedulePostSendTrajectoryRefreshes,
  sendGroupAction,
  startGroupConversationRename,
  syncConvWidthLocalCache,
  syncNativeConversationMenus,
  syncNativeSettingsModal,
  unmarkAutoUnpinned,
  unpinConversationIfPinned,
} from './sidebar-data.js';
import {
  activateConversationPointerDrag,
  cleanupConversationPointerDrag,
  ensureSidebarGroupsPanel,
  renderSidebarGroupsPanel,
  saveSidebarTab,
  startConversationPointerDrag,
  updateConversationDragTarget,
} from './sidebar-groups-ui.js';
import {
  evaluateConversationLiveTurnContext,
  findTurnRows,
  hasActiveConversationAsyncWork,
  renderRunningThinkingHelper,
  renderTurnUsageLines,
  resetThinkingTranslateState,
  sanitizeClientThinkingSource,
  saveClientThinkingSourcePref,
  scheduleHideTurnTooltip,
  stopLiveTurnTimer,
  syncThinkingHelperDomContent,
  triggerLatestThinkingTranslate,
} from './turns-thinking.js';
import {
  cancelActiveScrollRestore,
  cleanupSlimScroll,
  ensureTooltipEl,
  extractCascadeId,
  findSidebarRoot,
  isWorkbenchUiReady,
  sendUiPrefsAction,
  sendWindowAction,
} from './ui-helpers.js';
import {
  cleanupUsageStatsDrag,
  closeUsageStatsModal,
  hideQuotaCapTooltip,
  renderUsageStatsModal,
} from './usage-stats.js';

const MAX_CONV_SCROLL_MEMORY = 100;
const SCROLL_AT_BOTTOM_EPSILON_PX = 48;
const SCROLL_MOUNT_WAIT_MS = 300;
const SCROLL_PAGINATED_SLICE_WAIT_MS = 1_500;

function findReactFiberOnNode(node) {
  if (!node || typeof node !== 'object') return null;
  try {
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].startsWith('__reactFiber$')) {
        return node[keys[i]] || null;
      }
    }
  } catch {}
  return null;
}

function getViewportFiberOwnerCid(viewport) {
  let f = findReactFiberOnNode(viewport);
  let guard = 0;
  while (f && guard++ < 12) {
    const props = f.memoizedProps;
    const raw = props?.conversationId || props?.cascadeId || '';
    if (typeof raw === 'string' && /^[0-9a-f-]{36}$/i.test(raw.trim())) {
      return raw.trim().toLowerCase();
    }
    f = f.return;
  }
  return '';
}

function getMaxMountedStepIndex(viewport) {
  if (!viewport || typeof viewport.querySelectorAll !== 'function') return -1;
  const steps = viewport.querySelectorAll('[data-step-index]');
  let maxNum = -1;
  for (let i = 0; i < steps.length; i++) {
    const raw = String(steps[i].getAttribute('data-step-index') || '').trim();
    if (/^\d+$/.test(raw)) {
      const n = Number.parseInt(raw, 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return maxNum;
}

function getConversationStepWatermark(viewport) {
  const maxDom = getMaxMountedStepIndex(viewport);
  let f = findReactFiberOnNode(viewport);
  let guard = 0;
  while (f && guard++ < 12) {
    const total = Number(f.memoizedProps?.trajectorySlice?.totalStepsLength);
    if (Number.isFinite(total) && total > 0) {
      return Math.max(maxDom, total);
    }
    f = f.return;
  }
  return maxDom;
}

function getPaginationHandle(viewport) {
  const root = findReactFiberOnNode(viewport);
  if (!root) return null;
  try {
    const stack = [root.child];
    let visited = 0;
    while (stack.length > 0 && visited++ < 36) {
      const node = stack.pop();
      if (!node) continue;
      const pRef = node.memoizedProps?.paginationRef;
      const cur = pRef && typeof pRef === 'object' ? pRef.current : null;
      if (cur && typeof cur.navigateTo === 'function') {
        return cur;
      }
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
  } catch {}
  return null;
}

function countTurnsPayloadSummary(payload, cidLower) {
  if (!payload || !cidLower) return { matches: false, turnCount: 0, totalCalls: 0 };
  if (String(payload.cascadeId || '').trim().toLowerCase() !== cidLower) {
    return { matches: false, turnCount: 0, totalCalls: 0 };
  }
  const turns = Array.isArray(payload.turns) ? payload.turns : [];
  let totalCalls = 0;
  for (let i = 0; i < turns.length; i++) {
    totalCalls += Number(turns[i]?.calls || 0);
  }
  return { matches: true, turnCount: turns.length, totalCalls };
}

function isConversationUnreadNow(cidLower, saved = null) {
  if (!cidLower) return false;
  const row = findConversationSidebarRow(cidLower);
  if (row) {
    return Boolean(row.querySelector?.('[data-testid="status-unread-dot"]'));
  }
  const grpPanel = document.getElementById('aq-conv-groups');
  if (grpPanel) {
    const grpItems = grpPanel.querySelectorAll('[data-aq-grp-open]');
    let matchedGrpItem = false;
    for (let i = 0; i < grpItems.length; i++) {
      const it = grpItems[i];
      if (String(it.getAttribute('data-aq-grp-open') || '').trim().toLowerCase() !== cidLower) {
        continue;
      }
      matchedGrpItem = true;
      if (it.getAttribute('data-aq-status') === 'unread') {
        return true;
      }
    }
    if (matchedGrpItem) {
      return false;
    }
  }
  const leftAtMs = Number(saved?.leftAt) || 0;
  const meta = state.trajMetaById[cidLower];
  if (meta) {
    if (meta.markedAsUnread) return true;
    if (leftAtMs > 0 && !meta.killed && !meta.running && !meta.subagentRunning) {
      const baselineMs = Math.max(leftAtMs, Number(meta.lastUserViewMs) || 0);
      if (meta.lastModifiedMs > 0 && meta.lastModifiedMs > baselineMs + 500) {
        return true;
      }
    }
  }
  return false;
}

function hasTurnsPayloadAdvanced(payload, cidLower, saved) {
  if (!payload || !cidLower || !saved) return false;
  if (String(payload.cascadeId || '').trim().toLowerCase() !== cidLower) return false;
  const turns = Array.isArray(payload.turns) ? payload.turns : [];
  if (turns.length === 0) return false;
  const lastTurn = turns[turns.length - 1] || {};
  const leftAt = Number(saved.leftAt) || 0;
  if (leftAt > 0 && Number(lastTurn.startTsMs) > leftAt + 500) {
    return true;
  }
  if (saved.turnCount > 0 && turns.length > saved.turnCount) {
    return true;
  }
  if (saved.totalCalls > 0) {
    let totalCalls = 0;
    for (let i = 0; i < turns.length; i++) {
      totalCalls += Number(turns[i]?.calls || 0);
    }
    if (totalCalls > saved.totalCalls) {
      return true;
    }
  }
  return false;
}

function findConversationScrollViewport(viewEl) {
  const root =
    viewEl ||
    document.querySelector('[data-testid="conversation-view"][data-cascade-id]') ||
    document.querySelector('[data-testid="conversation-view"]');
  if (!root) return { viewEl: null, viewport: null, cidLower: '' };
  const viewport = root.querySelector('[data-testid="autoscroll-viewport"]');
  const attrCid = root.getAttribute('data-cascade-id')?.trim() || '';
  let cidLower = /^[0-9a-f-]{36}$/i.test(attrCid) ? attrCid.toLowerCase() : '';
  if (!cidLower && viewport) {
    cidLower = getViewportFiberOwnerCid(viewport);
  }
  if (!cidLower && viewport?.__aqCid) {
    cidLower = viewport.__aqCid;
  }
  if (!cidLower) {
    const urlCid = extractCascadeId();
    cidLower = /^[0-9a-f-]{36}$/i.test(urlCid) ? urlCid.toLowerCase() : '';
  }
  return { viewEl: root, viewport, cidLower };
}

function isConversationCurrentlyRunning(cidLower) {
  if (!cidLower) return false;
  const meta = state.trajMetaById[cidLower];
  if (
    meta &&
    !meta.killed &&
    (meta.running || meta.waiting || meta.subagentRunning || meta.subagentWaiting)
  ) {
    return true;
  }
  const opt = state.optimisticRunningById.get(cidLower);
  if (opt && Date.now() < opt.until) return true;
  if (extractCascadeId().toLowerCase() === cidLower && isActiveComposerBusy()) return true;
  const row = findConversationSidebarRow(cidLower);
  if (
    row?.querySelector?.(
      '[data-testid="status-loading-spinner"], [data-testid="status-task-running"], [data-testid="attention-dot"]'
    )
  ) {
    return true;
  }
  return false;
}

function didSavedConversationAdvance(cidLower, saved, viewport = null) {
  if (!cidLower || !saved) return false;
  const row = findConversationSidebarRow(cidLower);
  if (
    row &&
    !saved.wasRunning &&
    row.querySelector('[data-testid="status-loading-spinner"], [data-testid="status-task-running"], [data-testid="attention-dot"]')
  ) {
    return true;
  }
  const meta = state.trajMetaById[cidLower];
  if (meta && !saved.wasRunning && !meta.killed && (meta.running || meta.waiting || meta.subagentRunning || meta.subagentWaiting)) {
    return true;
  }
  if (typeof saved.stepWatermark === 'number' && saved.stepWatermark >= 0 && viewport) {
    const curWatermark = getConversationStepWatermark(viewport);
    if (curWatermark > saved.stepWatermark) {
      return true;
    }
  }
  if (hasTurnsPayloadAdvanced(state.turnsPayload, cidLower, saved)) {
    return true;
  }
  return false;
}

function persistConvScrollMemoryNow() {
  if (state.convScrollPersistTimer) {
    clearTimeout(state.convScrollPersistTimer);
    state.convScrollPersistTimer = null;
  }
  if (state.convScrollIdleDirty) {
    state.convScrollIdleDirty = false;
    try {
      const { viewport, cidLower } = findConversationScrollViewport(null);
      if (
        cidLower &&
        viewport?.isConnected &&
        viewport.__aqReadyToRecord &&
        viewport.__aqCid === cidLower &&
        state.activeScrollRestore?.viewport !== viewport
      ) {
        recordConversationScrollState(cidLower, viewport, { skipPersistSchedule: true });
      }
    } catch {}
  }
  try {
    if (typeof sessionStorage === 'undefined') return;
    const entries = [...state.convScrollMemory.entries()].slice(-MAX_CONV_SCROLL_MEMORY);
    sessionStorage.setItem('aq_conv_scroll_v5', JSON.stringify(entries));
  } catch {}
}

function schedulePersistConvScrollMemory() {
  if (state.convScrollPersistTimer || state.disposed) return;
  state.convScrollPersistTimer = setTimeout(() => {
    state.convScrollPersistTimer = null;
    if (!state.disposed) persistConvScrollMemoryNow();
  }, 250);
}

function scheduleScrollIdlePersist() {
  if (state.disposed) return;
  state.convScrollIdleDirty = true;
  if (state.convScrollPersistTimer) {
    clearTimeout(state.convScrollPersistTimer);
  }
  state.convScrollPersistTimer = setTimeout(() => {
    state.convScrollPersistTimer = null;
    if (!state.disposed) persistConvScrollMemoryNow();
  }, 200);
}

function setConvScrollMemoryEntry(cidLower, entry, { skipPersistSchedule = false } = {}) {
  if (!cidLower || !entry) return;
  if (state.convScrollMemory.has(cidLower)) {
    state.convScrollMemory.delete(cidLower);
  }
  state.convScrollMemory.set(cidLower, entry);
  while (state.convScrollMemory.size > MAX_CONV_SCROLL_MEMORY) {
    const oldestKey = state.convScrollMemory.keys().next().value;
    if (!oldestKey) break;
    state.convScrollMemory.delete(oldestKey);
  }
  if (!skipPersistSchedule) {
    schedulePersistConvScrollMemory();
  }
}

function getAutoScrollHandle(viewport) {
  let f = findReactFiberOnNode(viewport);
  let guard = 0;
  while (f && guard++ < 10) {
    const handle = f.ref && typeof f.ref === 'object' ? f.ref.current : null;
    if (
      handle &&
      typeof handle.stopAutoScroll === 'function' &&
      typeof handle.forceScrollToBottom === 'function'
    ) {
      return handle;
    }
    f = f.return;
  }
  return null;
}

function stopNativeAutoScroll(viewport) {
  if (!viewport) return;
  const handle = getAutoScrollHandle(viewport);
  try {
    handle?.stopAutoScroll?.();
  } catch {}
  try {
    if (viewport.style) viewport.style.overflowAnchor = 'auto';
  } catch {}
}

function forceNativeScrollToBottom(viewport) {
  if (!viewport) return;
  const handle = getAutoScrollHandle(viewport);
  try {
    handle?.forceScrollToBottom?.();
  } catch {}
  const maxScroll = Math.max(
    0,
    (Number(viewport.scrollHeight) || 0) - (Number(viewport.clientHeight) || 0)
  );
  viewport.scrollTop = maxScroll;
}

function findAutoScrollSpacerResetFn(viewport) {
  const vpFiber = findReactFiberOnNode(viewport);
  const autoFiber = vpFiber?.return?.return || null;
  let h = autoFiber?.memoizedState || null;
  let guard = 0;
  while (h && guard++ < 32) {
    const m1 = h.memoizedState;
    const m2 = h.next?.memoizedState;
    const m3 = h.next?.next?.memoizedState;
    if (
      m1 &&
      typeof m1 === 'object' &&
      typeof m1.current === 'function' &&
      m1.current.length === 0 &&
      m2 &&
      typeof m2 === 'object' &&
      typeof m2.current === 'function' &&
      m2.current.length === 0 &&
      m3 &&
      typeof m3 === 'object' &&
      typeof m3.current === 'function' &&
      m3.current.length === 1
    ) {
      return m2.current;
    }
    h = h.next;
  }
  return null;
}

function healStaleAutoScrollMinHeight(targetViewport = null) {
  const viewport = targetViewport || findConversationScrollViewport(null).viewport;
  if (!viewport || !viewport.isConnected) return;
  const contentDiv = viewport.firstElementChild?.firstElementChild || null;
  const rawMinH = contentDiv?.style?.minHeight || '';
  if (!rawMinH || !rawMinH.endsWith('px')) return;

  const lockedMinH = Number.parseFloat(rawMinH);
  if (!Number.isFinite(lockedMinH) || lockedMinH <= 0) return;
  const clientH = Number(viewport.clientHeight) || 0;
  if (clientH <= 0 || lockedMinH <= clientH + 120) return;

  let naturalH = 0;
  const kids = contentDiv.children;
  for (let i = 0; i < kids.length; i++) {
    naturalH += Number(kids[i].offsetHeight) || 0;
  }
  if (lockedMinH <= naturalH + clientH + 80) return;

  const resetFn = findAutoScrollSpacerResetFn(viewport);
  if (resetFn) {
    try {
      resetFn();
    } catch {}
  }
  if (contentDiv.style.minHeight) {
    contentDiv.style.minHeight = '';
  }
}

function isViewportVisuallyAtBottom(viewport, scrollTop, maxScroll) {
  const latestEl = viewport?.querySelector?.('[data-turn-content="latest"]');
  if (latestEl && typeof latestEl.getBoundingClientRect === 'function') {
    const vpRect = viewport.getBoundingClientRect();
    const lRect = latestEl.getBoundingClientRect();
    if (vpRect.height > 0 && lRect.height > 0) {
      return lRect.bottom - vpRect.bottom <= SCROLL_AT_BOTTOM_EPSILON_PX;
    }
  }
  if (viewport?.querySelector?.('[data-testid="detached-window-spacer"]')) {
    return false;
  }
  return maxScroll - scrollTop <= SCROLL_AT_BOTTOM_EPSILON_PX;
}

function isViewportNativeParked(viewport, scrollTop, maxScroll) {
  if (!viewport) return false;
  if (isViewportVisuallyAtBottom(viewport, scrollTop, maxScroll)) {
    return false;
  }
  const host = viewport.closest?.('[data-autoscroll-overlay-host]') || null;
  const jumpBtn = host?.querySelector?.(':scope > button') || null;
  if (jumpBtn && jumpBtn.getAttribute('aria-hidden') !== 'true') {
    return true;
  }
  if (viewport.style?.overflowAnchor === 'auto') {
    return true;
  }
  if (viewport.querySelector?.('[data-testid="detached-window-spacer"]')) {
    return true;
  }
  return false;
}

const MIN_PAGINATED_SAFE_TOP_PX = 32;

function captureViewportStepAnchor(viewport) {
  if (
    !viewport ||
    typeof viewport.querySelectorAll !== 'function' ||
    typeof viewport.getBoundingClientRect !== 'function'
  ) {
    return null;
  }
  const steps = viewport.querySelectorAll('[data-step-index]');
  if (!steps || steps.length === 0) return null;
  const vpRect = viewport.getBoundingClientRect();
  if (vpRect.height <= 0) return null;
  let chosen = null;
  let chosenRect = null;
  for (let i = 0; i < steps.length; i++) {
    const el = steps[i];
    const r = el.getBoundingClientRect();
    if (r.height <= 0) continue;
    if (r.bottom > vpRect.top + 4) {
      chosen = el;
      chosenRect = r;
      break;
    }
  }
  if (!chosen) {
    chosen = steps[steps.length - 1];
    chosenRect = chosen.getBoundingClientRect();
    if (chosenRect.height <= 0) return null;
  }
  const rawIdx = chosen.getAttribute('data-step-index');
  if (rawIdx === null || rawIdx === '') return null;
  return {
    anchorStepIndex: String(rawIdx),
    anchorOffset: Math.round(chosenRect.top - vpRect.top),
  };
}

function recordConversationScrollState(cidLower, viewport, { skipPersistSchedule = false } = {}) {
  if (!cidLower || !viewport || !viewport.isConnected) return;
  const scrollTop = Math.max(0, Number(viewport.scrollTop) || 0);
  const scrollHeight = Math.max(0, Number(viewport.scrollHeight) || 0);
  const clientHeight = Math.max(0, Number(viewport.clientHeight) || 0);
  if (clientHeight <= 0 && scrollHeight <= 0) return;
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  const userScrolled = isViewportNativeParked(viewport, scrollTop, maxScroll);
  const atBottom = !userScrolled;
  const anchor = userScrolled ? captureViewportStepAnchor(viewport) : null;
  const prev = state.convScrollMemory.get(cidLower) || null;
  const summary = countTurnsPayloadSummary(state.turnsPayload, cidLower);
  const wm = getConversationStepWatermark(viewport);
  setConvScrollMemoryEntry(
    cidLower,
    {
      scrollTop: userScrolled ? Math.round(scrollTop) : Math.round(maxScroll),
      maxScroll: Math.round(maxScroll),
      atBottom,
      userScrolled,
      anchorStepIndex: anchor ? anchor.anchorStepIndex : '',
      anchorOffset: anchor ? anchor.anchorOffset : 0,
      stepWatermark: wm >= 0 ? wm : (prev?.stepWatermark ?? -1),
      leftAt: Date.now(),
      turnCount: summary.matches ? summary.turnCount : (prev?.turnCount || 0),
      totalCalls: summary.matches ? summary.totalCalls : (prev?.totalCalls || 0),
      wasRunning: isConversationCurrentlyRunning(cidLower),
    },
    { skipPersistSchedule }
  );
}

function refreshSavedConversationReplyMarkers(cidLower) {
  if (!cidLower) return;
  const prev = state.convScrollMemory.get(cidLower);
  if (!prev) return;
  const summary = countTurnsPayloadSummary(state.turnsPayload, cidLower);
  const turnCount = summary.matches ? summary.turnCount : (prev.turnCount || 0);
  const totalCalls = summary.matches ? summary.totalCalls : (prev.totalCalls || 0);
  const { viewport, cidLower: vpCid } = findConversationScrollViewport(null);
  const curWm = viewport && vpCid === cidLower ? getConversationStepWatermark(viewport) : -1;
  const stepWatermark = curWm >= 0 ? curWm : (prev.stepWatermark ?? -1);
  const wasRunning = isConversationCurrentlyRunning(cidLower);
  if (
    turnCount !== prev.turnCount ||
    totalCalls !== (prev.totalCalls || 0) ||
    stepWatermark !== (prev.stepWatermark ?? -1) ||
    wasRunning !== prev.wasRunning
  ) {
    setConvScrollMemoryEntry(cidLower, {
      ...prev,
      turnCount,
      totalCalls,
      stepWatermark,
      wasRunning,
      leftAt: Date.now(),
    });
  }
}

function snapshotActiveConversationScrollBeforeLeave() {
  state.convScrollIdleDirty = false;
  const { viewport, cidLower } = findConversationScrollViewport(null);
  if (!cidLower) return;
  if (
    viewport &&
    viewport.isConnected &&
    viewport.__aqReadyToRecord &&
    viewport.__aqCid === cidLower &&
    state.activeScrollRestore?.viewport !== viewport
  ) {
    recordConversationScrollState(cidLower, viewport);
  } else {
    refreshSavedConversationReplyMarkers(cidLower);
  }
}

function resolveSavedScrollTarget(viewport, saved, currentMaxScroll) {
  const savedMax = Math.max(0, Number(saved?.maxScroll) || 0);
  const savedTop = Math.max(0, Number(saved?.scrollTop) || 0);
  const isPaginatedSlice = savedMax > 0 && currentMaxScroll + 400 < savedMax;
  const anchorIdx = String(saved?.anchorStepIndex || '').trim();
  const anchorNum = /^\d+$/.test(anchorIdx) ? Number.parseInt(anchorIdx, 10) : NaN;
  if (anchorIdx && typeof viewport?.querySelectorAll === 'function') {
    const steps = viewport.querySelectorAll('[data-step-index]');
    if (steps && steps.length > 0) {
      let matchEl = null;
      let exactMatched = false;
      let minStepNum = Infinity;
      let maxStepNum = -Infinity;
      let nearestAfterEl = null;
      let nearestAfterNum = Infinity;
      for (let i = 0; i < steps.length; i++) {
        const el = steps[i];
        const raw = String(el.getAttribute('data-step-index') || '').trim();
        if (raw === anchorIdx && !matchEl) {
          matchEl = el;
          exactMatched = true;
        }
        if (/^\d+$/.test(raw)) {
          const n = Number.parseInt(raw, 10);
          if (n < minStepNum) minStepNum = n;
          if (n > maxStepNum) maxStepNum = n;
          if (Number.isFinite(anchorNum) && n >= anchorNum && n < nearestAfterNum) {
            nearestAfterNum = n;
            nearestAfterEl = el;
          }
        }
      }
      if (!matchEl) {
        if (Number.isFinite(anchorNum) && Number.isFinite(minStepNum)) {
          if (anchorNum < minStepNum) {
            return {
              mode: 'need-older-slice',
              targetStep: anchorNum,
              scrollTop: currentMaxScroll,
            };
          }
          if (anchorNum > maxStepNum) {
            return { mode: 'pending', scrollTop: currentMaxScroll };
          }
          if (nearestAfterEl) {
            matchEl = nearestAfterEl;
          }
        }
        if (!matchEl) {
          return { mode: 'abandon-bottom', scrollTop: currentMaxScroll };
        }
      }
      const vpRect = viewport.getBoundingClientRect();
      const mRect = matchEl.getBoundingClientRect();
      if (vpRect.height <= 0 || mRect.height <= 0) {
        return { mode: 'pending', scrollTop: currentMaxScroll };
      }
      const curTop = Math.max(0, Number(viewport.scrollTop) || 0);
      const stepTopInScroll = mRect.top - vpRect.top + curTop;
      const effectiveOffset = exactMatched ? Number(saved?.anchorOffset) || 0 : 16;
      const rawTarget = Math.round(stepTopInScroll - effectiveOffset);
      const minTop = isPaginatedSlice ? Math.min(currentMaxScroll, MIN_PAGINATED_SAFE_TOP_PX) : 0;
      return {
        mode: 'restore',
        scrollTop: Math.max(minTop, Math.min(currentMaxScroll, rawTarget)),
      };
    }
    return { mode: 'pending', scrollTop: currentMaxScroll };
  }
  if (isPaginatedSlice) {
    return { mode: 'abandon-bottom', scrollTop: currentMaxScroll };
  }
  return { mode: 'restore', scrollTop: Math.min(currentMaxScroll, Math.round(savedTop)) };
}

function computeUnreadUserMessageTarget(viewport, viewEl, currentMaxScroll, clientH) {
  const scope = viewEl || viewport;
  const userEls = scope?.querySelectorAll
    ? scope.querySelectorAll('[data-testid="user-message"]')
    : null;
  if (!userEls || userEls.length === 0) return null;
  const targetEl = userEls[userEls.length - 1];
  if (!targetEl) return null;
  const vpRect = viewport.getBoundingClientRect();
  const uRect = targetEl.getBoundingClientRect();
  if (uRect.height <= 0 || vpRect.height <= 0) return null;
  const curTop = Math.max(0, Number(viewport.scrollTop) || 0);
  const userTopInScroll = uRect.top - vpRect.top + curTop;
  let rawDesiredTop;
  if (clientH > 0 && uRect.height > clientH * 0.6) {
    rawDesiredTop = userTopInScroll + uRect.height - Math.round(clientH * 0.35);
  } else {
    rawDesiredTop = userTopInScroll - 16;
  }
  const desiredTop = Math.max(0, Math.round(rawDesiredTop));
  return {
    scrollTop: Math.min(currentMaxScroll, desiredTop),
    overflowsBottom: currentMaxScroll > desiredTop + 2,
  };
}

function scheduleScrollRestoreSettlePass(restore) {
  if (!restore || restore.settleRaf || state.activeScrollRestore !== restore) return;
  restore.settleRaf = requestAnimationFrame(() => {
    restore.settleRaf = 0;
    if (state.activeScrollRestore !== restore) return;
    applyPendingScrollRestore(true);
  });
}

function finalizeScrollRestore(restore) {
  if (!restore || state.activeScrollRestore !== restore) return;
  const { cidLower, viewport, applied } = restore;
  cancelActiveScrollRestore({ markReady: true });
  if (!viewport?.isConnected) return;
  if (applied) {
    recordConversationScrollState(cidLower, viewport);
  } else {
    refreshSavedConversationReplyMarkers(cidLower);
  }
}

function applyPendingScrollRestore(fromSettleRaf = false) {
  const r = state.activeScrollRestore;
  if (!r) return;
  const vp = r.viewport;
  const { cidLower: vpOwnerCid } = findConversationScrollViewport(r.viewEl);
  if (!vp || !vp.isConnected || vpOwnerCid !== r.cidLower) {
    cancelActiveScrollRestore({ markReady: false });
    return;
  }
  const clientH = Number(vp.clientHeight) || 0;
  const scrollH = Number(vp.scrollHeight) || 0;
  if (clientH <= 0 && scrollH <= 0) return;
  const currentMaxScroll = Math.max(0, scrollH - clientH);

  if (r.mode === 'user-prompt') {
    const target = computeUnreadUserMessageTarget(vp, r.viewEl, currentMaxScroll, clientH);
    if (target === null) {
      return;
    }
    r.applied = true;
    if (target.overflowsBottom) {
      stopNativeAutoScroll(vp);
    }
    if (Math.abs((Number(vp.scrollTop) || 0) - target.scrollTop) >= 1) {
      vp.scrollTop = target.scrollTop;
    }
    if (target.overflowsBottom) {
      stopNativeAutoScroll(vp);
    }
    if (fromSettleRaf) {
      finalizeScrollRestore(r);
    } else {
      scheduleScrollRestoreSettlePass(r);
    }
    return;
  }

  if (didSavedConversationAdvance(r.cidLower, r.saved, vp)) {
    forceNativeScrollToBottom(vp);
    cancelActiveScrollRestore({ markReady: true });
    recordConversationScrollState(r.cidLower, vp);
    return;
  }

  const resolved = resolveSavedScrollTarget(vp, r.saved, currentMaxScroll);
  if (resolved.mode === 'pending') {
    return;
  }
  if (resolved.mode === 'need-older-slice') {
    if (!r.requestedOlderSlice) {
      const pag = getPaginationHandle(vp);
      if (pag) {
        r.requestedOlderSlice = true;
        stopNativeAutoScroll(vp);
        if (r.timer) clearTimeout(r.timer);
        r.timer = setTimeout(() => {
          if (state.activeScrollRestore === r) {
            applyPendingScrollRestore(true);
            if (state.activeScrollRestore === r) {
              finalizeScrollRestore(r);
            }
          }
        }, SCROLL_PAGINATED_SLICE_WAIT_MS);
        try {
          void pag.navigateTo(resolved.targetStep);
        } catch {}
        return;
      }
    } else {
      return;
    }
    // Fallback if pagination handle unavailable
    forceNativeScrollToBottom(vp);
    cancelActiveScrollRestore({ markReady: true });
    recordConversationScrollState(r.cidLower, vp);
    return;
  }
  if (resolved.mode === 'abandon-bottom') {
    forceNativeScrollToBottom(vp);
    cancelActiveScrollRestore({ markReady: true });
    recordConversationScrollState(r.cidLower, vp);
    return;
  }

  r.applied = true;
  stopNativeAutoScroll(vp);
  if (Math.abs((Number(vp.scrollTop) || 0) - resolved.scrollTop) >= 1) {
    vp.scrollTop = resolved.scrollTop;
  }
  stopNativeAutoScroll(vp);
  if (fromSettleRaf) {
    finalizeScrollRestore(r);
  } else {
    scheduleScrollRestoreSettlePass(r);
  }
}

function syncConversationViewportScroll() {
  const urlCidRaw = extractCascadeId();
  if (urlCidRaw !== state.cascadeId) {
    syncCascadeRoute();
    return;
  }

  const { viewEl, viewport, cidLower } = findConversationScrollViewport(null);
  if (!viewport || !cidLower) {
    if (!state.initialViewportBootstrapped && !urlCidRaw) {
      state.initialViewportBootstrapped = true;
      state.mountedViewportCid = '';
    }
    return;
  }

  const urlCidLower = urlCidRaw ? urlCidRaw.toLowerCase() : '';
  if (urlCidLower && cidLower !== urlCidLower) {
    // Old conversation DOM has not yet switched to the new URL; do not touch or overwrite
    return;
  }

  // Initial script boot or hot-reload on an already-open conversation: adopt in place without scrolling
  if (!state.initialViewportBootstrapped) {
    state.initialViewportBootstrapped = true;
    state.mountedViewportCid = cidLower;
    viewport.__aqCid = cidLower;
    viewport.__aqScrollChecked = cidLower;
    viewport.__aqReadyToRecord = true;
    const existingBoot = state.convScrollMemory.get(cidLower);
    if (!existingBoot) {
      recordConversationScrollState(cidLower, viewport);
    } else {
      refreshSavedConversationReplyMarkers(cidLower);
    }
    return;
  }

  // Same conversation still mounted (or remounted on server reconnect): never yank scrollTop or wipe memory
  if (cidLower === state.mountedViewportCid) {
    if (viewport.__aqScrollChecked !== cidLower) {
      viewport.__aqCid = cidLower;
      viewport.__aqScrollChecked = cidLower;
      viewport.__aqReadyToRecord = true;
    } else if (state.activeScrollRestore?.viewport === viewport) {
      applyPendingScrollRestore(false);
    }
    return;
  }

  // Genuine cross-conversation viewport enter
  if (state.activeScrollRestore && state.activeScrollRestore.viewport !== viewport) {
    cancelActiveScrollRestore({ markReady: false });
  }
  state.mountedViewportCid = cidLower;
  viewport.__aqCid = cidLower;
  viewport.__aqScrollChecked = cidLower;

  const saved = state.convScrollMemory.get(cidLower) || null;
  const isUnread = Boolean(state.unreadOnEnterByCid.get(cidLower));
  state.unreadOnEnterByCid.delete(cidLower);

  const restoreMode = isUnread
    ? 'user-prompt'
    : saved && saved.userScrolled && !saved.atBottom && !didSavedConversationAdvance(cidLower, saved, viewport)
      ? 'saved'
      : '';

  if (!restoreMode) {
    viewport.__aqReadyToRecord = true;
    recordConversationScrollState(cidLower, viewport);
    return;
  }

  // Lock recording while restore runs so initial mount bottom-scroll never overwrites saved entry
  viewport.__aqReadyToRecord = false;
  const restore = {
    cidLower,
    viewport,
    viewEl,
    mode: restoreMode,
    saved: saved ? { ...saved } : null,
    applied: false,
    requestedOlderSlice: false,
    userInteracted: false,
    settleRaf: 0,
    timer: null,
  };
  restore.timer = setTimeout(() => {
    if (state.activeScrollRestore === restore) {
      applyPendingScrollRestore(true);
      if (state.activeScrollRestore === restore) {
        finalizeScrollRestore(restore);
      }
    }
  }, SCROLL_MOUNT_WAIT_MS);

  state.activeScrollRestore = restore;
  applyPendingScrollRestore(false);
}

function syncCascadeRoute() {
  const cid = extractCascadeId();
  if (!state.initialRouteSynced) {
    state.initialRouteSynced = true;
    state.cascadeId = cid;
    state.routeEnterUnread = null;
    if (cid) {
      const cidLower = cid.toLowerCase();
      state.localViewedAtById[cidLower] = Date.now();
      callDaemon('turns', { cascadeId: cid });
    }
    syncConversationViewportScroll();
    return Boolean(cid);
  }
  if (cid !== state.cascadeId) {
    const prevCid = state.cascadeId;
    cancelActiveScrollRestore({ markReady: false });
    state.mountedViewportCid = '';
    if (prevCid) {
      const prevLower = prevCid.toLowerCase();
      // Freeze outgoing viewport so unmount layout cleanup cannot overwrite saved scroll memory
      const { viewport: outVp } = findConversationScrollViewport(null);
      if (outVp && outVp.__aqCid === prevLower) {
        outVp.__aqReadyToRecord = false;
      }
      const leaveNow = Date.now();
      state.localViewedAtById[prevLower] = leaveNow;
      const prevMeta = state.trajMetaById[prevLower];
      if (prevMeta && !prevMeta.markedAsUnread) {
        prevMeta.lastUserViewMs = Math.max(
          prevMeta.lastUserViewMs || 0,
          prevMeta.lastModifiedMs || 0,
          leaveNow
        );
      }
      refreshSavedConversationReplyMarkers(prevLower);
    }
    state.unreadOnEnterByCid.clear();
    if (cid) {
      const incomingLower = cid.toLowerCase();
      const preclick =
        state.routeEnterUnread &&
        state.routeEnterUnread.cidLower === incomingLower &&
        Date.now() - state.routeEnterUnread.at < 1_500
          ? state.routeEnterUnread
          : null;
      const savedIncoming = state.convScrollMemory.get(incomingLower) || null;
      const incomingUnread =
        Boolean(preclick?.isUnread) || isConversationUnreadNow(incomingLower, savedIncoming);
      state.routeEnterUnread = null;
      state.unreadOnEnterByCid.set(incomingLower, incomingUnread);
    } else {
      state.routeEnterUnread = null;
    }
    state.cascadeId = cid;
    stopLiveTurnTimer();
    if (!cid) {
      state.turnsPayload = null;
    } else {
      const cidLower = cid.toLowerCase();
      const now = Date.now();
      state.localViewedAtById[cidLower] = now;
      const meta = state.trajMetaById[cidLower];
      if (meta) {
        meta.lastUserViewMs = Math.max(meta.lastUserViewMs || 0, meta.lastModifiedMs || 0, now);
        meta.markedAsUnread = false;
      }
      callDaemon('turns', { cascadeId: cid });
      if (
        state.pendingNewChatSendAt > 0 &&
        now - state.pendingNewChatSendAt < 4_000 &&
        (!meta || isActiveComposerBusy())
      ) {
        markConversationSendStarted(cid);
      }
    }
    syncConversationViewportScroll();
    return true;
  }
  return false;
}

const renderAllRafCallback = () => {
  state.renderRaf = 0;
  if (state.disposed || window.__aq_active_token !== INSTANCE_TOKEN) return;
  const dirty = state.renderDirty;
  let runChip = dirty.chip;
  let runSidebar = dirty.sidebar;
  let runTurns = dirty.turns;
  let runMenus = dirty.menus;
  let runI18n = dirty.i18n;
  let runI18nSidebar = dirty.i18nSidebar;
  dirty.chip = false;
  dirty.sidebar = false;
  dirty.turns = false;
  dirty.menus = false;
  dirty.i18n = false;
  dirty.i18nSidebar = false;

  ensureWebContextMenuMode();
  if (syncCascadeRoute()) {
    runChip = true;
    runSidebar = true;
    runTurns = true;
    runI18n = true;
    runI18nSidebar = true;
  }
  if (runChip) {
    ensureQuotaChip();
    ensureConversationWidthResizers();
  }
  if (runSidebar) {
    ensureSidebarGroupsPanel();
  }
  if (runTurns || runChip) {
    const sharedCid = extractCascadeId();
    const ts = state.thinkingTranslate;
    const needTurnRows =
      runTurns ||
      Boolean(
        ts.open ||
          ts.btnEl ||
          ts.hostEl ||
          isActiveComposerBusy() ||
          (sharedCid && hasActiveConversationAsyncWork(sharedCid.toLowerCase()))
      );
    const sharedTurnEls = needTurnRows ? findTurnRows() : [];
    const sharedLiveCtx = needTurnRows
      ? evaluateConversationLiveTurnContext(sharedCid, sharedTurnEls)
      : null;
    if (runTurns) {
      renderTurnUsageLines(sharedCid, sharedTurnEls, sharedLiveCtx);
    }
    if (needTurnRows) {
      renderRunningThinkingHelper(sharedCid, sharedTurnEls, sharedLiveCtx);
    }
    healStaleAutoScrollMinHeight();
    syncConversationViewportScroll();
  }
  if (runMenus) {
    syncNativeConversationMenus();
    syncNativeSettingsModal();
    ensureMentionProvidersPatched();
    syncTitlebarDetachButton();
  }
  if (runI18n) {
    applyUiTranslations({ includeSidebar: runI18nSidebar || runSidebar });
    if (!runMenus) {
      syncNativeSettingsModal();
    }
  }
};


function scheduleRenderAll() {
  scheduleRender(null);
}

function checkRoute() {
  if (state.disposed) return;
  ensureMentionProvidersPatched();
  const curPath = String(window.location?.pathname || '');
  const pathChanged = curPath !== state.lastPathname;
  if (pathChanged) {
    state.lastPathname = curPath;
  }
  const routeChanged = syncCascadeRoute();
  if (
    routeChanged ||
    pathChanged ||
    (!document.hidden && (!document.getElementById('aq-quota-chip') || !document.getElementById('aq-conv-groups')))
  ) {
    scheduleRenderAll();
  } else if (!document.hidden) {
    syncTitlebarDetachButton();
  }
}

export function startLifecycle() {
  renderAllRafCallback.__aqToken = INSTANCE_TOKEN;
  registerRenderCallback(renderAllRafCallback);
  // 注册守护进程推送主题处理函数
  onDaemonTopic('turns', (payload) => {
    try {
      if (state.disposed) return;
      const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
      const sameChat = Boolean(cid && cid === state.lastTurnsCid);
      let nextPayload = payload;
      if (
        payload?.mode === 'tail' &&
        sameChat &&
        Array.isArray(state.turnsPayload?.turns) &&
        Number.isInteger(payload.tailStartIndex) &&
        payload.tailStartIndex >= 0 &&
        payload.tailStartIndex <= state.turnsPayload.turns.length
      ) {
        const tailTurns = Array.isArray(payload.turns) ? payload.turns : [];
        nextPayload = {
          ...payload,
          mode: 'full',
          turns: state.turnsPayload.turns.slice(0, payload.tailStartIndex).concat(tailTurns),
        };
      }
      const turns = Array.isArray(nextPayload?.turns) ? nextPayload.turns : [];
      let totalTokens = 0;
      let totalCalls = 0;
      for (let i = 0; i < turns.length; i++) {
        totalTokens += Number(turns[i]?.totalTokens || 0);
        totalCalls += Number(turns[i]?.calls || 0);
      }
      const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
      const lastCompleted = lastTurn ? Boolean(lastTurn.completed) : true;
      const prevCompleted = state.lastTurnCompleted;
      const prevTurnCount =
        sameChat && Array.isArray(state.turnsPayload?.turns) ? state.turnsPayload.turns.length : 0;
      const activitySig = `${cid}|${turns.length}|${totalTokens}|${totalCalls}`;
      const activityChanged = Boolean(sameChat && activitySig !== state.lastTurnActivitySig);
      state.lastTurnsCid = cid;
      state.lastTurnActivitySig = activitySig;
      state.lastTurnCompleted = lastCompleted;
      state.turnsPayload = nextPayload;
      state.turnsRenderSeq += 1;
      if (cid) {
        const cidLowerForScroll = cid.toLowerCase();
        const activeRestore = state.activeScrollRestore;
        if (activeRestore && activeRestore.cidLower === cidLowerForScroll) {
          if (
            activeRestore.mode === 'saved' &&
            hasTurnsPayloadAdvanced(nextPayload, cidLowerForScroll, activeRestore.saved)
          ) {
            const vp = activeRestore.viewport;
            cancelActiveScrollRestore({ markReady: true });
            if (vp?.isConnected) {
              forceNativeScrollToBottom(vp);
              recordConversationScrollState(cidLowerForScroll, vp);
            }
          }
        } else {
          const { viewport: curVp, cidLower: curVpCid } = findConversationScrollViewport(null);
          if (
            curVp &&
            curVpCid === cidLowerForScroll &&
            curVp.__aqScrollChecked === cidLowerForScroll &&
            curVp.__aqReadyToRecord
          ) {
            refreshSavedConversationReplyMarkers(cidLowerForScroll);
          }
        }
      }
      let newTurnAdded = false;
      if (cid && activityChanged) {
        const cidLower = cid.toLowerCase();
        const now = Date.now();
        if (prevTurnCount > 0 && turns.length > prevTurnCount) {
          newTurnAdded = true;
          state.localUserInputAtById[cidLower] = Math.max(
            state.localUserInputAtById[cidLower] || 0,
            now
          );
          schedulePostSendTrajectoryRefreshes([500]);
        }
        const meta = state.trajMetaById[cidLower];
        if (meta) {
          meta.lastModifiedMs = Math.max(meta.lastModifiedMs || 0, now);
          if (newTurnAdded) {
            meta.lastUserInputMs = Math.max(meta.lastUserInputMs || 0, now);
          }
        }
      }
      scheduleRender({ turns: true, chip: true, sidebar: newTurnAdded });
      if (sameChat && !document.hidden) {
        if (lastCompleted && (activityChanged || !prevCompleted)) {
          scheduleQuotaForceRefresh(1500);
        } else if (!lastCompleted && activityChanged) {
          if (Date.now() - state.quotaForceFetchedAt >= QUOTA_RUNNING_INTERVAL_MS) {
            scheduleQuotaForceRefresh(1500);
          }
        }
      }
    } catch {}
  });

  window.__aqGetWatchedCascadeId = function () {
    return extractCascadeId();
  };

  onDaemonTopic('liveQuota', (payload) => {
    try {
      if (!payload || !Array.isArray(payload.quotaData?.groups)) return;
      const incomingAt = Number(payload.fetchedAt) || 0;
      if (incomingAt <= 0 || incomingAt <= Number(state.quotaFetchedAt || 0)) return;
      const incomingEmail = String(payload.email || '').trim().toLowerCase();
      const myEmail = String(state.userProfile?.email || '').trim().toLowerCase();
      if (incomingEmail && myEmail && incomingEmail !== myEmail) return;
      state.quotaData = payload.quotaData;
      state.quotaFetchedAt = incomingAt;
      state.quotaError = '';
      state.quotaCompatBrokenReason = '';
      // 同步去重签名，避免接收广播的窗口再次回传 sync-quota
      const snap = buildCurrentQuotaSnapshot();
      if (snap) {
        state.lastSyncedQuotaSnapSig = `${myEmail || incomingEmail}|${JSON.stringify(snap.groups)}`;
      }
      renderQuotaChipContent();
      refreshQuotaTooltipIfVisible();
    } catch {}
  });

  onDaemonTopic('quotaSummary', (payload) => {
    try {
      state.quotaSummary = payload && typeof payload === 'object' ? payload : null;
      const tt = document.getElementById('aq-quota-tooltip');
      if (tt) tt.__aqLastHtml = '';
      refreshQuotaTooltipIfVisible();
    } catch {}
  });

  onDaemonTopic('usageStats', (payload) => {
    try {
      const us = state.usageStats;
      if (!payload || typeof payload !== 'object') return;
      if (payload.type === 'history') {
        if (payload.requestId && us.historyRequestId && payload.requestId !== us.historyRequestId) return;
        us.historyLoading = false;
        if (payload.ok) {
          us.historyData = payload.data || null;
          us.historyError = '';
        } else {
          us.historyError = String(payload.error || '加载账户历史失败');
        }
        renderUsageStatsModal();
      } else if (payload.type === 'usage') {
        if (payload.requestId && us.usageRequestId && payload.requestId !== us.usageRequestId) return;
        us.usageLoading = false;
        if (payload.ok) {
          us.usageData = payload.data || null;
          us.usageError = '';
        } else {
          us.usageError = String(payload.error || '查询时段统计失败');
        }
        renderUsageStatsModal();
      }
    } catch {}
  });

  onDaemonTopic('accounts', (payload) => {
    try {
      state.accountsMetaLoaded = true;
      if (typeof payload?.supported === 'boolean') {
        state.accountsSupported = payload.supported;
      }
      state.accountsUnsupportedReason = String(payload?.unsupportedReason || '');
      if (Array.isArray(payload?.accounts)) state.accounts = payload.accounts;
      if (payload?.batchSummary && typeof payload.batchSummary === 'object') {
        state.batchSummary = payload.batchSummary;
      }
      state.accountsBusy = Boolean(payload?.busy);
      state.accountsStatus = String(payload?.status || '');
      state.accountsError = String(payload?.error || '');

      const email = state.userProfile?.email || '';
      const planName = state.userProfile?.planName || '';
      const saveSig = email ? `${email.toLowerCase()}|${planName}` : '';
      if (state.accountsSupported && email && isWorkbenchUiReady() && state.autoSavedSignature !== saveSig) {
        state.autoSavedSignature = saveSig;
        sendAccountAction({ type: 'save', silent: true });
      } else {
        syncCurrentAccountQuotaSnapshot();
      }
      refreshQuotaTooltipIfVisible();
      void maybeExecuteBatchWakeStep();
    } catch {}
  });

  onDaemonTopic('update', (payload) => {
    try {
      state.updateInfo = payload && typeof payload === 'object' ? payload : null;
      if (
        payload?.requestId &&
        payload.requestId === state.updateRequestId &&
        payload.opening === false
      ) {
        state.updateOpening = false;
      }
      renderQuotaChipContent();
      refreshQuotaTooltipIfVisible();
    } catch {}
  });

  onDaemonTopic('keepAlive', (payload) => {
    try {
      const incomingAcct = String(payload?.accountId || '').trim();
      const knownEmail = resolveActiveAccountEmail().toLowerCase();
      if (incomingAcct === 'default' && knownEmail) {
        return;
      }
      state.keepAliveState =
        payload && typeof payload === 'object'
          ? {
              accountId: incomingAcct,
              pools: payload.pools || {},
              hiddenCascadeIds: Array.isArray(payload.hiddenCascadeIds) ? payload.hiddenCascadeIds : [],
            }
          : { accountId: '', pools: {}, hiddenCascadeIds: [] };
      state.keepAliveLoaded = true;
      syncHiddenKeepAliveState();
      scheduleKeepAliveDeadlineTimer();
      syncQuotaTooltipKeepAliveInPlace();
      void maybeRunKeepAlives();
      void maybeExecuteBatchWakeStep();
    } catch {}
  });

  onDaemonTopic('batchKeepAlive', (payload) => {
    try {
      state.batchKeepAlive = payload && typeof payload === 'object' ? payload : null;
      renderBatchWakePanel();
      refreshQuotaTooltipIfVisible();
      void maybeExecuteBatchWakeStep();
    } catch {}
  });

  onDaemonTopic('keepAliveClaim', (payload) => {
    try {
      const reqId = String(payload?.requestId || '');
      const resolver = state.keepAliveClaims.get(reqId);
      if (resolver) {
        state.keepAliveClaims.delete(reqId);
        resolver(payload);
      }
    } catch {}
  });

  onDaemonTopic('thinkingTranslate', (payload) => {
    try {
      if (state.disposed) return;
      const ts = state.thinkingTranslate;
      if (payload?.resetClientSig) {
        ts.lastUploadedClientSig = '';
      }
      const cid = String(payload?.cascadeId || '');
      const activeCid = extractCascadeId();
      if (!cid || cid !== activeCid || !ts.open) return;

      const reqId = String(payload?.requestId || '');
      if (!reqId || reqId !== ts.requestId) return;

      const turnEls = findTurnRows();
      const liveCtx = evaluateConversationLiveTurnContext(cid, turnEls);
      if (!liveCtx.running) {
        resetThinkingTranslateState();
        return;
      }

      const prevStepIdx = ts.stepIdx;
      const prevCount = ts.thinkingCount;
      ts.loading = false;
      ts.switchingSource = false;

      if (payload?.unchanged) {
        if (Number.isInteger(payload.stepIdx) && payload.stepIdx >= 0) ts.stepIdx = payload.stepIdx;
        if (Number(payload.thinkingCount) > 0) ts.thinkingCount = Number(payload.thinkingCount);
      } else if (payload?.ok && payload?.onlyOriginal) {
        ts.empty = false;
        ts.stepIdx = Number.isInteger(payload.stepIdx) ? payload.stepIdx : -1;
        ts.thinkingCount = Number(payload.thinkingCount || 0);
        ts.hasOriginal = true;
        if (typeof payload.sourceText === 'string') {
          ts.sourceText = payload.sourceText;
        }
      } else if (payload?.ok) {
        ts.error = '';
        ts.errorRetryAfter = 0;
        ts.empty = false;
        ts.stepIdx = Number.isInteger(payload.stepIdx) ? payload.stepIdx : -1;
        ts.thinkingCount = Number(payload.thinkingCount || 0);
        ts.activeSourcePref = sanitizeClientThinkingSource(payload.sourcePref || state.thinkingSourcePref);
        ts.hasOriginal = Boolean(payload.hasOriginal);
        ts.sourceText = String(payload.sourceText || '');
        ts.translatedText = String(payload.translatedText || '');
        ts.translatedSourceText = ts.sourceText;
        ts.providerLabel = String(payload.providerLabel || '');
      } else {
        ts.empty = Boolean(payload?.empty);
        ts.error = String(payload?.error || '翻译失败');
        ts.errorRetryAfter = ts.empty ? 0 : Date.now() + 8000;
        ts.hasOriginal = Boolean(payload?.hasOriginal);
        if (typeof payload?.sourceText === 'string' && payload.sourceText) {
          ts.sourceText = payload.sourceText;
        }
        if (Number(payload?.thinkingCount) > 0) {
          ts.thinkingCount = Number(payload.thinkingCount);
        }
      }

      renderRunningThinkingHelper(cid, turnEls, liveCtx);
      if (
        !payload?.unchanged &&
        payload?.ok &&
        ts.cardParts?.bodyEl &&
        ((ts.stepIdx >= 0 && ts.stepIdx !== prevStepIdx) || ts.thinkingCount !== prevCount)
      ) {
        ts.cardParts.bodyEl.scrollTop = 0;
      }
    } catch {}
  });

  onDaemonTopic('uiPrefs', (payload) => {
    try {
      if (payload && typeof payload === 'object' && 'aiKeyConfigured' in payload) {
        const prevConfigured = Boolean(state.aiConfigMeta?.configured);
        const prevKey = state.aiConfigMeta?.apiKey || '';
        const prevModel = state.aiConfigMeta?.model || '';
        const prevEndpoint = state.aiConfigMeta?.endpoint || '';
        state.aiConfigMeta = {
          configured: Boolean(payload.aiKeyConfigured),
          apiKey: String(payload.aiApiKey || ''),
          hasEnvKey: Boolean(payload.hasEnvAiKey),
          source: String(payload.aiKeySource || ''),
          endpoint: String(payload.aiEndpoint || ''),
          model: String(payload.aiModel || ''),
        };
        if (
          payload.aiSavedRequestId &&
          payload.aiSavedRequestId === state.keySettingsRequestId
        ) {
          if (state.keySettingsTimer) {
            clearTimeout(state.keySettingsTimer);
            state.keySettingsTimer = null;
          }
          if (payload.aiSaveError) {
            state.keySettingsSaving = false;
            state.keySettingsRequestId = '';
            const modalEl = document.getElementById('aq-key-settings-modal');
            const saveBtn = modalEl?.querySelector?.('[data-aq-ks-save]');
            if (saveBtn) {
              saveBtn.disabled = false;
              saveBtn.textContent = '保存';
            }
            const errEl = modalEl?.querySelector?.('[data-aq-ks-err]');
            if (errEl) {
              errEl.textContent = String(payload.aiSaveError);
              errEl.hidden = false;
            }
          } else {
            closeKeySettingsModal();
          }
        } else if (state.keySettingsOpen) {
          const modalEl = document.getElementById('aq-key-settings-modal');
          const keyIn = modalEl?.querySelector?.('[data-aq-ks-key]');
          if (keyIn && !keyIn.getAttribute('data-aq-dirty')) {
            keyIn.value = state.aiConfigMeta.apiKey;
            keyIn.setAttribute(
              'placeholder',
              !state.aiConfigMeta.apiKey && state.aiConfigMeta.hasEnvKey
                ? '当前正使用环境变量 Key，填写后优先使用此处配置'
                : '粘贴智谱 BigModel 或 OpenAI 兼容 API Key'
            );
          }
          const modelIn = modalEl?.querySelector?.('[data-aq-ks-model]');
          if (modelIn && !modelIn.getAttribute('data-aq-dirty')) {
            modelIn.value = state.aiConfigMeta.model;
          }
          const epIn = modalEl?.querySelector?.('[data-aq-ks-endpoint]');
          if (epIn && !epIn.getAttribute('data-aq-dirty')) {
            epIn.value = state.aiConfigMeta.endpoint;
          }
        }
        const aiChanged =
          prevConfigured !== state.aiConfigMeta.configured ||
          prevKey !== state.aiConfigMeta.apiKey ||
          prevModel !== state.aiConfigMeta.model ||
          prevEndpoint !== state.aiConfigMeta.endpoint;
        if (aiChanged && state.thinkingTranslate.open && !state.thinkingTranslate.showOriginal) {
          state.thinkingTranslate.switchingSource = true;
          triggerLatestThinkingTranslate({ force: true });
        }
      }
      if (payload && typeof payload.thinkingTranslateSource === 'string') {
        const nextThinkingSrc = sanitizeClientThinkingSource(payload.thinkingTranslateSource);
        if (nextThinkingSrc !== state.thinkingSourcePref) {
          saveClientThinkingSourcePref(nextThinkingSrc, { notifyDaemon: false });
          if (state.thinkingTranslate.open) {
            if (!state.thinkingTranslate.showOriginal) {
              state.thinkingTranslate.switchingSource = true;
              triggerLatestThinkingTranslate({ force: true, explicitSource: nextThinkingSrc });
            } else {
              syncThinkingHelperDomContent();
            }
          }
        }
      }
      if (payload && typeof payload.externalEditors === 'object' && payload.externalEditors) {
        const normalizeOpts = (list, fallback) =>
          Array.isArray(list)
            ? list
                .filter((o) => o && typeof o.id === 'string' && typeof o.label === 'string')
                .map((o) => ({
                  id: o.id,
                  label: o.label,
                  menuLabel: typeof o.menuLabel === 'string' && o.menuLabel ? o.menuLabel : `在 ${o.label} 中打开`,
                  supportsLine: Boolean(o.supportsLine),
                  supportsDirectory: Boolean(o.supportsDirectory),
                }))
            : fallback;
        const nextOpts = normalizeOpts(payload.externalEditors.options, state.externalEditors.options);
        const nextBrowserOpts = normalizeOpts(
          payload.externalEditors.browserOptions,
          state.externalEditors.browserOptions || []
        );
        state.externalEditors = {
          platform:
            typeof payload.externalEditors.platform === 'string' && payload.externalEditors.platform
              ? payload.externalEditors.platform
              : state.externalEditors.platform,
          options: nextOpts,
          browserOptions: nextBrowserOpts,
        };
        syncFileOpenDefaultControlsInPlace();
        syncHtmlOpenDefaultControlsInPlace();
      }
      if (payload && typeof payload.hostCompat === 'object' && payload.hostCompat) {
        const hc = payload.hostCompat;
        state.hostCompatBackend = {
          hostVersion:
            typeof hc.hostVersion === 'string' && hc.hostVersion
              ? hc.hostVersion
              : state.hostCompatBackend.hostVersion,
          lastOkHostVersion:
            typeof hc.lastOkHostVersion === 'string'
              ? hc.lastOkHostVersion
              : state.hostCompatBackend.lastOkHostVersion,
          dismissedSig:
            typeof hc.dismissedSig === 'string'
              ? hc.dismissedSig
              : state.hostCompatBackend.dismissedSig,
          dbSchema: hc.dbSchema && typeof hc.dbSchema === 'object' ? hc.dbSchema : state.hostCompatBackend.dbSchema,
        };
        if (hc.dbSchema?.ok === false && !state.compatReport?.failed?.some((f) => f.id === 'sqliteSchema')) {
          scheduleHostCompatibilityCheck(800);
        } else if (state.compatReport) {
          renderQuotaChipContent();
          syncCompatFallbackPill();
        }
      }
      if (payload && typeof payload.fileOpenDefault === 'string') {
        setFileOpenDefaultPref(payload.fileOpenDefault, { notifyDaemon: false });
      }
      if (payload && typeof payload.htmlOpenDefault === 'string') {
        setHtmlOpenDefaultPref(payload.htmlOpenDefault, { notifyDaemon: false });
      }
      if (payload && typeof payload.quotaColorTheme === 'string') {
        setQuotaColorThemePref(payload.quotaColorTheme, { notifyDaemon: false });
      }
      if (payload && typeof payload.showCollapsedGroupCount === 'boolean') {
        setShowCollapsedGroupCountPref(payload.showCollapsedGroupCount, { notifyDaemon: false });
      }
      if (payload && typeof payload.showClaudeQuota === 'boolean') {
        setShowClaudeQuotaPref(payload.showClaudeQuota, { notifyDaemon: false });
      }
      const mode =
        payload?.convWidthMode === 'full'
          ? 'full'
          : payload?.convWidthMode === 'custom'
            ? 'custom'
            : 'unset';
      if (mode === 'unset') {
        if (!state.uiPrefsMigrated) {
          state.uiPrefsMigrated = true;
          let legacy = { mode: 'unset', width: DEFAULT_CONV_WIDTH };
          try {
            legacy = parseConvWidthStorageValue(localStorage.getItem('aq_conv_max_width_v1'));
          } catch {}
          if (legacy.mode === 'custom' || legacy.mode === 'full') {
            state.convWidthMode = legacy.mode;
            state.convMaxWidth = legacy.width;
            if (!state.convWidthDrag) {
              applyConversationMaxWidthVar(legacy.width);
            }
            sendUiPrefsAction({ type: 'set-conv-width', mode: legacy.mode, width: legacy.width });
            state.uiPrefsLoaded = true;
            return;
          }
        }
        state.convWidthMode = 'unset';
        state.convMaxWidth = DEFAULT_CONV_WIDTH;
        if (!state.convWidthDrag) {
          applyConversationMaxWidthVar(DEFAULT_CONV_WIDTH);
        }
      } else {
        const nextW =
          mode === 'full'
            ? 0
            : Math.min(MAX_CONV_WIDTH, Math.max(MIN_CONV_WIDTH, Math.round(Number(payload?.convMaxWidth) || DEFAULT_CONV_WIDTH)));
        state.convWidthMode = mode;
        state.convMaxWidth = nextW;
        syncConvWidthLocalCache(nextW);
        if (!state.convWidthDrag) {
          applyConversationMaxWidthVar(nextW);
        }
      }
      state.uiPrefsLoaded = true;
    } catch {}
  });

  onDaemonTopic('groups', (payload) => {
    try {
      state.groupsLoaded = true;
      state.groupsCollapsedSection = Boolean(payload?.collapsedSection);
      if (Array.isArray(payload?.groups)) {
        state.groups = payload.groups;
        state.cachedGroupsRef = null;
        state.cachedGroupedCids = null;
      }
      state.groupsError = String(payload?.error || '');
      if (state.groupRenamingId && !state.groups.some((g) => g.id === state.groupRenamingId)) {
        state.groupRenamingId = '';
      }
      if (state.groupCreateParentId && !state.groups.some((g) => g.id === state.groupCreateParentId)) {
        state.groupCreateParentId = '';
        state.groupCreating = false;
      }
      ensureSidebarGroupsPanel();
      if (state.groupsError) {
        renderSidebarGroupsPanel(true);
      }
      renderGroupMenuContent();
      refreshOpenNativeMenuFolders();
      if (state.pendingUnpinCascadeIds.size > 0) {
        const pendingIds = [...state.pendingUnpinCascadeIds];
        state.pendingUnpinCascadeIds.clear();
        if (!state.groupsError) {
          for (let i = 0; i < pendingIds.length; i++) {
            const cid = pendingIds[i];
            if (isConversationGrouped(cid)) {
              if (unpinConversationIfPinned(cid)) {
                markAutoUnpinned(cid);
              }
            }
          }
        }
      }
      if (state.pendingRestorePinCascadeIds.size > 0) {
        const restoreIds = [...state.pendingRestorePinCascadeIds];
        state.pendingRestorePinCascadeIds.clear();
        if (!state.groupsError) {
          for (let i = 0; i < restoreIds.length; i++) {
            const cid = restoreIds[i];
            if (!isConversationGrouped(cid) && state.autoUnpinnedCids.has(cid)) {
              unmarkAutoUnpinned(cid);
              restorePinConversation(cid);
            }
          }
        }
      }
      if (state.convDrag?.started) {
        updateConversationDragTarget(state.convDrag.lastX, state.convDrag.lastY);
      }
    } catch {}
  });

  // Setup tooltip hover keep-alive
  for (const [ttId, hideFn] of [
    ['aq-turn-tooltip', scheduleHideTurnTooltip],
    ['aq-context-tooltip', scheduleHideContextTooltip],
    ['aq-quota-tooltip', scheduleHideQuotaTooltip],
  ]) {
    const tt = ensureTooltipEl(ttId);
    tt.addEventListener('pointerenter', () => {
      if (ttId === 'aq-turn-tooltip' && state.turnTooltipHideTimer) {
        clearTimeout(state.turnTooltipHideTimer);
        state.turnTooltipHideTimer = null;
      }
      if (ttId === 'aq-context-tooltip' && state.ctxTooltipHideTimer) {
        clearTimeout(state.ctxTooltipHideTimer);
        state.ctxTooltipHideTimer = null;
      }
      if (ttId === 'aq-quota-tooltip' && state.quotaTooltipHideTimer) {
        clearTimeout(state.quotaTooltipHideTimer);
        state.quotaTooltipHideTimer = null;
      }
    });
    tt.addEventListener('pointerleave', hideFn);
  }

  injectStyles();

  const SELF_MUTATION_IGNORE_SELECTOR =
    '[data-aq-turn-usage], [data-aq-thinking-btn], [data-aq-thinking-card], [data-aq-native-menu-ext], [data-aq-settings-ext], [data-aq-proj-card], [data-aq-row-grp-btn], [data-aq-titlebar-detach-btn], [data-aq-slim-thumb], .aq-conv-width-resizer, #aq-context-chip, #aq-quota-chip, #aq-context-tooltip, #aq-quota-tooltip, #aq-acct-quota-tooltip, #aq-qcap-tooltip, #aq-key-settings-modal, #aq-usage-stats-modal, #aq-batch-wake-panel, #aq-batch-toast, #aq-file-toast, #aq-window-toast, #aq-compat-fallback-pill, #aq-titlebar-tooltip, #aq-file-open-tooltip, #aq-turn-tooltip, #aq-sidebar-tabs, #aq-conv-groups, #aq-group-menu, #aq-grp-ctx-menu, #aq-file-ctx-menu, #aq-conv-drag-ghost';

  const POPUP_CHROME_SELECTOR = [
    '.settings-modal-container',
    '[data-base-ui-portal]',
    '[data-testid="context-menu-popup"]',
    '[data-testid="context-menu-submenu-popup"]',
    '[data-popover-popup]',
    '[data-select-popup]',
    '[data-hover-card-popup]',
    '[data-bottom-sheet-popup]',
    '[data-drawer-content]',
    '[data-mention-menu]',
    '.agy-overlay',
    '[role="dialog"]',
    '[role="menu"]',
    '[role="listbox"]',
    '[role="tooltip"]',
    '[data-radix-popper-content-wrapper]',
    '[data-radix-popper-content]',
  ].join(', ');

  // Watch DOM changes in chat, chrome & composer
  state.domObserver = new MutationObserver((mutations) => {
    if (state.disposed || state.isTranslating) return;
    let shouldFlushNow = false;
    let dirtyChip = false;
    let dirtySidebar = false;
    let dirtyTurns = false;
    let dirtyMenus = false;
    let dirtyI18n = false;
    let dirtyI18nSidebar = false;

    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      const t = m.target;
      const el = t?.nodeType === 1 ? t : t?.parentElement;
      if (!el || el.closest?.(SELF_MUTATION_IGNORE_SELECTOR)) {
        continue;
      }
      // Ignore high-frequency typing in Lexical input and token-by-token AI Markdown streaming
      if (el.closest?.('[data-lexical-editor], [data-markdown-root]')) {
        continue;
      }
      if (m.type === 'characterData') {
        if (el.closest?.(POPUP_CHROME_SELECTOR)) {
          shouldFlushNow = true;
          dirtyMenus = true;
          dirtyI18n = true;
        } else if (el.closest?.('.bg-sidebar:not([data-testid="title-menu-bar"])')) {
          dirtySidebar = true;
          dirtyI18n = true;
          dirtyI18nSidebar = true;
        } else if (el.closest?.(TURN_CHROME_SELECTOR)) {
          dirtyI18n = true;
        }
        continue;
      }
      if (m.type === 'attributes') {
        if (el.closest?.('.bg-sidebar:not([data-testid="title-menu-bar"])')) {
          dirtySidebar = true;
        } else {
          dirtyChip = true;
          dirtySidebar = true;
          dirtyTurns = true;
        }
        continue;
      }
      if (m.type === 'childList') {
        const changed = [...(m.addedNodes || []), ...(m.removedNodes || [])];
        if (
          changed.length > 0 &&
          changed.every((n) => n?.nodeType === 1 && n.matches?.(SELF_MUTATION_IGNORE_SELECTOR))
        ) {
          continue;
        }
        if (el.closest?.(POPUP_CHROME_SELECTOR)) {
          shouldFlushNow = true;
          dirtyMenus = true;
          dirtyI18n = true;
          continue;
        }
        if (m.addedNodes?.length) {
          let hitPopup = false;
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n?.nodeType === 1 && (n.matches?.(POPUP_CHROME_SELECTOR) || n.querySelector?.(POPUP_CHROME_SELECTOR))) {
              hitPopup = true;
              break;
            }
          }
          if (hitPopup) {
            shouldFlushNow = true;
            dirtyMenus = true;
            dirtyI18n = true;
          }
        }
        if (el.closest?.('.bg-sidebar:not([data-testid="title-menu-bar"])')) {
          dirtySidebar = true;
          dirtyI18n = true;
          dirtyI18nSidebar = true;
        } else if (el.closest?.('#antigravity\\.agentSidePanelInputBox')) {
          dirtyChip = true;
          dirtyTurns = true;
          dirtyI18n = true;
        } else if (el.closest?.('[data-testid="conversation-view"]')) {
          dirtyTurns = true;
          dirtyChip = true;
          dirtyI18n = true;
        } else {
          dirtyChip = true;
          dirtySidebar = true;
          dirtyTurns = true;
          dirtyMenus = true;
          dirtyI18n = true;
          dirtyI18nSidebar = true;
        }
      }
    }
    if (shouldFlushNow) {
      syncNativeConversationMenus();
      syncNativeSettingsModal();
    }
    if (dirtyTurns || dirtyChip) {
      syncConversationViewportScroll();
    }
    if (dirtyChip || dirtySidebar || dirtyTurns || dirtyMenus || dirtyI18n) {
      scheduleRender({
        chip: dirtyChip,
        sidebar: dirtySidebar,
        turns: dirtyTurns,
        menus: dirtyMenus,
        i18n: dirtyI18n,
        i18nSidebar: dirtyI18nSidebar,
      });
    }
  });
  state.domObserver.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-selected', 'data-cascade-id'],
  });

  function scheduleHistoryRouteCheck(delayMs) {
    const id = setTimeout(() => {
      state.historyTimers.delete(id);
      if (!state.disposed) checkRoute();
    }, delayMs);
    state.historyTimers.add(id);
  }

  // Hook history API: snapshot outgoing live DOM BEFORE route change, then sync route immediately (before microtasks)
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  history.pushState = function (...args) {
    if (!state.disposed) {
      snapshotActiveConversationScrollBeforeLeave();
    }
    const r = origPush.apply(this, args);
    if (!state.disposed) {
      checkRoute();
    }
    scheduleHistoryRouteCheck(120);
    return r;
  };
  history.replaceState = function (...args) {
    if (!state.disposed) {
      snapshotActiveConversationScrollBeforeLeave();
    }
    const r = origReplace.apply(this, args);
    if (!state.disposed) {
      checkRoute();
    }
    return r;
  };
  const onPopState = () => {
    if (!state.disposed) {
      snapshotActiveConversationScrollBeforeLeave();
      checkRoute();
    }
  };
  const onVisChange = () => {
    if (document.hidden) {
      stopLiveTurnTimer();
      return;
    }
    checkRoute();
    scheduleRender({ turns: true });
    if (!state.quotaData || Date.now() - state.quotaForceFetchedAt >= 10_000) {
      void fetchQuota({ force: true });
    }
    void refreshTrajectoryMetadata(false, 5_000);
  };
  const recordNativeMenuTargetFromEvent = (ev) => {
    const row = ev.target?.closest?.('[data-testid="conversation-row-sidebar"][data-cascade-id]');
    if (row && !row.closest('[aria-hidden="true"]')) {
      const info = extractRowConversationInfo(row);
      if (info?.cascadeId) {
        state.lastNativeMenuConv = { ...info, at: Date.now() };
      }
    }
  };
  const hasNonEmptyTextSelectionAtTarget = (target) => {
    try {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed || sel.rangeCount <= 0) return false;
      if (!String(sel.toString() || '').trim()) return false;
      const el = target?.nodeType === 1 ? target : target?.parentElement;
      if (!el) return true;
      for (let i = 0; i < sel.rangeCount; i++) {
        const range = sel.getRangeAt(i);
        if (typeof range.intersectsNode === 'function' && range.intersectsNode(el)) {
          return true;
        }
      }
    } catch {}
    return false;
  };
  const onWinContextMenuCapture = (ev) => {
    if (!isInstanceAlive()) return;
    if (hasNonEmptyTextSelectionAtTarget(ev.target)) return;
    const fileTarget = resolveFileTargetFromNode(ev.target);
    if (fileTarget) {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') {
        ev.stopImmediatePropagation();
      }
      openFileCtxMenu(ev.clientX, ev.clientY, fileTarget);
    }
  };
  const onDocContextMenuCapture = (ev) => {
    if (!isInstanceAlive()) return;
    recordNativeMenuTargetFromEvent(ev);
    if (typeof window !== 'undefined') {
      window.__aqLastFocusAt = Date.now();
    }
  };
  const onDocPointerDown = (ev) => {
    if (!isInstanceAlive()) return;
    hideFileOpenTooltip();
    const t = ev.target;
    if (t?.closest?.('.bg-sidebar, #aq-conv-groups')) {
      snapshotActiveConversationScrollBeforeLeave();
      if (ev.button === 0 && !t.closest?.('button')) {
        const grpOpenEl = t.closest?.('#aq-conv-groups [data-aq-grp-open]');
        const nativeRowEl = !grpOpenEl
          ? t.closest?.('.bg-sidebar [data-testid="conversation-row-sidebar"][data-cascade-id]')
          : null;
        const clickedCidRaw = (
          grpOpenEl?.getAttribute('data-aq-grp-open') ||
          nativeRowEl?.getAttribute('data-cascade-id') ||
          ''
        ).trim();
        if (/^[0-9a-f-]{36}$/i.test(clickedCidRaw)) {
          const clickedLower = clickedCidRaw.toLowerCase();
          if (clickedLower !== extractCascadeId().toLowerCase()) {
            const savedTarget = state.convScrollMemory.get(clickedLower) || null;
            state.routeEnterUnread = {
              cidLower: clickedLower,
              isUnread: isConversationUnreadNow(clickedLower, savedTarget),
              at: Date.now(),
            };
          }
        }
      }
    }
    recordNativeMenuTargetFromEvent(ev);
    if (typeof window !== 'undefined') {
      window.__aqLastFocusAt = Date.now();
    }
    if (t?.closest?.('[data-testid="conversation-navigator"]')) {
      const navView = t.closest('[data-testid="conversation-view"]');
      const navVp = navView?.querySelector?.('[data-testid="autoscroll-viewport"]');
      if (navVp && state.activeScrollRestore?.viewport === navVp) {
        state.activeScrollRestore.userInteracted = true;
        cancelActiveScrollRestore({ markReady: true });
      }
    }
    const overlayHost = t?.closest?.('[data-autoscroll-overlay-host]');
    const overlayVp = overlayHost?.querySelector?.('[data-testid="autoscroll-viewport"]') || null;
    if (overlayVp) {
      const hitScrollbar = Boolean(t?.closest?.('[data-testid="overlay-scrollbar"]'));
      const hitVp = t?.closest?.('[data-testid="autoscroll-viewport"]');
      const hitOverlayJumpBtn = Boolean(!hitVp && !hitScrollbar && t?.closest?.('button'));
      if (hitOverlayJumpBtn) {
        if (state.activeScrollRestore?.viewport === overlayVp) {
          cancelActiveScrollRestore({ markReady: true });
        }
        if (overlayVp.__aqCid) {
          const existing = state.convScrollMemory.get(overlayVp.__aqCid);
          if (existing) {
            existing.atBottom = true;
            existing.userScrolled = false;
            existing.anchorStepIndex = '';
            existing.anchorOffset = 0;
            schedulePersistConvScrollMemory();
          }
        }
      } else if (state.activeScrollRestore?.viewport === overlayVp) {
        state.activeScrollRestore.userInteracted = true;
        cancelActiveScrollRestore({ markReady: true });
      }
    }
    if (state.quotaTooltipPinned && !t?.closest?.('#aq-quota-tooltip, #aq-acct-quota-tooltip, #aq-quota-chip')) {
      closeQuotaTooltip();
    }
    if (state.groupMenuTarget && !t?.closest?.('#aq-group-menu, [data-aq-grp-item-menu], [data-aq-row-grp-btn]')) {
      closeGroupMenu();
    }
    if (!t?.closest?.('#aq-grp-ctx-menu')) {
      closeGroupCtxMenu();
    }
    if (!t?.closest?.('#aq-file-ctx-menu')) {
      closeFileCtxMenu();
    }
    if (ev.button !== 0) return;
    const convResizer = t?.closest?.('[data-aq-conv-resizer]');
    if (convResizer) {
      const viewEl = convResizer.closest('[data-testid="conversation-view"]');
      if (!viewEl || !viewEl.classList.contains('aq-conv-width-armed')) return;
      const colEl = findActiveConversationColumn(viewEl);
      if (viewEl && colEl) {
        ev.preventDefault();
        ev.stopPropagation();
        if (state.convWidthBadgeTimer) {
          clearTimeout(state.convWidthBadgeTimer);
          state.convWidthBadgeTimer = null;
        }
        convResizer.classList.remove('is-flash');
        const { viewRect, availWidth, centerX } = computeConversationAvailBounds(viewEl, colEl);
        const startW = state.convMaxWidth > 0 ? Math.min(availWidth, state.convMaxWidth) : 0;
        const leftHandle = viewEl.querySelector(':scope > .aq-conv-width-resizer[data-aq-conv-resizer="left"]');
        const rightHandle = viewEl.querySelector(':scope > .aq-conv-width-resizer[data-aq-conv-resizer="right"]');
        const badgeEl = convResizer.querySelector('[data-aq-conv-width-badge]');
        const targetCols = [
          ...viewEl.querySelectorAll('[style*="--max-conversation-width"], [style*="--max-artifact-width"]'),
        ].map((el) => ({
          el,
          origMaxWidth: el.style.getPropertyValue('max-width') || 'max(30vw, var(--max-conversation-width, 48rem))',
        }));
        state.convWidthDrag = {
          viewEl,
          resizerEl: convResizer,
          leftHandle,
          rightHandle,
          badgeEl,
          targetCols,
          viewLeft: viewRect.left,
          viewWidth: viewRect.width,
          centerX,
          maxAvailW: availWidth,
          startX: ev.clientX,
          currentWidth: startW,
          moved: false,
        };
        if (badgeEl) badgeEl.textContent = formatConversationWidthLabel(startW);
        convResizer.classList.add('is-resizing');
        viewEl.classList.add('aq-conv-width-active');
        document.body.classList.add('aq-resizing-conv-width');
      }
      return;
    }
    const resizer = t?.closest?.('#aq-conv-groups [data-aq-grp-resizer]');
    if (resizer) {
      const panel = document.getElementById('aq-conv-groups');
      const bodyEl = panel?.querySelector('.aq-grp-body');
      if (panel && bodyEl) {
        ev.preventDefault();
        ev.stopPropagation();
        if (state.groupResizeSnapTimer) {
          clearTimeout(state.groupResizeSnapTimer);
          state.groupResizeSnapTimer = null;
        }
        bodyEl.style.transition = '';
        const startHeight = Math.round(bodyEl.getBoundingClientRect().height);
        state.groupResizeDrag = {
          panel,
          bodyEl,
          resizerEl: resizer,
          startY: ev.clientY,
          startHeight,
          currentHeight: startHeight,
          moved: false,
        };
        const badge = resizer.querySelector('[data-aq-grp-resizer-badge]');
        if (badge) badge.textContent = `上限 ${startHeight}px`;
        resizer.classList.add('is-resizing');
        document.body.classList.add('aq-resizing-groups');
      }
      return;
    }
    if (
      t?.closest?.(
        'button, input, textarea, [contenteditable="true"], [data-no-drag], #aq-group-menu, #aq-grp-ctx-menu, .aq-grp-item-actions, .aq-grp-actions'
      )
    ) {
      return;
    }
    const grpHdrEl = t?.closest?.('#aq-conv-groups [data-aq-grp-hdr]');
    if (grpHdrEl) {
      const gid = grpHdrEl.getAttribute('data-aq-grp-hdr') || '';
      const grp = state.groups.find((g) => g.id === gid);
      const blockEl = grpHdrEl.closest('[data-aq-grp-block]');
      if (grp && blockEl && !state.groupRenamingId && !state.groupCreating) {
        startConversationPointerDrag({
          mode: 'group-folder',
          sourceGroupId: gid,
          sourceEl: blockEl,
          item: { cascadeId: gid, title: grp.name },
          startX: ev.clientX,
          startY: ev.clientY,
        });
      }
      return;
    }
    const grpItemEl = t?.closest?.('#aq-conv-groups [data-aq-grp-open]');
    if (grpItemEl) {
      const cid = grpItemEl.getAttribute('data-aq-grp-open') || '';
      const gid = grpItemEl.getAttribute('data-aq-grp-gid') || '';
      if (gid) {
        const grp = state.groups.find((g) => g.id === gid);
        const found = grp?.items?.find((it) => String(it.cascadeId || '') === cid);
        if (found) {
          startConversationPointerDrag({
            mode: 'group-item',
            sourceGroupId: gid,
            sourceEl: grpItemEl,
            item: { cascadeId: found.cascadeId, title: found.title, project: found.project || '' },
            startX: ev.clientX,
            startY: ev.clientY,
          });
        }
      } else if (cid) {
        const meta = state.trajMetaById[cid.toLowerCase()];
        const title =
          grpItemEl.querySelector('.aq-grp-item-title')?.textContent?.trim() ||
          meta?.title ||
          '未命名对话';
        const project = grpItemEl.getAttribute('data-aq-project') || meta?.project || '';
        startConversationPointerDrag({
          mode: 'native-row',
          sourceGroupId: '',
          sourceEl: grpItemEl,
          item: { cascadeId: cid, title, project },
          startX: ev.clientX,
          startY: ev.clientY,
        });
      }
      return;
    }
    if (findActiveNativeMenus().length > 0) return;
    const row = t?.closest?.('.bg-sidebar [data-testid="conversation-row-sidebar"][data-cascade-id]');
    if (row && !row.closest('[aria-hidden="true"]')) {
      const info = extractRowConversationInfo(row);
      if (info) {
        startConversationPointerDrag({
          mode: 'native-row',
          sourceGroupId: '',
          sourceEl: row,
          item: info,
          startX: ev.clientX,
          startY: ev.clientY,
        });
      }
    }
  };
  const onWinPointerMoveCapture = (ev) => {
    const cw = state.convWidthDrag;
    if (cw) {
      if (ev.buttons === 0) {
        cleanupConversationWidthDrag({ commit: cw.moved });
        return;
      }
      if (Math.abs(ev.clientX - cw.startX) >= 2) cw.moved = true;
      const rawW = Math.round(Math.abs(ev.clientX - cw.centerX) * 2);
      let nextW = 0;
      if (rawW >= cw.maxAvailW - 28) {
        nextW = 0;
      } else if (
        Math.abs(rawW - DEFAULT_CONV_WIDTH) <= 12 &&
        cw.maxAvailW > DEFAULT_CONV_WIDTH + 40
      ) {
        nextW = DEFAULT_CONV_WIDTH;
      } else {
        nextW = Math.max(MIN_CONV_WIDTH, Math.min(cw.maxAvailW, rawW));
      }
      cw.currentWidth = nextW;
      if (!state.convWidthDragRaf) {
        state.convWidthDragRaf = requestAnimationFrame(() => {
          state.convWidthDragRaf = 0;
          const active = state.convWidthDrag;
          if (!active) return;
          const w = active.currentWidth;
          const hasNavRail = Boolean(
            active.viewEl?.querySelector?.('[data-testid="conversation-navigator"]')
          );
          const capExpr = hasNavRail ? 'calc(100% - 24px)' : '100%';
          const maxWExpr = w > 0 ? `min(${capExpr}, ${Math.round(w)}px)` : capExpr;
          for (let i = 0; i < active.targetCols.length; i++) {
            active.targetCols[i].el.style.setProperty('max-width', maxWExpr, 'important');
          }
          if (active.badgeEl) {
            const label = formatConversationWidthLabel(w);
            if (active.badgeEl.textContent !== label) {
              active.badgeEl.textContent = label;
            }
          }
        });
      }
      ev.preventDefault();
      return;
    }
    const r = state.groupResizeDrag;
    if (r) {
      if (ev.buttons === 0) {
        cleanupGroupResizeDrag({ commit: r.moved });
        return;
      }
      const deltaY = ev.clientY - r.startY;
      if (Math.abs(deltaY) >= 2) r.moved = true;
      const nextH = clampGroupsBodyHeight(r.startHeight + deltaY, r.panel);
      r.currentHeight = nextH;
      if (r.bodyEl?.isConnected) {
        r.bodyEl.style.transition = '';
        r.bodyEl.style.height = `${nextH}px`;
        r.bodyEl.style.maxHeight = 'none';
      }
      const badge = r.resizerEl?.querySelector?.('[data-aq-grp-resizer-badge]');
      if (badge) badge.textContent = `上限 ${nextH}px`;
      ev.preventDefault();
      return;
    }
    const ad = state.acctDrag;
    if (ad) {
      if (ev.buttons === 0) {
        cleanupAccountDrag();
        return;
      }
      ad.lastY = ev.clientY;
      if (!ad.started) {
        if (Math.max(Math.abs(ev.clientX - ad.startX), Math.abs(ev.clientY - ad.startY)) > 5) {
          cleanupAccountDrag();
        }
        return;
      }
      updateAccountDragTarget(ev.clientY);
      ev.preventDefault();
      return;
    }
    const d = state.convDrag;
    if (!d) return;
    if (ev.buttons === 0) {
      cleanupConversationPointerDrag();
      return;
    }
    if (!d.started) {
      d.lastX = ev.clientX;
      d.lastY = ev.clientY;
      if (Math.max(Math.abs(ev.clientX - d.startX), Math.abs(ev.clientY - d.startY)) < 5) {
        return;
      }
      activateConversationPointerDrag(d);
    }
    d.lastX = ev.clientX;
    d.lastY = ev.clientY;
    if (!state.convDragRaf) {
      state.convDragRaf = requestAnimationFrame(() => {
        state.convDragRaf = 0;
        const active = state.convDrag;
        if (!state.disposed && active?.started) {
          updateConversationDragTarget(active.lastX, active.lastY);
        }
      });
    }
  };
  const onWinPointerUpCapture = (ev) => {
    const cw = state.convWidthDrag;
    if (cw) {
      cleanupConversationWidthDrag({ commit: cw.moved });
      ev.preventDefault();
      return;
    }
    const r = state.groupResizeDrag;
    if (r) {
      cleanupGroupResizeDrag({ commit: r.moved });
      ev.preventDefault();
      return;
    }
    const ad = state.acctDrag;
    if (ad) {
      if (ad.started) {
        updateAccountDragTarget(ev.clientY);
        commitAccountDrag();
        ev.preventDefault();
        ev.stopPropagation();
      } else {
        cleanupAccountDrag();
      }
      return;
    }
    const d = state.convDrag;
    if (!d) return;
    if (!d.started) {
      cleanupConversationPointerDrag();
      return;
    }
    updateConversationDragTarget(ev.clientX, ev.clientY);
    const overPanel = d.overPanel;
    const targetGroupId = d.overGroupId;
    const dropOnEmptyPanel = d.overEmptyPanel;
    const folderMode = d.folderDragMode;
    const folderTargetId = d.folderTargetId;
    const folderTargetCid = d.folderTargetCid;
    const folderTargetParentId = d.folderTargetParentId;
    const itemDropMode = d.itemDropMode;
    const itemTargetCid = d.itemTargetCid;
    const itemTargetGroupId = d.itemTargetGroupId;
    const droppedInGroupTarget = Boolean(
      targetGroupId ||
        dropOnEmptyPanel ||
        (itemDropMode && (itemTargetCid || itemTargetGroupId)) ||
        (folderMode && (folderTargetId || folderTargetCid || folderMode === 'root'))
    );
    if (d.switchedFromProjects && droppedInGroupTarget) {
      saveSidebarTab('groups');
    }
    cleanupConversationPointerDrag({ keepTab: droppedInGroupTarget });

    if (d.mode === 'group-folder') {
      state.suppressGroupClickUntil = Date.now() + 200;
      ev.preventDefault();
      ev.stopPropagation();
      if (folderMode === 'root') {
        state.groupsError = '';
        sendGroupAction({ type: 'move-group', groupId: d.sourceGroupId, parentId: '' });
      } else if ((folderMode === 'before' || folderMode === 'after') && folderTargetCid) {
        const srcGrp = state.groups.find((g) => g.id === d.sourceGroupId);
        const parentId = folderTargetParentId || srcGrp?.parentId || '';
        if (
          parentId &&
          parentId !== d.sourceGroupId &&
          !isGroupDescendant(state.groups, d.sourceGroupId, parentId)
        ) {
          state.groupsError = '';
          if ((srcGrp?.parentId || '') === parentId) {
            applyOptimisticChildReorder(
              parentId,
              `g:${d.sourceGroupId}`,
              `c:${folderTargetCid.toLowerCase()}`,
              folderMode
            );
          }
          sendGroupAction({
            type: 'move-group',
            groupId: d.sourceGroupId,
            parentId,
            ...(folderMode === 'before'
              ? { beforeCascadeId: folderTargetCid }
              : { afterCascadeId: folderTargetCid }),
          });
        }
      } else if (
        folderTargetId &&
        folderTargetId !== d.sourceGroupId &&
        !isGroupDescendant(state.groups, d.sourceGroupId, folderTargetId)
      ) {
        state.groupsError = '';
        if (folderMode === 'inside') {
          sendGroupAction({ type: 'move-group', groupId: d.sourceGroupId, parentId: folderTargetId });
        } else if (folderMode === 'before' || folderMode === 'after') {
          const srcGrp = state.groups.find((g) => g.id === d.sourceGroupId);
          const targetGrp = state.groups.find((g) => g.id === folderTargetId);
          const nextParentId = targetGrp?.parentId || '';
          if (nextParentId && (srcGrp?.parentId || '') === nextParentId) {
            applyOptimisticChildReorder(
              nextParentId,
              `g:${d.sourceGroupId}`,
              `g:${folderTargetId}`,
              folderMode
            );
          } else if (!nextParentId && !(srcGrp?.parentId || '')) {
            const fromIdx = state.groups.findIndex((g) => g.id === d.sourceGroupId);
            if (fromIdx >= 0) {
              const moving = state.groups[fromIdx];
              const without = state.groups.filter((_, idx) => idx !== fromIdx);
              const tIdx = without.findIndex((g) => g.id === folderTargetId);
              if (tIdx >= 0) {
                without.splice(folderMode === 'before' ? tIdx : tIdx + 1, 0, moving);
                if (without.some((g, idx) => g.id !== state.groups[idx]?.id)) {
                  state.groups = without;
                  state.cachedGroupsRef = null;
                  state.cachedGroupedCids = null;
                  renderSidebarGroupsPanel(false);
                }
              }
            }
          }
          sendGroupAction({
            type: 'move-group',
            groupId: d.sourceGroupId,
            parentId: nextParentId,
            ...(folderMode === 'before'
              ? { beforeGroupId: folderTargetId }
              : { afterGroupId: folderTargetId }),
          });
        }
      }
      return;
    }

    const buildItemAnchorFields = () => {
      if (itemDropMode !== 'before' && itemDropMode !== 'after') return {};
      if (itemTargetGroupId) {
        return itemDropMode === 'before'
          ? { beforeGroupId: itemTargetGroupId }
          : { afterGroupId: itemTargetGroupId };
      }
      if (itemTargetCid) {
        return itemDropMode === 'before'
          ? { beforeCascadeId: itemTargetCid }
          : { afterCascadeId: itemTargetCid };
      }
      return {};
    };
    const itemAnchorToken =
      itemDropMode === 'before' || itemDropMode === 'after'
        ? itemTargetGroupId
          ? `g:${itemTargetGroupId}`
          : itemTargetCid
            ? `c:${itemTargetCid.toLowerCase()}`
            : ''
        : '';

    if (d.mode === 'native-row') {
      if (!overPanel) return;
      try {
        window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
      } catch {}
      ev.preventDefault();
      ev.stopImmediatePropagation();
      state.suppressGroupClickUntil = Date.now() + 200;
      if (targetGroupId) {
        state.groupsError = '';
        const anchorFields = buildItemAnchorFields();
        applyOptimisticConversationDrop({
          fromGroupId: '',
          toGroupId: targetGroupId,
          item: d.item,
          mode: itemDropMode,
          anchorToken: itemAnchorToken,
        });
        sendGroupAction({
          type: 'add-item',
          groupId: targetGroupId,
          item: d.item,
          ...anchorFields,
        });
      } else if (dropOnEmptyPanel) {
        state.groupsError = '';
        state.groupRenamingId = '';
        clearGroupDeleteConfirm();
        state.groupCreateParentId = '';
        state.groupCreating = true;
        state.groupCreateInitialItem = d.item;
        renderSidebarGroupsPanel(true);
      }
      return;
    }

    if (d.mode === 'group-item') {
      state.suppressGroupClickUntil = Date.now() + 200;
      ev.preventDefault();
      ev.stopPropagation();
      if (targetGroupId && targetGroupId === d.sourceGroupId) {
        if (itemDropMode && itemAnchorToken) {
          state.groupsError = '';
          const dragLower = String(d.item?.cascadeId || '').toLowerCase();
          applyOptimisticChildReorder(
            d.sourceGroupId,
            `c:${dragLower}`,
            itemAnchorToken,
            itemDropMode
          );
          sendGroupAction({
            type: 'reorder-items',
            groupId: d.sourceGroupId,
            cascadeId: d.item.cascadeId,
            ...buildItemAnchorFields(),
          });
        }
      } else if (targetGroupId && targetGroupId !== d.sourceGroupId) {
        state.groupsError = '';
        applyOptimisticConversationDrop({
          fromGroupId: d.sourceGroupId,
          toGroupId: targetGroupId,
          item: d.item,
          mode: itemDropMode,
          anchorToken: itemAnchorToken,
        });
        sendGroupAction({
          type: 'move-item',
          fromGroupId: d.sourceGroupId,
          toGroupId: targetGroupId,
          item: d.item,
          ...buildItemAnchorFields(),
        });
      }
    }
  };
  const onWinPointerCancelCapture = () => {
    if (state.acctDrag) cleanupAccountDrag();
    if (state.convWidthDrag) cleanupConversationWidthDrag();
    if (state.groupResizeDrag) cleanupGroupResizeDrag();
    if (state.convDrag) cleanupConversationPointerDrag();
  };
  const onWinBlur = () => {
    closeGroupCtxMenu();
    closeFileCtxMenu();
    hideFileOpenTooltip();
    if (state.acctDrag) cleanupAccountDrag();
    if (state.convWidthDrag) cleanupConversationWidthDrag();
    if (state.groupResizeDrag) cleanupGroupResizeDrag();
    if (state.convDrag) cleanupConversationPointerDrag();
  };
  const interceptNativeRenameMenuAction = (ev, renameItem) => {
    if (!isInstanceAlive() || !renameItem) return false;
    if (state.sidebarTab !== 'groups') return false;
    const sb = findSidebarRoot();
    if (sb?.getAttribute?.('data-aq-tab') === 'projects') return false;
    const convInfo = resolveNativeMenuConversation();
    if (!convInfo?.cascadeId) return false;
    ev.preventDefault();
    ev.stopPropagation();
    if (typeof ev.stopImmediatePropagation === 'function') {
      ev.stopImmediatePropagation();
    }
    const menu = renameItem.closest?.('[role="menu"]') || null;
    closeNativeBaseUiMenu(menu);
    startGroupConversationRename(convInfo.cascadeId, convInfo.scope || '', convInfo.title || '');
    return true;
  };
  const resolveSidebarConversationRowFromTarget = (target) => {
    if (
      !target ||
      target?.closest?.(
        'input, textarea, button, [role="button"], .agy-row-actions, [data-aq-grp-resizer], [data-aq-grp-hdr], [data-aq-grp-sec-toggle]'
      )
    ) {
      return null;
    }
    const grpRow = target?.closest?.('#aq-conv-groups [data-aq-grp-open], #aq-conv-groups [data-aq-recent-cid]');
    const nativeRow = !grpRow
      ? target?.closest?.('.bg-sidebar [data-testid="conversation-row-sidebar"][data-cascade-id]')
      : null;
    if (nativeRow && nativeRow.closest('[aria-hidden="true"]')) return null;

    let cid = '';
    let title = '';
    if (grpRow) {
      cid = String(
        grpRow.getAttribute('data-aq-grp-open') || grpRow.getAttribute('data-aq-recent-cid') || ''
      ).trim();
      if (cid) {
        title = buildConversationInfoById(cid, grpRow)?.title || '';
      }
    } else if (nativeRow) {
      const info = extractRowConversationInfo(nativeRow);
      cid = String(info?.cascadeId || '').trim();
      title = String(info?.title || '').trim();
    }
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return null;
    return { cascadeId: cid, title };
  };

  const onWinClickCapture = (ev) => {
    if (!isInstanceAlive()) return;
    const renameItem = ev.target?.closest?.('[data-testid="conversation-rename-menu-item"]');
    if (renameItem) {
      interceptNativeRenameMenuAction(ev, renameItem);
      return;
    }
    if (
      ev.button === 0 &&
      !ev.metaKey &&
      !ev.ctrlKey &&
      !ev.shiftKey &&
      !ev.altKey &&
      !state.convRenaming &&
      !state.convDrag?.started &&
      state.detachedCascadeIds.size > 0
    ) {
      const hit = resolveSidebarConversationRowFromTarget(ev.target);
      if (hit && state.detachedCascadeIds.has(hit.cascadeId.toLowerCase())) {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === 'function') {
          ev.stopImmediatePropagation();
        }
        if (ev.detail <= 1) {
          sendWindowAction({ type: 'focus-detached', cascadeId: hit.cascadeId });
        }
        return;
      }
    }
    if (
      ev.button === 0 &&
      !state.bypassFileClickInterceptOnce &&
      !ev.metaKey &&
      !ev.ctrlKey &&
      !ev.shiftKey &&
      !ev.altKey
    ) {
      const fileTarget = resolveFileTargetFromNode(ev.target);
      if (isActionableFileClickTarget(fileTarget, ev.target)) {
        const defMode = getEffectiveFileOpenDefault();
        const kind = fileTarget.fileKind;
        let handledAction = null;
        if (kind === 'html') {
          const htmlMode = getEffectiveHtmlOpenDefault();
          if (htmlMode === 'system-open') {
            handledAction = () => triggerSystemFileOpen(fileTarget);
          } else if (htmlMode !== 'builtin') {
            handledAction = () => triggerExternalFileOpen(htmlMode, fileTarget);
          }
        } else if (kind === 'text' && defMode !== 'builtin') {
          handledAction = () => triggerExternalFileOpen(defMode, fileTarget);
        } else if (kind === 'office') {
          handledAction = () => triggerSystemFileOpen(fileTarget);
        } else if (kind === 'reveal') {
          handledAction = () => revealFileTargetInSystem(fileTarget);
        }
        // kind === 'preview'（图片/PDF/音视频/brain 会话产物）或内置模式文本直接放行给 Antigravity 原生处理
        if (handledAction) {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') {
            ev.stopImmediatePropagation();
          }
          handledAction();
        }
      }
    }
  };
  const onDocClickCapture = (ev) => {
    if (!isInstanceAlive()) return;
    const composerBox = ev.target?.closest?.('#antigravity\\.agentSidePanelInputBox');
    if (!composerBox) return;
    const sendBtn = ev.target?.closest?.('[data-testid="send-button"]');
    if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') {
      markConversationSendStarted(extractCascadeId());
      return;
    }
    if (ev.target?.closest?.('[data-testid="input-cancel-button"]')) {
      markConversationSendCanceled(extractCascadeId());
    }
  };
  const onDocScrollCapture = (ev) => {
    if (!isInstanceAlive()) return;
    hideFileOpenTooltip();
    const t = ev.target;
    if (!t || t.nodeType !== 1 || t.getAttribute?.('data-testid') !== 'autoscroll-viewport') return;
    if (t.firstElementChild?.firstElementChild?.style?.minHeight) {
      healStaleAutoScrollMinHeight(t);
    }
    if (state.activeScrollRestore?.viewport === t && !state.activeScrollRestore.userInteracted) {
      return;
    }
    if (t.__aqReadyToRecord && t.__aqCid) {
      scheduleScrollIdlePersist();
    }
  };
  const onDocWheelOrTouchCapture = (ev) => {
    if (!isInstanceAlive()) return;
    hideFileOpenTooltip();
    const host = ev.target?.closest?.('[data-autoscroll-overlay-host]');
    const vp =
      ev.target?.closest?.('[data-testid="autoscroll-viewport"]') ||
      host?.querySelector?.('[data-testid="autoscroll-viewport"]') ||
      null;
    if (!vp) return;
    if (
      state.activeScrollRestore &&
      vp === state.activeScrollRestore.viewport &&
      (ev.type === 'wheel' || ev.type === 'touchstart' || ev.type === 'touchmove')
    ) {
      state.activeScrollRestore.userInteracted = true;
      cancelActiveScrollRestore({ markReady: true });
    }
  };
  const onDocKeyDown = (ev) => {
    if (!isInstanceAlive()) return;
    window.__aqLastFocusAt = Date.now();
    if (ev.metaKey || ev.ctrlKey || ev.altKey) {
      snapshotActiveConversationScrollBeforeLeave();
    } else if (
      ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(ev.key) &&
      !ev.target?.closest?.('input, textarea, [contenteditable="true"], [data-lexical-editor]')
    ) {
      if (state.activeScrollRestore) {
        state.activeScrollRestore.userInteracted = true;
        cancelActiveScrollRestore({ markReady: true });
      }
    }
    if (
      ev.key === 'Enter' &&
      !ev.isComposing &&
      ev.keyCode !== 229 &&
      !ev.shiftKey &&
      !ev.altKey &&
      !ev.ctrlKey &&
      !ev.metaKey
    ) {
      const editor = ev.target?.closest?.('#antigravity\\.agentSidePanelInputBox [data-lexical-editor="true"]');
      const hasOpenComposerPopup = Boolean(
        document.querySelector('[data-mention-menu], [role="listbox"]') || findActiveNativeMenus().length > 0
      );
      if (editor && editor.getAttribute('aria-expanded') !== 'true' && !hasOpenComposerPopup) {
        const composerBox = document.getElementById('antigravity.agentSidePanelInputBox');
        const sendBtn = composerBox?.querySelector?.('[data-testid="send-button"]');
        if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') {
          markConversationSendStarted(extractCascadeId());
        }
      }
    }
    if (ev.key === 'Escape') {
      closeGroupCtxMenu();
      closeFileCtxMenu();
      if (state.acctDrag) {
        cleanupAccountDrag();
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (state.convWidthDrag) {
        cleanupConversationWidthDrag({ commit: false });
        ev.preventDefault();
        ev.stopPropagation();
      }
      if (state.convDrag?.started) {
        const wasGroupDrag =
          state.convDrag.mode === 'group-item' || state.convDrag.mode === 'group-folder';
        cleanupConversationPointerDrag();
        if (wasGroupDrag) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      }
      if (state.usageStats.open) closeUsageStatsModal();
      if (state.keySettingsOpen) closeKeySettingsModal();
      if (state.quotaTooltipPinned) closeQuotaTooltip();
      if (state.groupMenuTarget) closeGroupMenu();
      if (state.convRenaming) cancelGroupConversationRename();
    }
    if ((ev.key === 'Enter' || ev.key === ' ') && !ev.isComposing && ev.keyCode !== 229) {
      const renameItem = ev.target?.closest?.('[data-testid="conversation-rename-menu-item"]');
      if (renameItem && interceptNativeRenameMenuAction(ev, renameItem)) {
        return;
      }
    }
  };
  const onDocDblClickCapture = (ev) => {
    if (!isInstanceAlive() || ev.button !== 0) return;
    if (state.convRenaming || state.convDrag?.started) return;
    const hit = resolveSidebarConversationRowFromTarget(ev.target);
    if (!hit) return;

    ev.preventDefault();
    ev.stopPropagation();
    try {
      window.getSelection?.()?.removeAllRanges?.();
    } catch {}
    if (state.detachedCascadeIds.has(hit.cascadeId.toLowerCase())) {
      return;
    }
    requestDetachConversation(hit.cascadeId, hit.title);
  };
  const onDocFocusInCapture = (ev) => {
    if (!isInstanceAlive()) return;
    window.__aqLastFocusAt = Date.now();
    if (ev.target?.closest?.('[data-lexical-editor="true"]')) {
      ensureMentionProvidersPatched();
    }
  };
  const onDocEditorInputCapture = (ev) => {
    if (!isInstanceAlive()) return;
    if (ev.target?.closest?.('[data-lexical-editor="true"]')) {
      ensureMentionProvidersPatched();
    }
  };
  const isActionableFileClickTarget = (fileTarget, rawTarget) => {
    if (
      !fileTarget ||
      fileTarget.isArtifactCard ||
      fileTarget.isReviewRow ||
      fileTarget.isBreadcrumb ||
      fileTarget.isDirectory
    ) {
      return false;
    }
    const innerBtn = rawTarget?.closest?.('button');
    return !innerBtn || innerBtn === fileTarget.element || !fileTarget.element.contains(innerBtn);
  };
  const onDocPointerOverCapture = (ev) => {
    if (!isInstanceAlive() || ev.pointerType === 'touch') return;
    if (state.fileCtxMenuTarget) return;
    const rawEl = ev.target?.nodeType === 1 ? ev.target : ev.target?.parentElement;
    if (!rawEl) return;
    // 指针仍在当前已悬停链接内部子元素移动且未进入嵌套辅助按钮时直接短路，零 DOM 链扫描
    if (
      state.fileOpenTooltipAnchor &&
      typeof state.fileOpenTooltipAnchor.contains === 'function' &&
      state.fileOpenTooltipAnchor.contains(rawEl)
    ) {
      const innerBtn = rawEl.closest?.('button');
      if (!innerBtn || innerBtn === state.fileOpenTooltipAnchor || !state.fileOpenTooltipAnchor.contains(innerBtn)) {
        return;
      }
      hideFileOpenTooltip();
      return;
    }
    const fileTarget = resolveFileTargetFromNode(rawEl);
    if (isActionableFileClickTarget(fileTarget, rawEl)) {
      scheduleFileOpenTooltip(fileTarget);
    } else if (state.fileOpenTooltipAnchor) {
      hideFileOpenTooltip();
    }
  };
  const onDocPointerOutCapture = (ev) => {
    if (!state.fileOpenTooltipAnchor) return;
    const rel = ev.relatedTarget;
    if (rel && typeof state.fileOpenTooltipAnchor.contains === 'function' && state.fileOpenTooltipAnchor.contains(rel)) {
      return;
    }
    hideFileOpenTooltip();
  };
  const onWinFocus = () => {
    if (!isInstanceAlive()) return;
    window.__aqLastFocusAt = Date.now();
  };
  registerGlobalListener(window, 'popstate', onPopState, true);
  registerGlobalListener(window, 'focus', onWinFocus, true);
  registerGlobalListener(document, 'focusin', onDocFocusInCapture, true);
  registerGlobalListener(document, 'beforeinput', onDocEditorInputCapture, true);
  registerGlobalListener(document, 'compositionend', onDocEditorInputCapture, true);
  registerGlobalListener(window, 'click', onWinClickCapture, true);
  registerGlobalListener(window, 'contextmenu', onWinContextMenuCapture, true);
  registerGlobalListener(window, 'pointermove', onWinPointerMoveCapture, true);
  registerGlobalListener(window, 'pointerup', onWinPointerUpCapture, true);
  registerGlobalListener(window, 'pointercancel', onWinPointerCancelCapture, true);
  registerGlobalListener(window, 'blur', onWinBlur);
  registerGlobalListener(document, 'visibilitychange', onVisChange);
  registerGlobalListener(document, 'contextmenu', onDocContextMenuCapture, true);
  registerGlobalListener(document, 'pointerdown', onDocPointerDown, true);
  registerGlobalListener(document, 'pointerover', onDocPointerOverCapture, { capture: true, passive: true });
  registerGlobalListener(document, 'pointerout', onDocPointerOutCapture, { capture: true, passive: true });
  registerGlobalListener(document, 'scroll', onDocScrollCapture, { capture: true, passive: true });
  registerGlobalListener(document, 'wheel', onDocWheelOrTouchCapture, { capture: true, passive: true });
  registerGlobalListener(document, 'touchstart', onDocWheelOrTouchCapture, { capture: true, passive: true });
  registerGlobalListener(document, 'touchmove', onDocWheelOrTouchCapture, { capture: true, passive: true });
  registerGlobalListener(document, 'click', onDocClickCapture, true);
  registerGlobalListener(document, 'dblclick', onDocDblClickCapture, true);
  registerGlobalListener(document, 'keydown', onDocKeyDown, true);

  state.routeTimer = setInterval(checkRoute, 2000);
  state.trajStatusTimer = setInterval(() => {
    if (!document.hidden) {
      void refreshTrajectoryMetadata(false, 9_000);
    }
  }, TRAJ_STATUS_POLL_MS);
  state.quotaTimer = setInterval(() => {
    const now = Date.now();
    if (!document.hidden) {
      if (hasExpiredQuotaBucket(now) || now - state.quotaForceFetchedAt >= 120_000) {
        void fetchQuota({ force: true });
      }
      if (!state.acctDrag && !state.pendingSwitchConfirmId) {
        refreshQuotaTooltipIfVisible();
      }
      void refreshTrajectoryMetadata(false);
    } else if (hasExpiredEnabledKeepAlive(now)) {
      void fetchQuota({ force: true, immediate: true, includeUserStatus: true });
    }
  }, 60_000);

  const cleanupInstance = function () {
    if (state.disposed) return;
    try {
      snapshotActiveConversationScrollBeforeLeave();
      cancelActiveScrollRestore({ markReady: true });
      persistConvScrollMemoryNow();
    } catch {}
    state.disposed = true;
    state.domObserver?.disconnect();
    state.footerObserver?.disconnect();
    state.footerResizeObserver?.disconnect();
    cleanupSlimScroll('slimScrollState');
    cleanupSlimScroll('modalSlimScrollState');
    state.domObserver = null;
    state.footerObserver = null;
    state.footerResizeObserver = null;
    if (state.renderRaf) cancelAnimationFrame(state.renderRaf);
    state.renderRaf = 0;
    if (state.chipResizeRaf) cancelAnimationFrame(state.chipResizeRaf);
    state.chipResizeRaf = 0;
    if (state.projScrollRaf) cancelAnimationFrame(state.projScrollRaf);
    state.projScrollRaf = 0;
    if (state.convDragRaf) cancelAnimationFrame(state.convDragRaf);
    state.convDragRaf = 0;
    for (const tid of state.historyTimers) clearTimeout(tid);
    state.historyTimers.clear();
    stopLiveTurnTimer();
    if (state.postSendTurnsTimer) clearTimeout(state.postSendTurnsTimer);
    if (state.routeTimer) clearInterval(state.routeTimer);
    if (state.trajStatusTimer) clearInterval(state.trajStatusTimer);
    if (state.quotaTimer) clearInterval(state.quotaTimer);
    if (state.quotaDebounceTimer) clearTimeout(state.quotaDebounceTimer);
    if (state.turnTooltipShowTimer) clearTimeout(state.turnTooltipShowTimer);
    if (state.turnTooltipHideTimer) clearTimeout(state.turnTooltipHideTimer);
    if (state.ctxTooltipShowTimer) clearTimeout(state.ctxTooltipShowTimer);
    if (state.ctxTooltipHideTimer) clearTimeout(state.ctxTooltipHideTimer);
    if (state.quotaTooltipShowTimer) clearTimeout(state.quotaTooltipShowTimer);
    if (state.quotaTooltipHideTimer) clearTimeout(state.quotaTooltipHideTimer);
    if (state.acctQuotaTooltipShowTimer) clearTimeout(state.acctQuotaTooltipShowTimer);
    if (state.acctQuotaTooltipHideTimer) clearTimeout(state.acctQuotaTooltipHideTimer);
    if (state.pendingSwitchTimer) clearTimeout(state.pendingSwitchTimer);
    if (state.pendingBatchConfirmTimer) clearTimeout(state.pendingBatchConfirmTimer);
    if (state.batchReadyRetryTimer) clearTimeout(state.batchReadyRetryTimer);
    if (state.batchToastTimer) clearTimeout(state.batchToastTimer);
    if (state.fileToastTimer) clearTimeout(state.fileToastTimer);
    if (state.groupDeleteConfirmTimer) clearTimeout(state.groupDeleteConfirmTimer);
    if (state.smartGraceTimer) clearTimeout(state.smartGraceTimer);
    if (state.groupResizeSnapTimer) clearTimeout(state.groupResizeSnapTimer);
    if (state.convWidthBadgeTimer) clearTimeout(state.convWidthBadgeTimer);
    if (state.convWidthHoverTimer) clearTimeout(state.convWidthHoverTimer);
    if (state.convWidthDragRaf) cancelAnimationFrame(state.convWidthDragRaf);
    if (state.optimisticExpiryTimer) clearTimeout(state.optimisticExpiryTimer);
    if (state.keepAliveDeadlineTimer) clearTimeout(state.keepAliveDeadlineTimer);
    state.keepAliveAutoSweepRunning = false;
    state.keepAliveAutoSweepPending = false;
    if (state.keySettingsTimer) clearTimeout(state.keySettingsTimer);
    if (state.thinkingAutoTimer) clearInterval(state.thinkingAutoTimer);
    try {
      clearPostSendRefreshTimers();
    } catch {}
    try {
      if (state.contextMenuProto?.__aqOrigGet) {
        state.contextMenuProto.get = state.contextMenuProto.__aqOrigGet;
        delete state.contextMenuProto.__aqOrigGet;
        if (state.contextMenuProviderFiber) {
          bumpContextMenuProvider(state.contextMenuProviderFiber);
        }
      }
    } catch {}
    try {
      history.pushState = origPush;
      history.replaceState = origReplace;
    } catch {}
    clearRegisteredListeners();
    try {
      cleanupAccountDrag();
    } catch {}
    try {
      cleanupConversationWidthDrag();
    } catch {}
    try {
      cleanupGroupResizeDrag();
    cleanupUsageStatsDrag();
    } catch {}
    try {
      cleanupConversationPointerDrag();
    } catch {}
    try {
      closeGroupMenu();
      closeGroupCtxMenu();
      closeFileCtxMenu();
      hideFileOpenTooltip();
    } catch {}
    document.documentElement.classList.remove('bleed-contain');
    document.documentElement.style.removeProperty('--aq-conv-max-width');
    document.querySelectorAll('[data-testid="conversation-view"].aq-conv-width-armed').forEach((el) => {
      el.classList.remove('aq-conv-width-armed');
    });
    document.querySelectorAll('.aq-conv-width-resizer').forEach((el) => el.remove());
    document.getElementById('aq-hidden-ka-style')?.remove();
    state.optimisticRunningById.clear();
    state.turnConfirmedPeakMsByKey.clear();
    state.nonDaemonBgTaskCids.clear();
    state.keepAliveClaims.clear();
    state.keepAliveRunningPools.clear();
    state.keepAliveResetJitterByTs.clear();
    state.keepAlivePoolWakeAfterByKey.clear();
    state.activeKeepAliveCids.clear();
    state.hiddenKeepAliveCids.clear();
    state.smartStableMap.clear();
    state.trajMetaById = Object.create(null);
    state.localViewedAtById = Object.create(null);
    state.localUserInputAtById = Object.create(null);
    state.localRenamedTitleById = Object.create(null);
    state.groups = [];
    state.accounts = [];
    state.turnsPayload = null;
    state.latestSidebarDomInfo = null;
    state.contextMenuProviderFiber = null;
    state.contextMenuProto = null;
    state.observedFooterBox = null;
    state.observedResizeFooter = null;
    state.turnTooltipAnchor = null;
    state.ctxTooltipAnchor = null;
    state.quotaTooltipAnchor = null;
    state.i18nTextCache = null;
    state.i18nAttrCache = null;
    state.i18nCtrlSigCache = null;
    document.getElementById('aq-codex-theme')?.remove();
    document.getElementById('aq-style')?.remove();
    document.getElementById('aq-detach-boot-style')?.remove();
    document.getElementById('aq-context-chip')?.remove();
    document.getElementById('aq-quota-chip')?.remove();
    document.getElementById('aq-context-tooltip')?.remove();
    document.getElementById('aq-quota-tooltip')?.remove();
    closeKeySettingsModal();
    document.getElementById('aq-acct-quota-tooltip')?.remove();
    document.getElementById('aq-batch-wake-panel')?.remove();
    document.getElementById('aq-batch-toast')?.remove();
    document.getElementById('aq-file-toast')?.remove();
    document.getElementById('aq-file-open-tooltip')?.remove();
    clearWindowActionToast();
    if (state.quota401RetryTimer) {
      clearTimeout(state.quota401RetryTimer);
      state.quota401RetryTimer = null;
    }
    clearDetachedNavTimers();
    state.nativeRouter = null;
    if (state.reduxSyncTimer) {
      clearTimeout(state.reduxSyncTimer);
      state.reduxSyncTimer = null;
    }
    if (typeof state.reduxUnsubscribe === 'function') {
      try {
        state.reduxUnsubscribe();
      } catch {}
    }
    state.reduxUnsubscribe = null;
    state.nativeReduxStore = null;
    state.lastReduxSummariesRef = null;
    state.lastReduxExtSummariesRef = null;
    state.lastReduxProjectsRef = null;
    state.hasReduxTrajSource = false;
    state.detachedCascadeIds.clear();
    state.titlebarDetachBtnEl = null;
    state.titlebarDetachSig = '';
    document.querySelectorAll('[data-aq-titlebar-detach-btn]').forEach((el) => el.remove());
    document.getElementById('aq-titlebar-tooltip')?.remove();
    document.querySelectorAll('[data-aq-mac-no-inset]').forEach((el) => el.removeAttribute('data-aq-mac-no-inset'));
    document.documentElement?.removeAttribute?.('data-aq-detached-chat');
    document.documentElement?.removeAttribute?.('data-aq-platform');
    document.getElementById('aq-turn-tooltip')?.remove();
    hideQuotaCapTooltip();
    document.getElementById('aq-qcap-tooltip')?.remove();
    document.getElementById('aq-usage-stats-modal')?.remove();
    document.querySelectorAll('[data-testid="sidebar-navigation-items"]').forEach((el) => {
      el.removeAttribute('data-aq-nav-inline');
    });
    document.querySelectorAll('[data-aq-nav-slot]').forEach((el) => el.removeAttribute('data-aq-nav-slot'));
    document.querySelectorAll('[data-aq-nav-wrap]').forEach((el) => el.removeAttribute('data-aq-nav-wrap'));
    document.querySelectorAll('[data-aq-nav-control]').forEach((el) => el.removeAttribute('data-aq-nav-control'));
    document.querySelectorAll('[data-aq-nav-active]').forEach((el) => el.removeAttribute('data-aq-nav-active'));
    document.querySelectorAll('[data-aq-nav-title]').forEach((el) => {
      el.removeAttribute('title');
      el.removeAttribute('data-aq-nav-title');
    });
    document.getElementById('aq-sidebar-tabs-row')?.remove();
    document.getElementById('aq-sidebar-tabs')?.remove();
    document.getElementById('aq-conv-groups')?.remove();
    document.getElementById('aq-group-row-btn')?.remove();
    document.getElementById('aq-group-menu')?.remove();
    document.getElementById('aq-grp-ctx-menu')?.remove();
    document.getElementById('aq-file-ctx-menu')?.remove();
    document.getElementById('aq-conv-drag-ghost')?.remove();
    if (state.projScrollEl) {
      state.projScrollEl.classList.remove('aq-proj-scrolled');
      if (state.onProjScroll) {
        state.projScrollEl.removeEventListener('scroll', state.onProjScroll);
      }
      state.projScrollEl = null;
      state.onProjScroll = null;
    }
    document.querySelectorAll('[data-aq-pinned-new-grp]').forEach((el) => el.remove());
    document.querySelectorAll('[data-aq-proj-card]').forEach((el) => el.remove());
    document.querySelectorAll('[data-aq-slim-thumb]').forEach((el) => el.remove());
    document.querySelectorAll('.bg-sidebar[data-aq-tab]').forEach((el) => {
      el.removeAttribute('data-aq-tab');
      el.style.removeProperty('--aq-pinned-height');
      el.style.removeProperty('--aq-pinned-offset');
    });
    document.querySelectorAll('[data-aq-row-grp-btn]').forEach((el) => el.remove());
    document.querySelectorAll('[data-aq-no-project]').forEach((el) => el.removeAttribute('data-aq-no-project'));
    document.querySelectorAll('[data-aq-native-menu-ext]').forEach((el) => el.remove());
    document.querySelectorAll('[data-aq-settings-ext]').forEach((el) => el.remove());
    forEachLiveMentionProvider((prov) => {
      try {
        prov.__aqMentionRestore?.();
      } catch {}
    });
    if (state.mentionConvCat) {
      try {
        state.mentionConvCat.showItemsInline = false;
        delete state.mentionConvCat.getInstantItems;
      } catch {}
      state.mentionConvCat = null;
    }
    document.documentElement?.removeAttribute?.('data-aq-hide-collapsed-grp-count');
    document.documentElement?.removeAttribute?.('data-aq-quota-theme');
    document.querySelectorAll('[data-aq-menu-open]').forEach((el) => el.removeAttribute('data-aq-menu-open'));
    if (state.compatCheckTimer) {
      clearTimeout(state.compatCheckTimer);
      state.compatCheckTimer = null;
    }
    if (state.compatConfirmTimer) {
      clearTimeout(state.compatConfirmTimer);
      state.compatConfirmTimer = null;
    }
    if (state.compatCopyTimer) {
      clearTimeout(state.compatCopyTimer);
      state.compatCopyTimer = null;
    }
    document.getElementById('aq-compat-fallback-pill')?.remove();
    document.querySelectorAll('[data-aq-turn-usage]').forEach((el) => el.remove());
    if (state.restoreInputFocusCleanup) {
      try {
        state.restoreInputFocusCleanup();
      } catch {}
      state.restoreInputFocusCleanup = null;
    }
    resetThinkingTranslateState();
    if (window.__aq_active_token === INSTANCE_TOKEN) {
      daemonTopicHandlers.clear();
      delete window.__aq_active_token;
      delete window.__aqDispatch;
      delete window.__aqGetWatchedCascadeId;
      delete window.__aqGetCompatReport;
      delete window.__aqRestoreInputFocus;
      delete window.__aqFallbackOpenConversation;
      delete window.__aqHydrated;
      delete window.__aq_version;
      delete window.__aqLastFocusAt;
      delete window.__aqCleanup;
    }
  };
  window.__aqCleanupRegistry.push(cleanupInstance);
  window.__aqCleanup = cleanupInstance;

  window.__aqHydrated = false;
  window.__aq_version = INJECT_VERSION;
  window.__aqLastFocusAt = typeof document.hasFocus === 'function' && document.hasFocus() ? Date.now() : 0;
  ensureWebContextMenuMode();
  ensureMentionProvidersPatched();
  applyQuotaColorThemeAttr(state.quotaColorTheme);
  applyDetachedChatMode(state.detachedChatMode, { persist: false, notifyDaemon: false });
  checkRoute();
  scheduleHostCompatibilityCheck(5500);
  void fetchQuota({ force: false, includeUserStatus: true }).then(() => {
    if (!document.hidden) {
      void fetchQuota({ force: true, immediate: true });
    }
  });
  void refreshTrajectoryMetadata(true);
}
