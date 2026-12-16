import {
  getLsCsrfToken,
  renderFileOpenSelectOptionsHtml,
  renderHtmlOpenSelectOptionsHtml,
  renderQuotaColorThemeOptionsHtml,
  requestDetachConversation,
  setFileOpenDefaultPref,
  setHtmlOpenDefaultPref,
  setQuotaColorThemePref,
  setShowClaudeQuotaPref,
  setShowCollapsedGroupCountPref,
  syncCollapsedGroupCountSwitchesInPlace,
  syncFileOpenDefaultControlsInPlace,
  syncHtmlOpenDefaultControlsInPlace,
  syncQuotaColorThemeControlsInPlace,
  syncShowClaudeQuotaSwitchesInPlace,
  tryNativeSpaNavigateToConversation,
} from './compat-window-files.js';
import {
  applyUiTranslations,
} from './i18n-dom.js';
import {
  SVG_CHEVRON,
  SVG_CLOSE,
  SVG_EDIT,
  SVG_FOLDER_PLUS,
  SVG_PLUS,
  SVG_POPOUT,
} from './icons.js';
import {
  COMPOSER_BUSY_SELECTOR,
  DEFAULT_CONV_WIDTH,
  INSTANCE_TOKEN,
  MAX_CONV_WIDTH,
  MIN_CONV_WIDTH,
  OPTIMISTIC_SEND_GRACE_MS,
  callDaemon,
  escapeHtml,
  isInstanceAlive,
  scheduleRender,
  state,
} from './runtime.js';
import {
  openGroupMenu,
  renderSidebarGroupsPanel,
  triggerNewTopFolder,
} from './sidebar-groups-ui.js';
import {
  hasActiveConversationAsyncWork,
} from './turns-thinking.js';
import {
  cancelActiveScrollRestore,
  extractCascadeId,
  findSidebarRoot,
  getReactFiberFromElement,
  sendUiPrefsAction,
} from './ui-helpers.js';



function isContextMenuFeatureProvider(fiber) {
  const v = fiber?.memoizedProps?.value;
  if (!v || typeof v !== 'object' || typeof v.get !== 'function' || !(v.getCache instanceof Map)) {
    return false;
  }
  try {
    const cms = v.get('contextMenuSystem');
    return Boolean(cms && typeof cms === 'object');
  } catch {
    return false;
  }
}

function findContextMenuFeatureProvider() {
  const startNodes = [
    document.querySelector('[data-testid="conversation-row-sidebar"]'),
    findSidebarRoot(),
  ];
  for (let i = 0; i < startNodes.length; i++) {
    let fib = getReactFiberFromElement(startNodes[i]);
    while (fib) {
      if (isContextMenuFeatureProvider(fib)) return fib;
      fib = fib.return;
    }
  }
  const rootFib = getReactFiberFromElement(document.getElementById('root'));
  if (!rootFib) return null;
  const queue = [rootFib];
  for (let seen = 0; queue.length > 0 && seen < 120; seen++) {
    const cur = queue.shift();
    if (!cur) continue;
    if (isContextMenuFeatureProvider(cur)) return cur;
    if (cur.child) queue.push(cur.child);
    if (cur.sibling) queue.push(cur.sibling);
  }
  return null;
}

export function bumpContextMenuProvider(provFiber) {
  const val = provFiber?.memoizedProps?.value;
  try {
    val?.getCache?.delete('contextMenuSystem');
  } catch {}
  let ms = provFiber?.return?.memoizedState;
  while (ms) {
    if (typeof ms.memoizedState === 'number' && typeof ms.queue?.dispatch === 'function') {
      try {
        ms.queue.dispatch((prev) => (typeof prev === 'number' ? prev + 1 : 1));
        return true;
      } catch {
        return false;
      }
    }
    ms = ms.next;
  }
  return false;
}

/**
 * 禁用 Electron 原生 NSMenu 右键，切回页面 DOM ContextMenu 以便完整汉化菜单与子菜单。
 */
export function ensureWebContextMenuMode() {
  if (state.contextMenuPatched) return true;
  const provFiber = findContextMenuFeatureProvider();
  const val = provFiber?.memoizedProps?.value;
  if (!val) return false;
  const proto = Object.getPrototypeOf(val);
  if (!proto || typeof proto.get !== 'function') return false;
  if (!proto.__aqOrigGet) {
    const origGet = proto.get;
    proto.__aqOrigGet = origGet;
    proto.get = function (name) {
      const res = origGet.call(this, name);
      if (name === 'contextMenuSystem' && res && typeof res === 'object' && res.enabled && res.useNativeMenu) {
        return { ...res, useNativeMenu: false };
      }
      return res;
    };
  }
  state.contextMenuProto = proto;
  state.contextMenuProviderFiber = provFiber;
  bumpContextMenuProvider(provFiber);
  state.contextMenuPatched = true;
  return true;
}

function saveAutoUnpinnedCids() {
  try {
    localStorage.setItem('aq_auto_unpinned_cids_v1', JSON.stringify([...state.autoUnpinnedCids]));
  } catch {}
}

export function markAutoUnpinned(cidLower) {
  if (!cidLower || state.autoUnpinnedCids.has(cidLower)) return;
  state.autoUnpinnedCids.add(cidLower);
  saveAutoUnpinnedCids();
}

export function unmarkAutoUnpinned(cidLower) {
  if (!cidLower || !state.autoUnpinnedCids.has(cidLower)) return;
  state.autoUnpinnedCids.delete(cidLower);
  saveAutoUnpinnedCids();
}

async function updateConversationAnnotationPinnedRpc(cascadeId, pinned) {
  try {
    const csrf = getLsCsrfToken();
    const res = await fetch('/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
      },
      body: JSON.stringify({
        cascadeIds: [cascadeId],
        annotations: { pinned: Boolean(pinned) },
        mergeAnnotations: true,
      }),
    });
    if (res.ok) {
      const meta = state.trajMetaById[String(cascadeId || '').toLowerCase()];
      if (meta) meta.pinned = Boolean(pinned);
      return true;
    }
  } catch {}
  return false;
}

async function updateConversationAnnotationTitleRpc(cascadeId, title) {
  try {
    const csrf = getLsCsrfToken();
    const res = await fetch('/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
      },
      body: JSON.stringify({
        cascadeIds: [cascadeId],
        annotations: { title },
        mergeAnnotations: true,
      }),
    });
    return Boolean(res.ok);
  } catch {}
  return false;
}

export function getGroupConvRowScope(rowEl) {
  if (!rowEl) return '';
  if (rowEl.hasAttribute?.('data-aq-smart-item')) return 'active';
  if (rowEl.hasAttribute?.('data-aq-recent-cid')) return 'recent';
  const gid = rowEl.getAttribute?.('data-aq-grp-gid') || '';
  return gid ? `group:${gid}` : '';
}

export function renderConvRenameFormHtml(cid, title, extraAttr = '') {
  return `
    <div class="aq-grp-inline-form aq-conv-rename-form" data-aq-conv-rename-form="${escapeHtml(cid)}"${extraAttr ? ` ${extraAttr}` : ''}>
      <input type="text" class="aq-grp-input" data-aq-conv-rename-input="${escapeHtml(cid)}" maxlength="120" value="${escapeHtml(title)}" />
      <button type="button" class="aq-grp-mini-btn is-primary" data-aq-conv-rename-ok="${escapeHtml(cid)}">保存</button>
      <button type="button" class="aq-grp-mini-btn" data-aq-conv-rename-cancel="1">取消</button>
    </div>
  `;
}

function resolveFallbackConvRenameScope(cidLower) {
  if (!cidLower) return 'recent';
  for (let i = 0; i < state.groups.length; i++) {
    const g = state.groups[i];
    if (g.collapsed) continue;
    const items = Array.isArray(g.items) ? g.items : [];
    if (items.some((it) => String(it?.cascadeId || '').toLowerCase() === cidLower)) {
      return `group:${g.id}`;
    }
  }
  const panel = document.getElementById('aq-conv-groups');
  if (panel?.querySelector?.(`[data-aq-smart-cid="${cidLower}"]`)) {
    return 'active';
  }
  return 'recent';
}

export function isConvRenamingRow(cidLower, scope) {
  const cur = state.convRenaming;
  if (!cur || !cidLower || cur.cidLower !== cidLower) return false;
  return cur.scope === scope;
}

export function startGroupConversationRename(cascadeId, scope = '', fallbackTitle = '') {
  const cid = String(cascadeId || '').trim();
  const cidLower = cid.toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(cidLower)) return false;
  const info = buildConversationInfoById(cidLower);
  const initialTitle = String(
    (info?.title && info.title !== '未命名对话' ? info.title : '') ||
      fallbackTitle ||
      info?.title ||
      ''
  ).trim();
  const resolvedScope = scope || resolveFallbackConvRenameScope(cidLower);
  state.groupsError = '';
  state.groupCreating = false;
  state.groupCreateParentId = '';
  state.groupCreateInitialItem = null;
  state.groupRenamingId = '';
  clearGroupDeleteConfirm();
  state.convRenaming = {
    cid: info?.cascadeId || cid,
    cidLower,
    scope: resolvedScope,
    initialTitle,
  };
  renderSidebarGroupsPanel(true);
  return true;
}

export function cancelGroupConversationRename() {
  if (!state.convRenaming && !state.groupsError) return;
  state.convRenaming = null;
  state.groupsError = '';
  renderSidebarGroupsPanel(true);
}

export function getOptimisticRenamedTitle(cidLower) {
  if (!cidLower) return '';
  const entry = state.localRenamedTitleById[cidLower];
  if (!entry || Date.now() - entry.at >= 120_000) return '';
  return entry.title || '';
}

export async function submitGroupConversationRename(cascadeId, rawTitle) {
  const cid = String(cascadeId || state.convRenaming?.cid || '').trim();
  const cidLower = cid.toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(cidLower)) return;
  const nextTitle = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!nextTitle) {
    state.groupsError = '请输入对话名称';
    renderSidebarGroupsPanel(true);
    return;
  }
  const prevTarget = state.convRenaming;
  state.convRenaming = null;
  state.groupsError = '';
  if (prevTarget && prevTarget.cidLower === cidLower && nextTitle === prevTarget.initialTitle) {
    renderSidebarGroupsPanel(true);
    return;
  }

  const prevLocalRename = state.localRenamedTitleById[cidLower] || null;
  state.localRenamedTitleById[cidLower] = { title: nextTitle, at: Date.now() };
  renderSidebarGroupsPanel(true);

  const ok = await updateConversationAnnotationTitleRpc(cid, nextTitle);
  if (!isInstanceAlive()) return;
  if (!ok) {
    if (prevLocalRename) state.localRenamedTitleById[cidLower] = prevLocalRename;
    else delete state.localRenamedTitleById[cidLower];
    state.groupsError = '重命名对话失败，请稍后重试';
    renderSidebarGroupsPanel(true);
    return;
  }

  if (state.trajMetaById[cidLower]) {
    state.trajMetaById[cidLower].title = nextTitle;
  } else {
    state.trajMetaById[cidLower] = { cascadeId: cid, title: nextTitle, isPrimary: true };
  }

  const nativeRows = document.querySelectorAll(
    '.bg-sidebar [data-testid="conversation-row-sidebar"][data-cascade-id]'
  );
  for (let i = 0; i < nativeRows.length; i++) {
    const row = nativeRows[i];
    if (String(row.getAttribute('data-cascade-id') || '').trim().toLowerCase() !== cidLower) continue;
    const anchor = row.querySelector('a[aria-label]');
    if (anchor) anchor.setAttribute('aria-label', nextTitle);
    const titleSpan = row.querySelector('span.truncate');
    if (titleSpan) titleSpan.textContent = nextTitle;
  }

  const groupDiff = {};
  let touchedGroups = false;
  for (let i = 0; i < state.groups.length; i++) {
    const items = state.groups[i]?.items || [];
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      if (String(it?.cascadeId || '').toLowerCase() === cidLower) {
        it.title = nextTitle;
        groupDiff[it.cascadeId] = { title: nextTitle, project: it.project || '' };
        touchedGroups = true;
      }
    }
  }
  if (touchedGroups) {
    state.lastMetaSyncKey = JSON.stringify(groupDiff);
    sendGroupAction({ type: 'sync-meta', metadata: groupDiff });
  }
  renderSidebarGroupsPanel(true);
  void refreshTrajectoryMetadata(true, 0);
}

export function findConversationSidebarRow(cidLower) {
  const rows = document.querySelectorAll(
    '.bg-sidebar [data-testid="conversation-row-sidebar"][data-cascade-id]'
  );
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.closest('[aria-hidden="true"]')) continue;
    if (String(row.getAttribute('data-cascade-id') || '').trim().toLowerCase() === cidLower) {
      return row;
    }
  }
  return null;
}

export function unpinConversationIfPinned(cascadeId) {
  const cid = String(cascadeId || '').trim();
  const cidLower = cid.toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(cidLower)) return false;
  const row = findConversationSidebarRow(cidLower);
  if (row && row.getAttribute('data-pinned') === 'true') {
    const pinBtn = row.querySelector('[data-testid="conversation-pin-button"]');
    if (pinBtn && typeof pinBtn.click === 'function') {
      pinBtn.click();
      return true;
    }
  }
  const meta = state.trajMetaById[cidLower];
  if (meta?.pinned) {
    void updateConversationAnnotationPinnedRpc(meta.cascadeId || cid, false);
    return true;
  }
  return false;
}

export function restorePinConversation(cascadeId) {
  const cid = String(cascadeId || '').trim();
  const cidLower = cid.toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(cidLower)) return false;
  const row = findConversationSidebarRow(cidLower);
  if (row) {
    if (row.getAttribute('data-pinned') === 'true') return true;
    const pinBtn = row.querySelector('[data-testid="conversation-pin-button"]');
    if (pinBtn && typeof pinBtn.click === 'function') {
      pinBtn.click();
      return true;
    }
  }
  const meta = state.trajMetaById[cidLower];
  void updateConversationAnnotationPinnedRpc(meta?.cascadeId || cid, true);
  return true;
}

function collectSubtreeItemCids(rootGroupId) {
  const out = [];
  const queue = [String(rootGroupId || '').trim()];
  const seen = new Set();
  while (queue.length > 0) {
    const gid = queue.shift();
    if (!gid || seen.has(gid)) continue;
    seen.add(gid);
    const grp = state.groups.find((g) => g.id === gid);
    if (grp && Array.isArray(grp.items)) {
      for (let i = 0; i < grp.items.length; i++) {
        const cid = String(grp.items[i]?.cascadeId || '').trim().toLowerCase();
        if (/^[0-9a-f-]{36}$/i.test(cid)) out.push(cid);
      }
    }
    for (let i = 0; i < state.groups.length; i++) {
      if (state.groups[i]?.parentId === gid) {
        queue.push(state.groups[i].id);
      }
    }
  }
  return out;
}

export function sendGroupAction(payload) {
  if (typeof window.__aqRpc !== 'function') return false;
  try {
    const type = String(payload?.type || '');
    const itemCid = String(payload?.item?.cascadeId || '').trim().toLowerCase();
    if (
      itemCid &&
      /^[0-9a-f-]{36}$/i.test(itemCid) &&
      (type === 'add-item' || type === 'move-item' || type === 'create')
    ) {
      state.pendingUnpinCascadeIds.add(itemCid);
    }
    if (type === 'remove-item') {
      const rmCid = String(payload?.cascadeId || '').trim().toLowerCase();
      if (/^[0-9a-f-]{36}$/i.test(rmCid)) {
        state.pendingRestorePinCascadeIds.add(rmCid);
      }
    } else if (type === 'delete') {
      const delCids = collectSubtreeItemCids(payload?.groupId);
      for (let i = 0; i < delCids.length; i++) {
        state.pendingRestorePinCascadeIds.add(delCids[i]);
      }
    }
    return callDaemon('groups', payload || {});
  } catch {
    return false;
  }
}

export const MAX_GROUP_DEPTH = 4;

export function buildGroupTreeIndex(groups) {
  const list = Array.isArray(groups) ? groups : [];
  const byId = new Map();
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (g && g.id) byId.set(g.id, g);
  }

  const childrenByParent = new Map();
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (!g || !g.id) continue;
    const rawParent = String(g.parentId || '').trim();
    const pid = rawParent && rawParent !== g.id && byId.has(rawParent) ? rawParent : '';
    let bucket = childrenByParent.get(pid);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(pid, bucket);
    }
    bucket.push(g);
  }

  const depthById = new Map();
  const totalCountById = new Map();
  const orderedFlat = [];
  const visited = new Set();

  const walk = (parentId, depth) => {
    const kids = childrenByParent.get(parentId) || [];
    const unionCids = new Set();
    for (let i = 0; i < kids.length; i++) {
      const g = kids[i];
      if (visited.has(g.id)) continue;
      visited.add(g.id);
      depthById.set(g.id, depth);
      const directItems = Array.isArray(g.items) ? g.items : [];
      const ownCids = new Set();
      for (let j = 0; j < directItems.length; j++) {
        const cidKey = String(directItems[j]?.cascadeId || '').trim().toLowerCase();
        if (cidKey) ownCids.add(cidKey);
      }
      const entry = {
        group: g,
        depth,
        hasChildren: (childrenByParent.get(g.id) || []).length > 0,
        totalCount: ownCids.size,
      };
      orderedFlat.push(entry);
      const subCids = walk(g.id, depth + 1);
      for (const k of subCids) ownCids.add(k);
      const total = ownCids.size;
      entry.totalCount = total;
      totalCountById.set(g.id, total);
      for (const k of ownCids) unionCids.add(k);
    }
    return unionCids;
  };

  walk('', 0);
  return { byId, childrenByParent, depthById, totalCountById, orderedFlat };
}

export function getNormalizedGroupChildTokens(group, childGroups = []) {
  const items = Array.isArray(group?.items) ? group.items : [];
  const subIds = childGroups.map((cg) => cg.id);
  const subIdSet = new Set(subIds);
  const itemKeys = items
    .map((it) => String(it?.cascadeId || '').trim().toLowerCase())
    .filter(Boolean);
  const itemKeySet = new Set(itemKeys);
  const rawOrder = Array.isArray(group?.childOrder) ? group.childOrder : [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawOrder.length; i++) {
    const tok = String(rawOrder[i] || '').trim();
    if (tok.startsWith('g:')) {
      const sid = tok.slice(2);
      if (subIdSet.has(sid) && !seen.has(tok)) {
        seen.add(tok);
        out.push(tok);
      }
    } else if (tok.startsWith('c:')) {
      const ckey = tok.slice(2).toLowerCase();
      const canon = `c:${ckey}`;
      if (itemKeySet.has(ckey) && !seen.has(canon)) {
        seen.add(canon);
        out.push(canon);
      }
    }
  }
  for (let i = 0; i < subIds.length; i++) {
    const tok = `g:${subIds[i]}`;
    if (!seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  for (let i = 0; i < itemKeys.length; i++) {
    const tok = `c:${itemKeys[i]}`;
    if (!seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

export function getDirectPeerDescriptors(blockEl) {
  if (!blockEl) return [];
  const nodes = blockEl.querySelectorAll(
    ':scope > .aq-grp-children > [data-aq-grp-block], :scope > .aq-grp-children > .aq-grp-item[data-aq-grp-gid]'
  );
  const out = [];
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (el.hasAttribute('data-aq-grp-block')) {
      const gid = el.getAttribute('data-aq-grp-block') || '';
      if (gid) out.push({ kind: 'group', id: gid, token: `g:${gid}`, el });
    } else {
      const cid = el.getAttribute('data-aq-grp-open') || '';
      if (cid) out.push({ kind: 'item', id: cid, token: `c:${cid.toLowerCase()}`, el });
    }
  }
  return out;
}

export function applyOptimisticChildReorder(groupId, movingToken, anchorToken, mode) {
  const grpIdx = state.groups.findIndex((g) => g.id === groupId);
  if (grpIdx < 0 || !movingToken || !anchorToken || movingToken === anchorToken) return;
  const grp = state.groups[grpIdx];
  const childGroups = state.groups.filter((g) => g.parentId === groupId);
  const curOrder = getNormalizedGroupChildTokens(grp, childGroups);
  if (!curOrder.includes(movingToken) || !curOrder.includes(anchorToken)) return;
  const without = curOrder.filter((tok) => tok !== movingToken);
  const tIdx = without.indexOf(anchorToken);
  if (tIdx < 0) return;
  without.splice(mode === 'before' ? tIdx : tIdx + 1, 0, movingToken);
  if (without.every((tok, idx) => tok === curOrder[idx])) return;

  const itemByKey = new Map(
    (Array.isArray(grp.items) ? grp.items : []).map((it) => [
      String(it.cascadeId || '').toLowerCase(),
      it,
    ])
  );
  const nextItems = without
    .filter((tok) => tok.startsWith('c:'))
    .map((tok) => itemByKey.get(tok.slice(2)))
    .filter(Boolean);
  const orderedSubIds = without.filter((tok) => tok.startsWith('g:')).map((tok) => tok.slice(2));
  const subById = new Map(childGroups.map((cg) => [cg.id, cg]));
  let subCursor = 0;
  const nextGroups = state.groups.map((g, idx) => {
    if (idx === grpIdx) {
      return { ...grp, items: nextItems, childOrder: without };
    }
    if (orderedSubIds.length >= 2 && g.parentId === groupId) {
      return subById.get(orderedSubIds[subCursor++]) || g;
    }
    return g;
  });
  state.groups = nextGroups;
  state.cachedGroupsRef = null;
  state.cachedGroupedCids = null;
  renderSidebarGroupsPanel(false);
}

export function applyOptimisticConversationDrop({
  fromGroupId = '',
  toGroupId = '',
  item = null,
  mode = '',
  anchorToken = '',
}) {
  const cidRaw = String(item?.cascadeId || '').trim();
  const cidLower = cidRaw.toLowerCase();
  if (!toGroupId || !cidLower) return;
  const toIdx = state.groups.findIndex((g) => g.id === toGroupId);
  if (toIdx < 0) return;

  const byId = new Map(state.groups.map((g) => [g.id, g]));
  const expandIds = new Set();
  let cur = byId.get(toGroupId);
  while (cur && !expandIds.has(cur.id)) {
    expandIds.add(cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }

  const movingToken = `c:${cidLower}`;
  const targetGrp = state.groups[toIdx];
  const targetChildGroups = state.groups.filter((cg) => cg.parentId === toGroupId);
  const curOrder = getNormalizedGroupChildTokens(targetGrp, targetChildGroups);
  const isExisting = curOrder.includes(movingToken);
  let nextOrder = curOrder;
  if (
    (mode === 'before' || mode === 'after') &&
    anchorToken &&
    anchorToken !== movingToken &&
    curOrder.includes(anchorToken)
  ) {
    const without = curOrder.filter((tok) => tok !== movingToken);
    const tIdx = without.indexOf(anchorToken);
    if (tIdx >= 0) {
      without.splice(mode === 'before' ? tIdx : tIdx + 1, 0, movingToken);
      nextOrder = without;
    }
  } else if (!isExisting) {
    nextOrder = [...curOrder, movingToken];
  }

  const itemByKey = new Map(
    (Array.isArray(targetGrp.items) ? targetGrp.items : []).map((it) => [
      String(it.cascadeId || '').toLowerCase(),
      it,
    ])
  );
  const prevItem = itemByKey.get(cidLower);
  itemByKey.set(cidLower, {
    ...(prevItem || {}),
    cascadeId: prevItem?.cascadeId || cidRaw,
    title: item?.title || prevItem?.title || '未命名对话',
    project: item?.project ?? prevItem?.project ?? '',
  });
  const nextTargetItems = nextOrder
    .filter((tok) => tok.startsWith('c:'))
    .map((tok) => itemByKey.get(tok.slice(2)))
    .filter(Boolean);

  const nextGroups = state.groups.map((g) => {
    if (fromGroupId && fromGroupId !== toGroupId && g.id === fromGroupId) {
      const filteredItems = (Array.isArray(g.items) ? g.items : []).filter(
        (it) => String(it.cascadeId || '').toLowerCase() !== cidLower
      );
      const filteredOrder = Array.isArray(g.childOrder)
        ? g.childOrder.filter((tok) => tok !== movingToken)
        : [];
      return { ...g, items: filteredItems, childOrder: filteredOrder };
    }
    if (g.id === toGroupId) {
      return {
        ...g,
        collapsed: false,
        items: nextTargetItems,
        childOrder: nextOrder,
      };
    }
    if (expandIds.has(g.id) && g.collapsed) {
      return { ...g, collapsed: false };
    }
    return g;
  });

  state.groupsCollapsedSection = false;
  state.groups = nextGroups;
  state.cachedGroupsRef = null;
  state.cachedGroupedCids = null;
  renderSidebarGroupsPanel(false);
}

export function isGroupDescendant(groups, ancestorId, targetId) {
  if (!ancestorId || !targetId) return false;
  if (ancestorId === targetId) return true;
  const byId = new Map((groups || []).map((g) => [g.id, g]));
  const visited = new Set();
  let cur = byId.get(targetId);
  while (cur && cur.parentId && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (cur.parentId === ancestorId) return true;
    cur = byId.get(cur.parentId);
  }
  return false;
}

export function getGroupSubtreeHeight(childrenByParent, rootId) {
  const visited = new Set([rootId]);
  const dfs = (id) => {
    const kids = childrenByParent.get(id) || [];
    let maxH = 0;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (visited.has(k.id)) continue;
      visited.add(k.id);
      maxH = Math.max(maxH, 1 + dfs(k.id));
    }
    return maxH;
  };
  return dfs(rootId);
}

function getGroupedCidSet() {
  if (state.cachedGroupedCids && state.cachedGroupsRef === state.groups) {
    return state.cachedGroupedCids;
  }
  const set = new Set();
  for (let i = 0; i < state.groups.length; i++) {
    const items = state.groups[i]?.items || [];
    for (let j = 0; j < items.length; j++) {
      const itemCid = String(items[j]?.cascadeId || '').trim().toLowerCase();
      if (itemCid) set.add(itemCid);
    }
  }
  state.cachedGroupsRef = state.groups;
  state.cachedGroupedCids = set;
  return set;
}

export function isConversationGrouped(cascadeId) {
  const cid = String(cascadeId || '').trim().toLowerCase();
  if (!cid) return false;
  return getGroupedCidSet().has(cid);
}

export function isNonProjectSectionId(secId) {
  if (!secId) return true;
  return (
    secId === 'pinned' ||
    secId === 'standalone' ||
    secId === 'all' ||
    secId === 'main-section-header' ||
    secId === 'section-coordinator' ||
    secId.startsWith('convgroup:') ||
    secId.startsWith('status-') ||
    secId.startsWith('location-')
  );
}

export function readNativeSidebarProjectIndex(sidebar) {
  try {
    const root = sidebar || findSidebarRoot();
    const convList = root?.querySelector?.('[data-testid="conversation-list-sidebar"]');
    if (!convList) {
      return state.cachedNativeProjIndex || { hasFiberItems: false, projectByCid: new Map(), standaloneCids: new Set() };
    }
    let fib = getReactFiberFromElement(convList);
    let items = null;
    for (let i = 0; fib && i < 18; i++, fib = fib.return) {
      if (Array.isArray(fib.memoizedProps?.items)) {
        items = fib.memoizedProps.items;
        break;
      }
    }
    if (!items) {
      return state.cachedNativeProjIndex || { hasFiberItems: false, projectByCid: new Map(), standaloneCids: new Set() };
    }
    if (items === state.cachedNativeItemsRef && state.cachedNativeProjIndex) {
      return state.cachedNativeProjIndex;
    }
    const headerLabelByGroup = new Map();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it?.type === 'header' && typeof it.id === 'string' && it.label) {
        const gid = it.id.startsWith('header-') ? it.id.slice(7) : it.id;
        if (!isNonProjectSectionId(gid)) {
          headerLabelByGroup.set(gid, String(it.label).trim());
        }
      }
    }
    const projectByCid = new Map();
    const standaloneCids = new Set();
    let currentSectionId = '';
    let currentSectionHeaderLabel = '';
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it?.type === 'header' && typeof it.id === 'string') {
        const gid = it.id.startsWith('header-') ? it.id.slice(7) : it.id;
        currentSectionId = gid;
        currentSectionHeaderLabel = isNonProjectSectionId(gid) ? '' : String(it.label || '').trim();
        continue;
      }
      if (it?.type !== 'row' || !it.cascadeId) continue;
      const cidLower = String(it.cascadeId).trim().toLowerCase();
      const gid = String(it.groupId || it.folderId || '').trim();
      // 仅当会话明确属于 standalone 分区时才标为无项目；按状态/全部/置顶等非项目分组不得覆盖 Redux 项目归属
      if (gid === 'standalone' || (!gid && currentSectionId === 'standalone')) {
        if (!projectByCid.has(cidLower)) {
          standaloneCids.add(cidLower);
        }
      } else if (gid && headerLabelByGroup.has(gid)) {
        projectByCid.set(cidLower, headerLabelByGroup.get(gid));
        standaloneCids.delete(cidLower);
      } else if (!isNonProjectSectionId(gid) && currentSectionHeaderLabel) {
        projectByCid.set(cidLower, currentSectionHeaderLabel);
        standaloneCids.delete(cidLower);
      }
    }
    const next = { hasFiberItems: true, projectByCid, standaloneCids };
    state.cachedNativeItemsRef = items;
    state.cachedNativeProjIndex = next;
    return next;
  } catch {
    return state.cachedNativeProjIndex || { hasFiberItems: false, projectByCid: new Map(), standaloneCids: new Set() };
  }
}

function findNearestProjectHeaderAbove(row) {
  try {
    const sidebar = row?.closest?.('.bg-sidebar');
    if (!sidebar) return '';
    const secId = row.closest('[data-sidebar-section-id]')?.getAttribute('data-sidebar-section-id') || '';
    if (secId === 'standalone') return '';
    if (secId && !isNonProjectSectionId(secId)) {
      const hdrBtn = sidebar.querySelector(
        `[data-sidebar-section-drop-id="${CSS.escape(secId)}"] [data-project-label]`
      );
      const hdrLabel = String(hdrBtn?.getAttribute('data-project-label') || '').trim();
      if (hdrLabel) return hdrLabel;
    }
    const cidLower = String(row.getAttribute('data-cascade-id') || '').trim().toLowerCase();
    if (cidLower) {
      const idx = readNativeSidebarProjectIndex(sidebar);
      if (idx.standaloneCids.has(cidLower)) return '';
      const mapped = idx.projectByCid.get(cidLower);
      if (mapped) return mapped;
      if (idx.hasFiberItems) return '';
    }
    const rowTop = row.getBoundingClientRect().top;
    const glyphs = sidebar.querySelectorAll('[data-project-glyph]');
    let bestText = '';
    let bestTop = -Infinity;
    for (let i = 0; i < glyphs.length; i++) {
      const g = glyphs[i];
      if (g.closest('[data-testid="conversation-row-sidebar"]')) continue;
      const rect = g.getBoundingClientRect();
      if (rect.height <= 0 || rect.top > rowTop + 2) continue;
      if (rect.top > bestTop) {
        const text = String(g.parentElement?.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) {
          bestTop = rect.top;
          bestText = text;
        }
      }
    }
    return bestText;
  } catch {
    return '';
  }
}

export function extractRowConversationInfo(row) {
  const cascadeId = String(row?.getAttribute?.('data-cascade-id') || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(cascadeId)) return null;
  const anchor = row.querySelector('a[aria-label]');
  const titleSpan = row.querySelector('span.truncate');
  const cidLower = cascadeId.toLowerCase();
  const cached = state.trajMetaById[cidLower] || null;
  const localRename = state.localRenamedTitleById[cidLower] || null;
  const domTitle = String(anchor?.getAttribute('aria-label') || titleSpan?.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (localRename && domTitle === localRename.title) {
    delete state.localRenamedTitleById[cidLower];
  }
  const freshLocalTitle =
    localRename && Date.now() - localRename.at < 120_000 ? localRename.title : '';
  const title = String(freshLocalTitle || domTitle || cached?.title || '')
    .replace(/\s+/g, ' ')
    .trim();
  const project = String(
    row.getAttribute('data-subtext') || findNearestProjectHeaderAbove(row) || cached?.project || ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  return {
    cascadeId,
    title: title || '未命名对话',
    project,
  };
}

export function navigateToConversation(cascadeId) {
  const cid = String(cascadeId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(cid)) return;
  if (extractCascadeId().toLowerCase() === cid.toLowerCase()) return;
  if (tryNativeSpaNavigateToConversation(cid)) return;
  try {
    window.history.pushState({}, '', `/c/${encodeURIComponent(cid)}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  } catch {
    window.location.pathname = `/c/${encodeURIComponent(cid)}`;
  }
}

function extractProjectBasenameFromWorkspace(ws) {
  const uri = String(ws?.workspaceFolderAbsoluteUri || ws?.gitRootAbsoluteUri || '').trim();
  if (uri) {
    const cleaned = uri.replace(/^file:\/\//i, '').replace(/[\\/]+$/, '');
    const seg = cleaned.split(/[\\/]/).pop() || '';
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  }
  const repo = String(ws?.repository?.computedName || '').trim();
  if (repo) return repo.split('/').pop() || repo;
  return '';
}

export function syncGroupedConversationMetadata(domInfo = null) {
  if (!state.groups.length) return;
  const needed = new Set();
  for (let i = 0; i < state.groups.length; i++) {
    const items = state.groups[i]?.items || [];
    for (let j = 0; j < items.length; j++) {
      const cid = String(items[j]?.cascadeId || '').toLowerCase();
      if (cid) needed.add(cid);
    }
  }
  if (!needed.size) return;

  if (domInfo && typeof domInfo === 'object') {
    for (const [key, info] of Object.entries(domInfo)) {
      if (!info) continue;
      const prev = state.trajMetaById[key] || {};
      state.trajMetaById[key] = {
        ...prev,
        title: info.title || prev.title || '',
        project: info.project || prev.project || '',
      };
    }
  } else {
    const rows = document.querySelectorAll('[data-testid="conversation-row-sidebar"][data-cascade-id]');
    for (let i = 0; i < rows.length; i++) {
      const info = extractRowConversationInfo(rows[i]);
      if (info) {
        const key = info.cascadeId.toLowerCase();
        const prev = state.trajMetaById[key] || {};
        state.trajMetaById[key] = {
          ...prev,
          title: info.title || prev.title || '',
          project: info.project || prev.project || '',
        };
      }
    }
  }

  const diff = {};
  let hasDiff = false;
  for (let i = 0; i < state.groups.length; i++) {
    const items = state.groups[i]?.items || [];
    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      const cid = String(item?.cascadeId || '').toLowerCase();
      const fresh = state.trajMetaById[cid];
      if (!fresh) continue;
      const nextTitle = fresh.title && fresh.title !== '未命名对话' ? fresh.title : item.title;
      const nextProject = fresh.project || item.project || '';
      if (nextTitle !== item.title || nextProject !== (item.project || '')) {
        diff[item.cascadeId] = { title: nextTitle, project: nextProject };
        hasDiff = true;
      }
    }
  }
  if (!hasDiff) return;
  const syncKey = JSON.stringify(diff);
  if (syncKey === state.lastMetaSyncKey) return;
  state.lastMetaSyncKey = syncKey;
  sendGroupAction({ type: 'sync-meta', metadata: diff });
}

export function saveSmartGroupCollapsed() {
  try {
    localStorage.setItem(
      'aq_smart_groups_collapsed_v1',
      JSON.stringify({
        active: state.smartActiveCollapsed,
        folders: state.foldersCollapsed,
        recent: state.recentCollapsed,
      })
    );
  } catch {}
}

export function clampGroupsBodyHeight(rawHeight, panelEl = null) {
  const panel = panelEl || document.getElementById('aq-conv-groups');
  const panelTop = panel?.getBoundingClientRect?.().top ?? 150;
  const maxH = Math.max(120, Math.floor(window.innerHeight - panelTop - 160));
  const minH = 64;
  return Math.max(minH, Math.min(maxH, Math.round(rawHeight)));
}

export function saveGroupsBodyHeight(heightPx) {
  state.groupsBodyHeight = heightPx > 0 ? Math.round(heightPx) : 0;
  try {
    if (state.groupsBodyHeight > 0) {
      localStorage.setItem('aq_groups_body_height_v1', String(state.groupsBodyHeight));
    } else {
      localStorage.removeItem('aq_groups_body_height_v1');
    }
  } catch {}
}

export function cleanupGroupResizeDrag({ commit = false } = {}) {
  const drag = state.groupResizeDrag;
  if (!drag) return;
  state.groupResizeDrag = null;
  document.body.classList.remove('aq-resizing-groups');
  if (drag.resizerEl?.isConnected) {
    drag.resizerEl.classList.remove('is-resizing');
    const badge = drag.resizerEl.querySelector('[data-aq-grp-resizer-badge]');
    if (badge) badge.textContent = '';
  }
  const bodyEl = drag.bodyEl;
  if (!bodyEl?.isConnected) return;

  if (commit && drag.moved) {
    const capH = drag.currentHeight;
    saveGroupsBodyHeight(capH);
    bodyEl.style.transition = '';
    bodyEl.style.height = 'auto';
    bodyEl.style.maxHeight = `${capH}px`;
    const naturalH = Math.round(bodyEl.getBoundingClientRect().height);
    if (capH > naturalH + 1) {
      bodyEl.style.height = `${capH}px`;
      void bodyEl.offsetHeight;
      bodyEl.style.transition = 'height 180ms cubic-bezier(0.2, 0.8, 0.2, 1)';
      bodyEl.style.height = `${naturalH}px`;
      if (state.groupResizeSnapTimer) clearTimeout(state.groupResizeSnapTimer);
      state.groupResizeSnapTimer = setTimeout(() => {
        state.groupResizeSnapTimer = null;
        if (bodyEl.isConnected && !state.groupResizeDrag) {
          bodyEl.style.transition = '';
          bodyEl.style.height = 'auto';
        }
      }, 190);
    }
    return;
  }

  bodyEl.style.transition = '';
  bodyEl.style.height = 'auto';
  if (state.groupsBodyHeight > 0) {
    bodyEl.style.maxHeight = `${clampGroupsBodyHeight(state.groupsBodyHeight, drag.panel)}px`;
  } else {
    bodyEl.style.maxHeight = '';
  }
}

export function applyConversationMaxWidthVar(widthPx = state.convMaxWidth) {
  const root = document.documentElement;
  if (!root) return;
  if (!root.classList.contains('bleed-contain')) {
    root.classList.add('bleed-contain');
  }
  const val = widthPx > 0 ? `${Math.round(widthPx)}px` : '100%';
  if (root.style.getPropertyValue('--aq-conv-max-width') !== val) {
    root.style.setProperty('--aq-conv-max-width', val);
  }
}

export function syncConvWidthLocalCache(widthPx) {
  try {
    localStorage.setItem('aq_conv_max_width_v1', widthPx > 0 ? String(widthPx) : 'full');
    if (widthPx > 0) {
      state.convLastCustomWidth = widthPx;
      localStorage.setItem('aq_conv_last_custom_width_v1', String(widthPx));
    }
  } catch {}
}

function saveConversationMaxWidth(widthPx) {
  const clean = widthPx > 0 ? Math.min(MAX_CONV_WIDTH, Math.max(MIN_CONV_WIDTH, Math.round(widthPx))) : 0;
  const mode = clean > 0 ? 'custom' : 'full';
  state.convWidthMode = mode;
  state.convMaxWidth = clean;
  state.uiPrefsMigrated = true;
  applyConversationMaxWidthVar(clean);
  syncConvWidthLocalCache(clean);
  sendUiPrefsAction({ type: 'set-conv-width', mode, width: clean });
}

export function formatConversationWidthLabel(widthPx) {
  if (!widthPx || widthPx <= 0) return '自适应 100%';
  if (Math.round(widthPx) === DEFAULT_CONV_WIDTH) return `${DEFAULT_CONV_WIDTH}px · 默认`;
  return `${Math.round(widthPx)}px`;
}

function findConversationComposerBox(viewEl) {
  if (!viewEl) return null;
  return viewEl.querySelector('#antigravity\\.agentSidePanelInputBox, .surface-composer');
}

export function findActiveConversationColumn(viewEl) {
  if (!viewEl) return null;
  const composer = findConversationComposerBox(viewEl);
  if (composer) {
    const col = composer.closest('[style*="--max-conversation-width"]');
    if (col) return col;
  }
  const candidates = viewEl.querySelectorAll('[style*="--max-conversation-width"]');
  let best = null;
  let bestArea = 0;
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const area = rect.width * rect.height;
    if (area > bestArea) {
      bestArea = area;
      best = el;
    }
  }
  return best;
}

export function computeConversationAvailBounds(viewEl, colEl) {
  const viewRect = viewEl.getBoundingClientRect();
  const parent = colEl?.parentElement || viewEl;
  const parentRect = parent.getBoundingClientRect();
  const pcs = getComputedStyle(parent);
  const padL = parseFloat(pcs.paddingLeft) || 0;
  const padR = parseFloat(pcs.paddingRight) || 0;
  const availLeft = parentRect.left + padL;
  const innerSpan = parentRect.width - padL - padR;
  const hasNavRail = Boolean(viewEl.querySelector?.('[data-testid="conversation-navigator"]'));
  const navReserve = hasNavRail ? 24 : 0;
  const availWidth = Math.max(MIN_CONV_WIDTH, Math.round(innerSpan - navReserve));
  const centerX = availLeft + innerSpan / 2;
  return { viewRect, availLeft, availWidth, centerX };
}

function flashConversationWidthBadge(resizerEl, text) {
  if (!resizerEl) return;
  const badge = resizerEl.querySelector('[data-aq-conv-width-badge]');
  if (!badge) return;
  badge.textContent = text;
  resizerEl.classList.add('is-flash');
  if (state.convWidthBadgeTimer) clearTimeout(state.convWidthBadgeTimer);
  state.convWidthBadgeTimer = setTimeout(() => {
    state.convWidthBadgeTimer = null;
    resizerEl.classList.remove('is-flash');
    if (!resizerEl.classList.contains('is-resizing')) {
      badge.textContent = '';
    }
  }, 900);
}

export function ensureConversationWidthResizers() {
  applyConversationMaxWidthVar(state.convMaxWidth);
  const views = document.querySelectorAll('[data-testid="conversation-view"]');
  for (let i = 0; i < views.length; i++) {
    const viewEl = views[i];
    const composerBox = findConversationComposerBox(viewEl);
    if (!composerBox) continue;
    for (const side of ['left', 'right']) {
      let handle = composerBox.querySelector(`:scope > .aq-conv-width-resizer[data-aq-conv-resizer="${side}"]`);
      if (handle && handle.dataset.aqOwner !== INSTANCE_TOKEN) {
        handle.remove();
        handle = null;
      }
      if (!handle) {
        handle = document.createElement('div');
        handle.className = 'aq-conv-width-resizer';
        handle.dataset.aqOwner = INSTANCE_TOKEN;
        handle.setAttribute('data-aq-conv-resizer', side);
        handle.innerHTML = '<span class="aq-conv-width-badge" data-aq-conv-width-badge="1"></span>';
        handle.addEventListener('pointerenter', () => {
          if (state.convWidthHoverTimer) {
            clearTimeout(state.convWidthHoverTimer);
            state.convWidthHoverTimer = null;
          }
          if (viewEl.classList.contains('aq-conv-width-armed') || state.convWidthDrag) return;
          state.convWidthHoverTimer = setTimeout(() => {
            state.convWidthHoverTimer = null;
            if (handle.isConnected && viewEl.isConnected) {
              viewEl.classList.add('aq-conv-width-armed');
              handle.setAttribute('title', '左右拖动调整会话宽度（拉到边缘自动铺满，双击切换默认/铺满）');
            }
          }, 300);
        });
        handle.addEventListener('pointerleave', () => {
          if (state.convWidthHoverTimer) {
            clearTimeout(state.convWidthHoverTimer);
            state.convWidthHoverTimer = null;
          }
          handle.removeAttribute('title');
          if (!state.convWidthDrag) {
            viewEl.classList.remove('aq-conv-width-armed');
          }
        });
        handle.addEventListener('dblclick', (ev) => {
          if (!viewEl.classList.contains('aq-conv-width-armed')) return;
          ev.preventDefault();
          ev.stopPropagation();
          cleanupConversationWidthDrag();
          const nextW = state.convMaxWidth === DEFAULT_CONV_WIDTH ? 0 : DEFAULT_CONV_WIDTH;
          saveConversationMaxWidth(nextW);
          if (!handle.matches(':hover')) {
            viewEl.classList.remove('aq-conv-width-armed');
          }
          flashConversationWidthBadge(handle, formatConversationWidthLabel(nextW));
        });
        composerBox.appendChild(handle);
      }
    }
  }
}

export function cleanupConversationWidthDrag({ commit = false } = {}) {
  const drag = state.convWidthDrag;
  if (!drag) return;
  state.convWidthDrag = null;
  if (state.convWidthDragRaf) {
    cancelAnimationFrame(state.convWidthDragRaf);
    state.convWidthDragRaf = 0;
  }
  document.body.classList.remove('aq-resizing-conv-width');
  drag.viewEl?.classList?.remove('aq-conv-width-active');
  if (drag.resizerEl?.isConnected) {
    drag.resizerEl.classList.remove('is-resizing');
    const badge = drag.resizerEl.querySelector('[data-aq-conv-width-badge]');
    if (badge) badge.textContent = '';
  }
  if (Array.isArray(drag.targetCols)) {
    for (let i = 0; i < drag.targetCols.length; i++) {
      const entry = drag.targetCols[i];
      if (entry?.el?.isConnected) {
        entry.el.style.setProperty('max-width', entry.origMaxWidth);
      }
    }
  }
  if (commit && drag.moved) {
    saveConversationMaxWidth(drag.currentWidth);
  } else {
    applyConversationMaxWidthVar(state.convMaxWidth);
  }
  if (drag.moved && !drag.resizerEl?.matches?.(':hover')) {
    drag.viewEl?.classList?.remove('aq-conv-width-armed');
  }
}

export function isActiveComposerBusy() {
  const box = document.getElementById('antigravity.agentSidePanelInputBox');
  return Boolean(box && box.querySelector(COMPOSER_BUSY_SELECTOR));
}

export function clearPostSendRefreshTimers() {
  for (let i = 0; i < state.postSendRefreshTimers.length; i++) {
    clearTimeout(state.postSendRefreshTimers[i]);
  }
  state.postSendRefreshTimers.length = 0;
}

export function schedulePostSendTrajectoryRefreshes(delays) {
  clearPostSendRefreshTimers();
  for (let i = 0; i < delays.length; i++) {
    const delay = delays[i];
    const timer = setTimeout(() => {
      const idx = state.postSendRefreshTimers.indexOf(timer);
      if (idx !== -1) state.postSendRefreshTimers.splice(idx, 1);
      if (!document.hidden) {
        void refreshTrajectoryMetadata(false, 400);
      }
    }, delay);
    state.postSendRefreshTimers.push(timer);
  }
}

function scheduleOptimisticExpiry() {
  if (state.optimisticExpiryTimer) {
    clearTimeout(state.optimisticExpiryTimer);
    state.optimisticExpiryTimer = null;
  }
  const now = Date.now();
  let minRemain = 0;
  for (const [key, opt] of state.optimisticRunningById.entries()) {
    if (opt.sawBackendRunning) continue;
    if (now >= opt.until) {
      if (!isActiveComposerBusy() || extractCascadeId().toLowerCase() !== key) {
        state.optimisticRunningById.delete(key);
      }
      continue;
    }
    const remain = opt.until - now + 30;
    if (!minRemain || remain < minRemain) {
      minRemain = remain;
    }
  }
  if (minRemain > 0) {
    state.optimisticExpiryTimer = setTimeout(() => {
      state.optimisticExpiryTimer = null;
      scheduleOptimisticExpiry();
      renderSidebarGroupsPanel();
    }, minRemain);
  }
}

export function markConversationSendStarted(cid) {
  const now = Date.now();
  const rawCid = String(cid || '').trim();
  const cidLower = rawCid.toLowerCase();
  if (!cidLower) {
    state.pendingNewChatSendAt = now;
    schedulePostSendTrajectoryRefreshes([600, 2000]);
    return;
  }
  state.pendingNewChatSendAt = 0;
  if (state.activeScrollRestore?.cidLower === cidLower) {
    cancelActiveScrollRestore({ markReady: true });
  }
  state.optimisticRunningById.set(cidLower, {
    cascadeId: rawCid,
    startedAt: now,
    until: now + OPTIMISTIC_SEND_GRACE_MS,
    sawBackendRunning: false,
  });
  state.localUserInputAtById[cidLower] = now;
  const meta = state.trajMetaById[cidLower];
  if (meta) {
    meta.lastUserInputMs = Math.max(meta.lastUserInputMs || 0, now);
  }
  scheduleOptimisticExpiry();
  schedulePostSendTrajectoryRefreshes([600, 2000]);
  if (state.postSendTurnsTimer) clearTimeout(state.postSendTurnsTimer);
  state.postSendTurnsTimer = setTimeout(() => {
    state.postSendTurnsTimer = null;
    if (state.disposed) return;
    if (extractCascadeId().toLowerCase() === cidLower) {
      callDaemon('turns', { cascadeId: rawCid });
    }
    scheduleRender({ turns: true });
  }, 350);
  renderSidebarGroupsPanel();
}

export function markConversationSendCanceled(cid) {
  const cidLower = String(cid || '').trim().toLowerCase();
  if (cidLower) {
    state.optimisticRunningById.delete(cidLower);
  }
  state.pendingNewChatSendAt = 0;
  scheduleOptimisticExpiry();
  schedulePostSendTrajectoryRefreshes([300, 1200]);
  renderSidebarGroupsPanel();
}

export function collectAllConversationStates(activeCid) {
  const domStatus = Object.create(null);
  const domInfo = Object.create(null);
  const domOrder = Object.create(null);
  const rank = { idle: 0, unread: 1, running: 2, waiting: 3 };
  const rows = document.querySelectorAll('.bg-sidebar [data-testid="conversation-row-sidebar"][data-cascade-id]');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.closest('[aria-hidden="true"]')) continue;
    const cid = String(row.getAttribute('data-cascade-id') || '').toLowerCase();
    if (!cid) continue;
    if (!(cid in domOrder)) domOrder[cid] = i;
    let status = 'idle';
    if (row.querySelector('[data-testid="attention-dot"]')) {
      status = 'waiting';
    } else if (
      row.querySelector('[data-testid="status-loading-spinner"], [data-testid="status-task-running"]')
    ) {
      status = 'running';
    } else if (row.querySelector('[data-testid="status-unread-dot"]')) {
      status = 'unread';
    }
    if (!domStatus[cid] || rank[status] > rank[domStatus[cid]]) {
      domStatus[cid] = status;
    }
    if (!domInfo[cid]) {
      const info = extractRowConversationInfo(row);
      if (info) domInfo[cid] = info;
    }
  }

  const now = Date.now();
  const composerBusy = Boolean(activeCid && isActiveComposerBusy());
  if (composerBusy !== state.wasComposerBusy) {
    const ended = state.wasComposerBusy && !composerBusy;
    state.wasComposerBusy = composerBusy;
    if (ended && !document.hidden) {
      schedulePostSendTrajectoryRefreshes([250]);
    }
  }

  const statusById = Object.create(null);
  const allPrimaryCids = new Set();
  for (const cid of Object.keys(domStatus)) {
    allPrimaryCids.add(cid);
  }
  for (const [cid, meta] of Object.entries(state.trajMetaById)) {
    if (meta?.isPrimary && !meta?.archived) {
      allPrimaryCids.add(cid);
    }
  }
  for (let i = 0; i < state.groups.length; i++) {
    const items = state.groups[i]?.items || [];
    for (let j = 0; j < items.length; j++) {
      const cid = String(items[j]?.cascadeId || '').toLowerCase();
      if (cid) {
        allPrimaryCids.add(cid);
      }
    }
  }
  for (const [cid, opt] of state.optimisticRunningById.entries()) {
    if (!opt.sawBackendRunning && now >= opt.until && !(composerBusy && cid === activeCid)) {
      state.optimisticRunningById.delete(cid);
      continue;
    }
    const meta = state.trajMetaById[cid];
    if (meta && (meta.archived || !meta.isPrimary)) continue;
    allPrimaryCids.add(cid);
  }
  if (composerBusy && activeCid) {
    const activeMeta = state.trajMetaById[activeCid];
    if (!activeMeta || (!activeMeta.archived && activeMeta.isPrimary)) {
      allPrimaryCids.add(activeCid);
    }
  }

  const nativeProjIdx = readNativeSidebarProjectIndex(findSidebarRoot());
  const activeItems = [];
  const recentCandidates = [];
  for (const cid of allPrimaryCids) {
    if (state.hiddenKeepAliveCids.has(cid)) continue;
    const meta = state.trajMetaById[cid] || null;
    if (meta?.archived && !(cid in domStatus)) continue;

    let status = '';
    if (cid in domStatus) {
      status = domStatus[cid] === 'idle' ? '' : domStatus[cid];
    } else if (meta) {
      if (!meta.killed && (meta.waiting || meta.subagentWaiting)) {
        status = 'waiting';
      } else if (!meta.killed && (meta.running || meta.subagentRunning)) {
        status = 'running';
      } else if (meta.markedAsUnread || (meta.lastModifiedMs > 0 && meta.lastModifiedMs > (meta.lastUserViewMs || 0))) {
        status = 'unread';
      }
    }

    if (status === 'unread' && activeCid && cid === activeCid && !meta?.markedAsUnread) {
      status = '';
    }

    const opt = state.optimisticRunningById.get(cid) || null;
    const hasOptimistic = Boolean(opt && !opt.sawBackendRunning && now < opt.until);
    const hasLiveComposer = Boolean(composerBusy && cid === activeCid);
    if ((hasLiveComposer || hasOptimistic) && status !== 'waiting') {
      status = 'running';
    }
    if (status) {
      statusById[cid] = status;
    }

    // Only list primary / sidebar-visible conversations inside smart & recent groups
    const canShowUnindexed = Boolean((hasLiveComposer || hasOptimistic) && (!meta || meta.isPrimary) && !meta?.archived);
    if (!(cid in domStatus) && !(meta?.isPrimary && !meta?.archived) && !canShowUnindexed) continue;
    if (state.hasReduxTrajSource && !meta && !canShowUnindexed) continue;

    const dInfo = domInfo[cid];
    const title =
      (dInfo?.title && dInfo.title !== '未命名对话' ? dInfo.title : '') ||
      meta?.title ||
      dInfo?.title ||
      (canShowUnindexed ? '新对话' : '未命名对话');
    const project = nativeProjIdx.standaloneCids.has(cid)
      ? ''
      : dInfo?.project || nativeProjIdx.projectByCid.get(cid) || meta?.project || '';
    const localInputAt = state.localUserInputAtById[cid] || 0;
    const freshLocalInputMs =
      localInputAt && now - localInputAt < 300_000 ? localInputAt : 0;
    const lastUserInputMs = Math.max(
      meta?.lastUserInputMs || 0,
      opt?.startedAt || 0,
      freshLocalInputMs
    );
    const resolvedItem = {
      cascadeId: dInfo?.cascadeId || meta?.cascadeId || opt?.cascadeId || cid,
      title,
      project,
      status,
      lastModifiedMs: Math.max(meta?.lastModifiedMs || 0, opt?.startedAt || 0),
      lastUserInputMs,
      domIndex: cid in domOrder ? domOrder[cid] : 99999,
    };
    if (status) {
      activeItems.push(resolvedItem);
    }
    recentCandidates.push(resolvedItem);
  }

  const orderPriority = { waiting: 3, unread: 2, running: 1 };
  activeItems.sort((a, b) => {
    const pa = orderPriority[a.status] || 0;
    const pb = orderPriority[b.status] || 0;
    if (pa !== pb) return pb - pa;
    return (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0);
  });

  recentCandidates.sort((a, b) => {
    const ta = a.lastUserInputMs || a.lastModifiedMs || 0;
    const tb = b.lastUserInputMs || b.lastModifiedMs || 0;
    if (tb !== ta) return tb - ta;
    if ((b.lastModifiedMs || 0) !== (a.lastModifiedMs || 0)) {
      return (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0);
    }
    return a.domIndex - b.domIndex;
  });
  const recentItems = recentCandidates.slice(0, 20);
  state.latestSidebarDomInfo = domInfo;

  return { statusById, activeItems, recentItems };
}

function parseTrajectoryTimestampMs(val) {
  if (!val) return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'string') return Date.parse(val) || 0;
  if (typeof val === 'object' && val.seconds != null) {
    const sec = Number(val.seconds);
    const nanos = Number(val.nanos || 0);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.round(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
    }
  }
  return 0;
}

export function findNativeReduxStore() {
  if (state.nativeReduxStore && typeof state.nativeReduxStore.getState === 'function') {
    return state.nativeReduxStore;
  }
  try {
    const rootEl = document.getElementById('root') || document.body?.firstElementChild;
    if (!rootEl) return null;
    const fk = Object.keys(rootEl).find(
      (k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber')
    );
    if (!fk) return null;
    const stack = [{ node: rootEl[fk], depth: 0 }];
    let visited = 0;
    while (stack.length > 0 && visited < 120) {
      const { node, depth } = stack.pop();
      if (!node) continue;
      visited += 1;
      const mp = node.memoizedProps;
      if (mp && typeof mp === 'object') {
        const cand = mp.store || mp.value?.store;
        if (cand && typeof cand.getState === 'function' && typeof cand.subscribe === 'function') {
          state.nativeReduxStore = cand;
          ensureReduxTrajectorySubscription(cand);
          return cand;
        }
      }
      if (node.sibling) stack.push({ node: node.sibling, depth });
      if (node.child && depth < 30) stack.push({ node: node.child, depth: depth + 1 });
    }
  } catch {}
  return null;
}

export function purgeHiddenKeepAliveFromRedux(store = state.nativeReduxStore) {
  if (!store || state.purgingKeepAliveFromRedux || state.disposed) return false;
  const hidden = state.hiddenKeepAliveCids;
  if (!hidden || hidden.size === 0) return false;
  const st = store.getState?.();
  const sums = st?.trajectorySummaries?.summaries;
  const ext = st?.trajectorySummaries?.externalSummaries;
  if (!sums && !ext) return false;
  const toDelete = [];
  for (const cid of hidden) {
    if (sums && Object.prototype.hasOwnProperty.call(sums, cid)) {
      toDelete.push(cid);
    } else if (ext && Object.prototype.hasOwnProperty.call(ext, cid)) {
      toDelete.push(cid);
    }
  }
  if (toDelete.length === 0 || typeof store.dispatch !== 'function') return false;
  state.purgingKeepAliveFromRedux = true;
  try {
    store.dispatch({
      type: 'trajectorySummaries/applyStreamBatch',
      payload: { updates: [], deletes: toDelete },
    });
    return true;
  } catch {
    return false;
  } finally {
    state.purgingKeepAliveFromRedux = false;
  }
}

function ensureReduxTrajectorySubscription(store) {
  if (!store || state.reduxUnsubscribe || state.disposed) return;
  try {
    const st0 = store.getState?.() || {};
    state.lastReduxSummariesRef = st0.trajectorySummaries?.summaries || null;
    state.lastReduxExtSummariesRef = st0.trajectorySummaries?.externalSummaries || null;
    state.lastReduxProjectsRef = st0.sidebarProjects?.projects || null;
    state.reduxUnsubscribe = store.subscribe(() => {
      if (!isInstanceAlive() || state.purgingKeepAliveFromRedux) return;
      let st = store.getState?.() || {};
      let sums = st.trajectorySummaries?.summaries || null;
      let ext = st.trajectorySummaries?.externalSummaries || null;
      const projs = st.sidebarProjects?.projects || null;
      const summaryChanged =
        sums !== state.lastReduxSummariesRef || ext !== state.lastReduxExtSummariesRef;
      if (!summaryChanged && projs === state.lastReduxProjectsRef) {
        return;
      }
      // Synchronously strip keep-alive cascadeIds before Antigravity's OS notification
      // middleware reads `trajectorySummaries.summaries`, silencing both OS notifications
      // and completion sounds without altering any server request.
      if (summaryChanged && purgeHiddenKeepAliveFromRedux(store)) {
        st = store.getState?.() || {};
        sums = st.trajectorySummaries?.summaries || null;
        ext = st.trajectorySummaries?.externalSummaries || null;
      }
      state.lastReduxSummariesRef = sums;
      state.lastReduxExtSummariesRef = ext;
      state.lastReduxProjectsRef = projs;
      if (state.reduxSyncTimer) return;
      state.reduxSyncTimer = setTimeout(() => {
        state.reduxSyncTimer = null;
        if (!isInstanceAlive()) return;
        syncTrajectoryMetadataFromRedux();
      }, 100);
    });
  } catch {}
}

function applyTrajectorySummaryMap(map, projectNameById = null, nonDaemonTaskCids = state.nonDaemonBgTaskCids) {
  const activeCidLower = extractCascadeId().toLowerCase();
  const nextById = Object.create(null);
  const sideQuestionCids = new Set();

  for (const entry of Object.values(map)) {
    const sqIds = entry?.annotations?.sideQuestionCascadeIds;
    if (Array.isArray(sqIds)) {
      for (let i = 0; i < sqIds.length; i++) {
        const sq = String(sqIds[i] || '').trim().toLowerCase();
        if (sq) sideQuestionCids.add(sq);
      }
    }
  }

  for (const [cid, entry] of Object.entries(map)) {
    if (!/^[0-9a-f-]{36}$/i.test(cid) || !entry || typeof entry !== 'object') continue;
    const key = cid.toLowerCase();
    if (state.hiddenKeepAliveCids.has(key)) continue;
    const serverTitle = String(entry.annotations?.title || entry.summary || '')
      .replace(/\s+/g, ' ')
      .trim();
    const localRename = state.localRenamedTitleById[key] || null;
    if (localRename && entry.annotations?.title === localRename.title) {
      delete state.localRenamedTitleById[key];
    }
    const title =
      localRename && Date.now() - localRename.at < 30_000 ? localRename.title : serverTitle;
    const tMeta = entry.trajectoryMetadata || {};
    const projId = String(tMeta.projectId || '').trim();
    const mappedProj =
      projId && projId !== 'outside-of-project' && projectNameById?.get(projId)
        ? projectNameById.get(projId)
        : '';
    const wsList = Array.isArray(entry.workspaces) && entry.workspaces.length > 0
      ? entry.workspaces
      : Array.isArray(tMeta.workspaces)
        ? tMeta.workspaces
        : [];
    const project = mappedProj || (wsList.length ? extractProjectBasenameFromWorkspace(wsList[0]) : '');
    const rawType = entry.trajectoryType;
    const tType = typeof rawType === 'string' ? rawType : '';
    const parentId = String(
      tMeta.parentConversationId ||
        (tMeta.sourceMetadata?.hideFromConversationList && tMeta.sourceMetadata?.payload?.case === 'tool'
          ? tMeta.sourceMetadata.payload.value?.conversationId || ''
          : '')
    )
      .trim()
      .toLowerCase();
    const archived = Boolean(entry.annotations?.archived);
    const pinned = Boolean(entry.annotations?.pinned);
    const killed = Boolean(entry.killed);
    const isPrimary =
      !archived &&
      !parentId &&
      !sideQuestionCids.has(key) &&
      !tMeta.isBattleModeFork &&
      !tMeta.subagentSpec &&
      !tMeta.sourceMetadata?.hideFromConversationList &&
      tType !== 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION' &&
      tType !== 'CORTEX_TRAJECTORY_TYPE_COMMIT_MESSAGE_GENERATION';
    const waiting = !killed && Array.isArray(entry.waitingSteps) && entry.waitingSteps.length > 0;
    const rawStatus = entry.status;
    const isRunningStatus =
      rawStatus === 2 ||
      rawStatus === 3 ||
      rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
      rawStatus === 'CASCADE_RUN_STATUS_BUSY';
    const running =
      !killed &&
      (isRunningStatus || Boolean(entry.notFullyIdle) || Boolean(entry.hasRunningSubagents));
    const lastModifiedMs = parseTrajectoryTimestampMs(entry.lastModifiedTime);
    const serverUserInputMs =
      parseTrajectoryTimestampMs(entry.lastUserInputTime) ||
      parseTrajectoryTimestampMs(entry.createdTime) ||
      parseTrajectoryTimestampMs(tMeta.createdAt) ||
      0;
    let lastUserViewMs = parseTrajectoryTimestampMs(entry.annotations?.lastUserViewTime);
    let markedAsUnread = Boolean(entry.annotations?.markedAsUnread);
    const localViewedAt = state.localViewedAtById[key] || 0;
    if (localViewedAt) {
      if (localViewedAt > lastUserViewMs) lastUserViewMs = localViewedAt;
      if (key === activeCidLower && lastModifiedMs <= localViewedAt) {
        markedAsUnread = false;
      }
    }
    const prev = state.trajMetaById[key] || {};
    const localInputAt = state.localUserInputAtById[key] || 0;
    if (localInputAt && serverUserInputMs >= localInputAt) {
      delete state.localUserInputAtById[key];
    }
    const lastUserInputMs =
      localInputAt && Date.now() - localInputAt < 300_000
        ? Math.max(serverUserInputMs, localInputAt)
        : serverUserInputMs;
    nextById[key] = {
      cascadeId: cid,
      title: title || prev.title || '',
      project: project || prev.project || '',
      archived,
      pinned,
      killed,
      isPrimary,
      parentId,
      waiting,
      running,
      bgTaskRunning: !killed && Boolean(nonDaemonTaskCids?.has?.(key)),
      subagentWaiting: false,
      subagentRunning: false,
      markedAsUnread,
      lastModifiedMs,
      lastUserInputMs,
      lastUserViewMs,
    };
  }

  // Bubble subagent waiting/running/non-daemon background task state up to root parent conversation
  for (const item of Object.values(nextById)) {
    if (!item.parentId || item.killed || (!item.waiting && !item.running && !item.bgTaskRunning)) continue;
    let curParentId = item.parentId;
    const visited = new Set();
    while (curParentId && !visited.has(curParentId)) {
      visited.add(curParentId);
      const parent = nextById[curParentId];
      if (!parent) break;
      if (item.waiting) parent.subagentWaiting = true;
      if (item.running || item.bgTaskRunning) parent.subagentRunning = true;
      curParentId = parent.parentId;
    }
  }

  state.trajMetaById = nextById;
  state.nonDaemonBgTaskCids = nonDaemonTaskCids || state.nonDaemonBgTaskCids;
  const nowMeta = Date.now();
  for (const [key, opt] of state.optimisticRunningById.entries()) {
    const meta = nextById[key];
    if (meta) {
      if (
        meta.running ||
        meta.waiting ||
        meta.subagentRunning ||
        meta.subagentWaiting ||
        meta.bgTaskRunning
      ) {
        opt.sawBackendRunning = true;
      } else if (opt.sawBackendRunning || nowMeta >= opt.until) {
        state.optimisticRunningById.delete(key);
      }
    } else if (nowMeta >= opt.until) {
      state.optimisticRunningById.delete(key);
    }
  }
  scheduleOptimisticExpiry();
  syncGroupedConversationMetadata();
  renderSidebarGroupsPanel();
  const watchedCidLower = extractCascadeId().toLowerCase();
  if (
    watchedCidLower &&
    (state.liveTurnTimer !== null ||
      state.liveTurnMainIdleSince > 0 ||
      hasActiveConversationAsyncWork(watchedCidLower))
  ) {
    scheduleRender({ turns: true });
  }
}

function syncTrajectoryMetadataFromRedux(nonDaemonTaskCids = state.nonDaemonBgTaskCids) {
  const store = findNativeReduxStore();
  if (!store) return false;
  const st = store.getState?.() || {};
  const ts = st.trajectorySummaries;
  const localSums = ts?.summaries && typeof ts.summaries === 'object' ? ts.summaries : null;
  const extSums = ts?.externalSummaries && typeof ts.externalSummaries === 'object' ? ts.externalSummaries : null;
  const localKeys = localSums ? Object.keys(localSums) : [];
  const extKeys = extSums ? Object.keys(extSums) : [];
  if (!ts?.hasLoadedInitialSummaries && localKeys.length === 0 && extKeys.length === 0) {
    return false;
  }
  const merged = extKeys.length > 0 ? { ...(extSums || {}), ...(localSums || {}) } : localSums || {};
  const projectNameById = new Map();
  const projs = st.sidebarProjects?.projects;
  if (Array.isArray(projs)) {
    for (let i = 0; i < projs.length; i++) {
      const p = projs[i];
      const pid = String(p?.id || '').trim();
      const pname = String(p?.name || '').trim();
      if (pid && pname && pid !== 'outside-of-project') {
        projectNameById.set(pid, pname);
      }
    }
  }
  state.hasReduxTrajSource = true;
  applyTrajectorySummaryMap(merged, projectNameById, nonDaemonTaskCids);
  return true;
}

export async function refreshTrajectoryMetadata(force = false, minIntervalMs = 60_000) {
  // Immediate zero-RPC sync from Antigravity's native Redux trajectorySummaries store when available
  const syncedFromRedux = syncTrajectoryMetadataFromRedux();
  if (!force && Date.now() - state.trajFetchedAt < minIntervalMs) return;
  state.trajFetchedAt = Date.now();
  try {
    const csrf = getLsCsrfToken();
    const headers = {
      'Content-Type': 'application/json',
      ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
    };
    const [res, bgRes] = await Promise.all([
      syncedFromRedux
        ? Promise.resolve(null)
        : fetch('/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories', {
            method: 'POST',
            headers,
            body: JSON.stringify({}),
          }).catch(() => null),
      fetch('/exa.language_server_pb.LanguageServerService/ListBackgroundTasks', {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      }).catch(() => null),
    ]);
    if (!isInstanceAlive()) return;
    const [json, bgJson] = await Promise.all([
      res && res.ok ? res.json().catch(() => null) : Promise.resolve(null),
      bgRes && bgRes.ok ? bgRes.json().catch(() => null) : Promise.resolve(null),
    ]);
    if (!isInstanceAlive()) return;
    const bgTasks = Array.isArray(bgJson?.tasks) ? bgJson.tasks : [];
    const nonDaemonTaskCids = new Set();
    for (let i = 0; i < bgTasks.length; i++) {
      const entryTask = bgTasks[i];
      const taskCid = String(entryTask?.conversationId || '').trim().toLowerCase();
      if (!taskCid || !entryTask?.task) continue;
      if (entryTask.task.isDaemon === true) continue;
      nonDaemonTaskCids.add(taskCid);
    }
    if (syncTrajectoryMetadataFromRedux(nonDaemonTaskCids)) {
      return;
    }
    if (!json?.trajectorySummaries) return;
    state.hasReduxTrajSource = false;
    applyTrajectorySummaryMap(json.trajectorySummaries, null, nonDaemonTaskCids);
  } catch {}
}

export function clearGroupDeleteConfirm() {
  state.groupDeleteConfirmId = '';
  if (state.groupDeleteConfirmTimer) {
    clearTimeout(state.groupDeleteConfirmTimer);
    state.groupDeleteConfirmTimer = null;
  }
}

export function buildConversationInfoById(cascadeId, anchorEl = null) {
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  const row = findConversationSidebarRow(cidLower);
  const meta = state.trajMetaById[cidLower];
  if (row) {
    const info = extractRowConversationInfo(row);
    if (info) return info;
  }
  return {
    cascadeId: meta?.cascadeId || String(cascadeId || '').trim(),
    title:
      getOptimisticRenamedTitle(cidLower) ||
      meta?.title ||
      anchorEl?.querySelector?.('.aq-grp-item-title')?.textContent?.trim() ||
      '未命名对话',
    project: meta?.project || anchorEl?.getAttribute?.('data-aq-project') || '',
  };
}

export function findActiveNativeMenus() {
  const all = document.querySelectorAll('[role="menu"]');
  const out = [];
  for (let i = 0; i < all.length; i++) {
    const m = all[i];
    if (m.hasAttribute('data-aq-owner') || (m.id && m.id.startsWith('aq-'))) continue;
    if (m.matches('[data-testid="context-menu-submenu-popup"]')) continue;
    if (m.hasAttribute('data-ending-style') || m.hasAttribute('data-closed')) continue;
    if (typeof m.getClientRects === 'function' && m.getClientRects().length === 0) continue;
    out.push(m);
  }
  return out;
}

export function openNativeConversationContextMenu(
  cascadeId,
  clientX,
  clientY,
  { anchorEl = null, scope = '', itemGroupId = '' } = {}
) {
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (!cidLower) return false;
  const row = findConversationSidebarRow(cidLower);
  const kebab = row?.querySelector?.('[data-testid="conversation-kebab"]');
  if (!kebab || typeof kebab.click !== 'function') {
    return false;
  }
  state.lastNativeMenuConv = {
    ...buildConversationInfoById(cidLower, anchorEl),
    scope: scope || '',
    itemGroupId: itemGroupId || '',
    at: Date.now(),
  };

  const isSameKebabOpen =
    kebab.getAttribute('aria-expanded') === 'true' || kebab.hasAttribute('data-popup-open');
  const existingMenus = findActiveNativeMenus();
  if (!(isSameKebabOpen && existingMenus.length > 0)) {
    for (let i = 0; i < existingMenus.length; i++) {
      closeNativeBaseUiMenu(existingMenus[i]);
    }
    kebab.click();
  }

  let tries = 0;
  const positionMenu = () => {
    const activeMenus = findActiveNativeMenus();
    const menu = activeMenus.length > 0 ? activeMenus[activeMenus.length - 1] : null;
    if (menu) {
      const posEl = menu.closest('[style*="transform"]') || menu.parentElement;
      if (posEl) {
        const mr = menu.getBoundingClientRect();
        const mw = mr.width || 180;
        const mh = mr.height || 220;
        const left = Math.max(8, Math.min(Math.round(clientX), window.innerWidth - mw - 8));
        const top = Math.max(8, Math.min(Math.round(clientY), window.innerHeight - mh - 8));
        posEl.style.left = '0px';
        posEl.style.top = '0px';
        posEl.style.transform = `translate(${left}px, ${top}px)`;
      }
      syncNativeConversationMenus();
      refreshOpenNativeMenuFolders();
      applyUiTranslations();
      return;
    }
    if (tries++ < 5) {
      requestAnimationFrame(positionMenu);
    }
  };
  requestAnimationFrame(positionMenu);
  return true;
}

export function closeGroupCtxMenu() {
  const el = document.getElementById('aq-grp-ctx-menu');
  if (el) el.classList.remove('is-visible');
}

export function openGroupCtxMenu(clientX, clientY, { groupId = '', depth = 0, item = null, itemGroupId = '' } = {}) {
  closeGroupMenu();
  let menu = document.getElementById('aq-grp-ctx-menu');
  if (menu && menu.dataset.aqOwner !== INSTANCE_TOKEN) {
    menu.remove();
    menu = null;
  }
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'aq-grp-ctx-menu';
    menu.dataset.aqOwner = INSTANCE_TOKEN;
    document.body.appendChild(menu);
    menu.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('[data-aq-ctx-act]');
      if (!btn) return;
      ev.preventDefault();
      ev.stopPropagation();
      const act = btn.getAttribute('data-aq-ctx-act') || '';
      const gid = btn.getAttribute('data-aq-ctx-gid') || '';
      const cid = btn.getAttribute('data-aq-ctx-cid') || '';
      closeGroupCtxMenu();
      if (act === 'new-root') {
        triggerNewTopFolder();
      } else if (act === 'new-child' && gid) {
        state.groupsError = '';
        state.groupRenamingId = '';
        state.convRenaming = null;
        clearGroupDeleteConfirm();
        state.groupCreateInitialItem = null;
        state.groupCreateParentId = gid;
        state.groupCreating = true;
        renderSidebarGroupsPanel(true);
      } else if (act === 'rename' && gid) {
        state.groupsError = '';
        state.groupCreating = false;
        state.groupCreateParentId = '';
        state.groupCreateInitialItem = null;
        state.convRenaming = null;
        clearGroupDeleteConfirm();
        state.groupRenamingId = gid;
        renderSidebarGroupsPanel(true);
      } else if (act === 'rename-conv' && cid) {
        const scope = btn.getAttribute('data-aq-ctx-scope') || '';
        startGroupConversationRename(cid, scope);
      } else if (act === 'delete' && gid) {
        state.groupsError = '';
        sendGroupAction({ type: 'delete', groupId: gid });
      } else if (act === 'remove-from-group' && gid && cid) {
        state.groupsError = '';
        sendGroupAction({ type: 'remove-item', groupId: gid, cascadeId: cid });
      } else if (act === 'item-menu' && cid) {
        const anchor = document.querySelector(`#aq-conv-groups [data-aq-grp-open="${cid}"]`);
        const info = buildConversationInfoById(cid, anchor);
        if (anchor) {
          openGroupMenu(anchor, info);
        }
      } else if (act === 'detach-conv' && cid) {
        const info = buildConversationInfoById(cid);
        requestDetachConversation(cid, info?.title || '');
      }
    });
  }

  const actionsHtml = [];
  if (groupId) {
    if (depth < MAX_GROUP_DEPTH - 1) {
      actionsHtml.push(
        `<button type="button" class="aq-ctx-item" data-aq-ctx-act="new-child" data-aq-ctx-gid="${escapeHtml(groupId)}">${SVG_FOLDER_PLUS}<span>新建子文件夹</span></button>`
      );
    }
    actionsHtml.push(
      `<button type="button" class="aq-ctx-item" data-aq-ctx-act="new-root">${SVG_PLUS}<span>新建根文件夹</span></button>`,
      '<div class="aq-ctx-sep"></div>',
      `<button type="button" class="aq-ctx-item" data-aq-ctx-act="rename" data-aq-ctx-gid="${escapeHtml(groupId)}">${SVG_EDIT}<span>重命名</span></button>`,
      `<button type="button" class="aq-ctx-item is-danger" data-aq-ctx-act="delete" data-aq-ctx-gid="${escapeHtml(groupId)}">${SVG_CLOSE}<span>删除文件夹</span></button>`
    );
  } else {
    if (item?.cascadeId) {
      actionsHtml.push(
        `<button type="button" class="aq-ctx-item" data-aq-ctx-act="detach-conv" data-aq-ctx-cid="${escapeHtml(item.cascadeId)}">${SVG_POPOUT}<span>独立聊天窗打开</span></button>`,
        `<button type="button" class="aq-ctx-item" data-aq-ctx-act="rename-conv" data-aq-ctx-cid="${escapeHtml(item.cascadeId)}" data-aq-ctx-scope="${escapeHtml(item.scope || '')}">${SVG_EDIT}<span>重命名</span></button>`,
        `<button type="button" class="aq-ctx-item" data-aq-ctx-act="item-menu" data-aq-ctx-cid="${escapeHtml(item.cascadeId)}">${SVG_FOLDER_PLUS}<span>加入文件夹</span></button>`
      );
      if (itemGroupId) {
        actionsHtml.push(
          `<button type="button" class="aq-ctx-item" data-aq-ctx-act="remove-from-group" data-aq-ctx-cid="${escapeHtml(item.cascadeId)}" data-aq-ctx-gid="${escapeHtml(itemGroupId)}">${SVG_CLOSE}<span>移出此文件夹</span></button>`
        );
      }
      actionsHtml.push('<div class="aq-ctx-sep"></div>');
    }
    actionsHtml.push(
      `<button type="button" class="aq-ctx-item" data-aq-ctx-act="new-root">${SVG_FOLDER_PLUS}<span>新建根文件夹</span></button>`
    );
  }

  menu.innerHTML = actionsHtml.join('');
  menu.classList.add('is-visible');
  const mRect = menu.getBoundingClientRect();
  const mw = mRect.width || 160;
  const mh = mRect.height || 100;
  const left = Math.max(8, Math.min(clientX, window.innerWidth - mw - 8));
  const top = Math.max(8, Math.min(clientY, window.innerHeight - mh - 8));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

export function closeGroupMenu() {
  state.groupMenuTarget = null;
  document.querySelectorAll('[data-aq-menu-open]').forEach((el) => el.removeAttribute('data-aq-menu-open'));
  const menu = document.getElementById('aq-group-menu');
  if (menu) menu.classList.remove('is-visible');
}

export function ensureGroupMenuEl() {
  let menu = document.getElementById('aq-group-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'aq-group-menu';
    document.body.appendChild(menu);
    menu.addEventListener('click', (ev) => {
      const opt = ev.target?.closest?.('[data-aq-gm-toggle]');
      if (opt) {
        ev.preventDefault();
        ev.stopPropagation();
        const groupId = opt.getAttribute('data-aq-gm-toggle') || '';
        const target = state.groupMenuTarget;
        if (!groupId || !target?.cascadeId) return;
        const isChecked = opt.classList.contains('is-checked');
        if (isChecked) {
          sendGroupAction({ type: 'remove-item', groupId, cascadeId: target.cascadeId });
        } else {
          sendGroupAction({ type: 'add-item', groupId, item: target });
        }
        return;
      }
      const createBtn = ev.target?.closest?.('[data-aq-gm-create-btn]');
      if (createBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        const input = menu.querySelector('input[data-aq-gm-input]');
        const name = String(input?.value || '').trim();
        const target = state.groupMenuTarget;
        if (!name || !target?.cascadeId) {
          input?.focus();
          return;
        }
        sendGroupAction({ type: 'create', name, item: target });
        if (input) input.value = '';
      }
    });
    menu.addEventListener('keydown', (ev) => {
      const input = ev.target?.closest?.('input[data-aq-gm-input]');
      if (!input) return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        const name = String(input.value || '').trim();
        const target = state.groupMenuTarget;
        if (!name || !target?.cascadeId) return;
        sendGroupAction({ type: 'create', name, item: target });
        input.value = '';
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeGroupMenu();
      }
    });
  }
  return menu;
}

function getConversationAssignedGroups(cascadeId) {
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (!cidLower) return [];
  const tree = buildGroupTreeIndex(state.groups);
  const matched = [];
  for (let i = 0; i < tree.orderedFlat.length; i++) {
    const g = tree.orderedFlat[i]?.group;
    const items = Array.isArray(g?.items) ? g.items : [];
    if (items.some((it) => String(it?.cascadeId || '').toLowerCase() === cidLower)) {
      matched.push(g);
    }
  }
  return matched;
}

function buildFolderPickerBodyHtml(
  cascadeId,
  headerText,
  preservedValue,
  { toggleAttr, inputAttr, btnAttr }
) {
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  const tree = buildGroupTreeIndex(state.groups);
  const listHtml = tree.orderedFlat.length
    ? tree.orderedFlat
        .map(({ group: g, depth }) => {
          const items = Array.isArray(g.items) ? g.items : [];
          const checked = items.some((it) => String(it?.cascadeId || '').toLowerCase() === cidLower);
          const indentPx = 6 + depth * 14;
          const branchHtml = depth > 0 ? '<span class="aq-gm-tree-branch">↳</span>' : '';
          return `
            <button type="button" class="aq-gm-opt ${checked ? 'is-checked' : ''}" ${toggleAttr}="${escapeHtml(g.id)}" style="padding-left:${indentPx}px">
              <span class="aq-gm-check">${checked ? '✓' : ''}</span>
              ${branchHtml}
              <span class="aq-gm-opt-name">${escapeHtml(g.name)}</span>
              <span class="aq-gm-opt-cnt">${items.length}</span>
            </button>
          `;
        })
        .join('')
    : '<div class="aq-grp-empty">暂无分组，在下方新建</div>';
  const errHtml = state.groupsError
    ? `<div class="aq-grp-error">${escapeHtml(state.groupsError)}</div>`
    : '';
  return `
    <div class="aq-gm-hdr" title="${escapeHtml(headerText)}">${escapeHtml(headerText)}</div>
    <div class="aq-gm-list">${listHtml}</div>
    ${errHtml}
    <div class="aq-gm-create">
      <input type="text" class="aq-grp-input" ${inputAttr}="1" maxlength="48" placeholder="新分组名，回车创建" value="${escapeHtml(preservedValue)}" />
      <button type="button" class="aq-grp-mini-btn is-primary" ${btnAttr}="1">新建</button>
    </div>
  `;
}

export function renderGroupMenuContent() {
  const menu = document.getElementById('aq-group-menu');
  const target = state.groupMenuTarget;
  if (!menu || !target || !menu.classList.contains('is-visible')) return;
  const prevInput = menu.querySelector('input[data-aq-gm-input]');
  const preservedValue = prevInput ? prevInput.value : '';
  const hadFocus = Boolean(prevInput && document.activeElement === prevInput);
  menu.innerHTML = buildFolderPickerBodyHtml(
    target.cascadeId,
    `归组：${target.title}`,
    preservedValue,
    {
      toggleAttr: 'data-aq-gm-toggle',
      inputAttr: 'data-aq-gm-input',
      btnAttr: 'data-aq-gm-create-btn',
    }
  );
  if (hadFocus) {
    const nextInput = menu.querySelector('input[data-aq-gm-input]');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
    }
  }
}

export function resolveNativeMenuConversation() {
  const recentTarget =
    state.lastNativeMenuConv?.cascadeId && Date.now() - (state.lastNativeMenuConv.at || 0) < 8000
      ? state.lastNativeMenuConv
      : null;
  const expandedKebabs = document.querySelectorAll(
    '.bg-sidebar [data-testid="conversation-kebab"][aria-expanded="true"], .bg-sidebar [data-testid="conversation-kebab"][data-popup-open]'
  );
  let expandedRow = null;
  if (recentTarget) {
    const targetLower = String(recentTarget.cascadeId).toLowerCase();
    for (let i = 0; i < expandedKebabs.length; i++) {
      const r = expandedKebabs[i]?.closest?.('[data-testid="conversation-row-sidebar"][data-cascade-id]');
      if (r && String(r.getAttribute('data-cascade-id') || '').trim().toLowerCase() === targetLower) {
        expandedRow = r;
        break;
      }
    }
  }
  if (!expandedRow && expandedKebabs.length > 0 && (!recentTarget || Date.now() - (recentTarget.at || 0) > 1500)) {
    expandedRow = expandedKebabs[expandedKebabs.length - 1]?.closest?.(
      '[data-testid="conversation-row-sidebar"][data-cascade-id]'
    );
  }
  if (expandedRow) {
    const info = extractRowConversationInfo(expandedRow);
    if (info?.cascadeId) {
      const sameTarget =
        recentTarget &&
        String(recentTarget.cascadeId).toLowerCase() === String(info.cascadeId).toLowerCase();
      return {
        ...info,
        scope: sameTarget ? recentTarget.scope || '' : '',
        itemGroupId: sameTarget ? recentTarget.itemGroupId || '' : '',
      };
    }
  }
  if (recentTarget) {
    return {
      cascadeId: recentTarget.cascadeId,
      title: recentTarget.title || '未命名对话',
      project: recentTarget.project || '',
      scope: recentTarget.scope || '',
      itemGroupId: recentTarget.itemGroupId || '',
    };
  }
  return null;
}

export function closeNativeBaseUiMenu(menu) {
  try {
    const portal = menu?.closest?.('[data-base-ui-portal]');
    const backdrop = portal?.querySelector?.('[data-base-ui-inert]');
    if (backdrop) {
      backdrop.dispatchEvent?.(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      backdrop.click?.();
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
  } catch {}
}

function positionNativeFolderSubmenu(entryEl, subEl) {
  if (!entryEl || !subEl) return;
  subEl.classList.remove('is-left');
  subEl.style.top = '-4px';
  const rect = entryEl.getBoundingClientRect();
  const sRect = subEl.getBoundingClientRect();
  const sw = sRect.width || 224;
  const sh = sRect.height || 180;
  if (rect.right + 6 + sw > window.innerWidth - 8 && rect.left - 6 - sw >= 8) {
    subEl.classList.add('is-left');
  }
  if (rect.top - 4 + sh > window.innerHeight - 8) {
    const shift = Math.max(-rect.top + 8, window.innerHeight - 8 - (rect.top + sh));
    subEl.style.top = `${Math.round(shift)}px`;
  }
}

function renderNativeFolderEntryContent(entryEl, rmEl, convInfo) {
  if (!entryEl || !convInfo?.cascadeId) return;
  entryEl.setAttribute('data-aq-nmf-cid', convInfo.cascadeId);
  entryEl.setAttribute('data-aq-nmf-gid', convInfo.itemGroupId || '');
  const assigned = getConversationAssignedGroups(convInfo.cascadeId);
  const labelText = assigned.length > 0 ? '管理文件夹' : '加入文件夹';
  const countBadge = assigned.length > 0 ? `<span class="aq-nmf-count">${assigned.length}</span>` : '';
  const subEl = entryEl.querySelector('.aq-native-folder-sub');
  const wasOpen = Boolean(subEl?.classList.contains('is-open'));
  const prevInput = subEl?.querySelector('input[data-aq-nmf-input]');
  const preservedValue = prevInput ? prevInput.value : '';
  const hadFocus = Boolean(prevInput && document.activeElement === prevInput);

  const lblSpan = entryEl.querySelector('.aq-nmf-label');
  if (lblSpan) lblSpan.textContent = labelText;
  const badgeSlot = entryEl.querySelector('.aq-nmf-badge-slot');
  if (badgeSlot) badgeSlot.innerHTML = countBadge;

  if (subEl) {
    subEl.innerHTML = buildFolderPickerBodyHtml(
      convInfo.cascadeId,
      `归组：${convInfo.title || '未命名对话'}`,
      preservedValue,
      {
        toggleAttr: 'data-aq-nmf-toggle',
        inputAttr: 'data-aq-nmf-input',
        btnAttr: 'data-aq-nmf-create',
      }
    );
    if (wasOpen) {
      subEl.classList.add('is-open');
      positionNativeFolderSubmenu(entryEl, subEl);
    }
    if (hadFocus) {
      const nextInp = subEl.querySelector('input[data-aq-nmf-input]');
      if (nextInp) {
        nextInp.focus();
        nextInp.setSelectionRange(nextInp.value.length, nextInp.value.length);
      }
    }
  }

  if (rmEl) {
    if (assigned.length > 0) {
      rmEl.style.display = '';
      rmEl.removeAttribute('aria-hidden');
      rmEl.setAttribute('role', 'menuitem');
      const currentGroup = convInfo.itemGroupId
        ? assigned.find((g) => g.id === convInfo.itemGroupId) || null
        : null;
      const rmTxt = currentGroup
        ? `移出「${currentGroup.name}」`
        : assigned.length === 1
          ? `移出「${assigned[0].name}」`
          : `移出全部文件夹 (${assigned.length})`;
      const rmSpan = rmEl.querySelector('.aq-nmf-rm-label');
      if (rmSpan) rmSpan.textContent = rmTxt;
    } else {
      rmEl.style.display = 'none';
      rmEl.setAttribute('aria-hidden', 'true');
      rmEl.removeAttribute('role');
    }
  }
}

export function refreshOpenNativeMenuFolders() {
  const menus = findActiveNativeMenus();
  const activeTarget = resolveNativeMenuConversation();
  for (let i = 0; i < menus.length; i++) {
    const menu = menus[i];
    const entryEl = menu.querySelector('.aq-native-folder-entry');
    if (!entryEl) continue;
    const cid = activeTarget?.cascadeId || entryEl.getAttribute('data-aq-nmf-cid') || '';
    if (!cid) continue;
    const sameActive =
      activeTarget && String(activeTarget.cascadeId).toLowerCase() === cid.toLowerCase();
    const convInfo = {
      ...buildConversationInfoById(cid),
      itemGroupId: sameActive ? activeTarget.itemGroupId || '' : '',
    };
    const rmEl = menu.querySelector('.aq-native-folder-rm-btn');
    renderNativeFolderEntryContent(entryEl, rmEl, convInfo);
  }
}

export function syncNativeConversationMenus() {
  const menus = document.querySelectorAll('[data-base-ui-portal] [role="menu"]');
  for (let i = 0; i < menus.length; i++) {
    const menu = menus[i];
    if (menu.matches('[data-testid="context-menu-submenu-popup"]')) continue;
    if (menu.hasAttribute('data-ending-style') || menu.hasAttribute('data-closed')) continue;
    const existingEntry = menu.querySelector('.aq-native-folder-entry');
    if (existingEntry) {
      const curConv = resolveNativeMenuConversation();
      if (
        curConv?.cascadeId &&
        (existingEntry.getAttribute('data-aq-nmf-cid') !== curConv.cascadeId ||
          (existingEntry.getAttribute('data-aq-nmf-gid') || '') !== (curConv.itemGroupId || ''))
      ) {
        const existingDetach = menu.querySelector('.aq-native-detach-entry');
        if (existingDetach) {
          existingDetach.setAttribute('data-aq-nmd-cid', curConv.cascadeId);
        }
        renderNativeFolderEntryContent(
          existingEntry,
          menu.querySelector('.aq-native-folder-rm-btn'),
          curConv
        );
      }
      continue;
    }
    const isConvMenu = Boolean(
      menu.querySelector(
        '[data-testid="conversation-rename-menu-item"], [data-testid="conversation-pin-menu-item"], [data-testid="conversation-delete-menu-item"]'
      )
    );
    if (!isConvMenu) continue;
    const convInfo = resolveNativeMenuConversation();
    if (!convInfo?.cascadeId) continue;

    const sep = document.createElement('div');
    sep.setAttribute('data-orientation', 'horizontal');
    sep.setAttribute('role', 'separator');
    sep.setAttribute('aria-orientation', 'horizontal');
    sep.setAttribute('data-aq-native-menu-ext', '1');
    sep.className = 'h-px bg-border my-1 -mx-1';

    const detachEl = document.createElement('div');
    detachEl.setAttribute('role', 'menuitem');
    detachEl.setAttribute('tabindex', '-1');
    detachEl.setAttribute('data-aq-native-menu-ext', '1');
    detachEl.setAttribute('data-aq-nmd-cid', convInfo.cascadeId);
    detachEl.className =
      'agy-overlay-item group w-full pr-2 pl-1.5 text-left text-compact cursor-pointer outline-none no-focus-ring transition-colors select-none flex items-center rounded-md py-1 gap-1.5 hover:bg-secondary hover:text-foreground text-secondary-foreground aq-native-detach-entry';
    detachEl.innerHTML = `${SVG_POPOUT}<span class="truncate">独立聊天窗打开</span>`;

    const entryEl = document.createElement('div');
    entryEl.setAttribute('role', 'menuitem');
    entryEl.setAttribute('tabindex', '-1');
    entryEl.setAttribute('data-aq-native-menu-ext', '1');
    entryEl.setAttribute('data-aq-nmf-cid', convInfo.cascadeId);
    entryEl.setAttribute('data-aq-nmf-gid', convInfo.itemGroupId || '');
    entryEl.className =
      'agy-overlay-item group w-full pr-2 pl-1.5 text-left text-compact cursor-pointer outline-none no-focus-ring transition-colors select-none flex items-center rounded-md py-1 gap-1.5 hover:bg-secondary hover:text-foreground text-secondary-foreground justify-between aq-native-folder-entry';
    entryEl.innerHTML = `
      <span class="flex items-center gap-1.5 min-w-0 flex-1 truncate">${SVG_FOLDER_PLUS}<span class="truncate aq-nmf-label">加入文件夹</span></span>
      <span class="flex items-center gap-1 shrink-0 pl-1"><span class="aq-nmf-badge-slot"></span><span class="opacity-50 flex items-center">${SVG_CHEVRON}</span></span>
      <div class="aq-native-folder-sub" data-aq-native-folder-sub="1"></div>
    `;

    const rmEl = document.createElement('div');
    rmEl.setAttribute('role', 'menuitem');
    rmEl.setAttribute('tabindex', '-1');
    rmEl.setAttribute('data-aq-native-menu-ext', '1');
    rmEl.className =
      'agy-overlay-item group w-full pr-2 pl-1.5 text-left text-compact cursor-pointer outline-none no-focus-ring transition-colors select-none flex items-center rounded-md py-1 gap-1.5 hover:bg-secondary hover:text-foreground text-secondary-foreground aq-native-folder-rm-btn';
    rmEl.innerHTML = `${SVG_CLOSE}<span class="truncate aq-nmf-rm-label">移出文件夹</span>`;

    renderNativeFolderEntryContent(entryEl, rmEl, convInfo);

    const subEl = entryEl.querySelector('.aq-native-folder-sub');
    let hoverCloseTimer = null;
    const openSub = () => {
      if (hoverCloseTimer) {
        clearTimeout(hoverCloseTimer);
        hoverCloseTimer = null;
      }
      if (!subEl) return;
      subEl.classList.add('is-open');
      positionNativeFolderSubmenu(entryEl, subEl);
    };
    const scheduleCloseSub = () => {
      if (hoverCloseTimer) clearTimeout(hoverCloseTimer);
      hoverCloseTimer = setTimeout(() => {
        subEl?.classList.remove('is-open');
      }, 120);
    };

    entryEl.addEventListener('pointerenter', openSub);
    entryEl.addEventListener('pointerleave', scheduleCloseSub);
    entryEl.addEventListener('click', (ev) => {
      if (ev.target?.closest?.('.aq-native-folder-sub')) return;
      ev.preventDefault();
      ev.stopPropagation();
      openSub();
      if (!state.groups.length) {
        subEl?.querySelector('input[data-aq-nmf-input]')?.focus();
      }
    });

    if (subEl) {
      for (const evtName of ['pointerdown', 'mousedown', 'click', 'keydown', 'keyup', 'keypress']) {
        subEl.addEventListener(evtName, (ev) => {
          if (evtName === 'keydown' && ev.key === 'Escape') {
            return;
          }
          ev.stopPropagation();
        });
      }
      subEl.addEventListener('click', (ev) => {
        const curCid = entryEl.getAttribute('data-aq-nmf-cid') || '';
        if (!curCid) return;
        const opt = ev.target?.closest?.('[data-aq-nmf-toggle]');
        if (opt) {
          ev.preventDefault();
          const groupId = opt.getAttribute('data-aq-nmf-toggle') || '';
          if (!groupId) return;
          const latestConv = buildConversationInfoById(curCid);
          if (opt.classList.contains('is-checked')) {
            sendGroupAction({ type: 'remove-item', groupId, cascadeId: latestConv.cascadeId });
          } else {
            sendGroupAction({ type: 'add-item', groupId, item: latestConv });
          }
          return;
        }
        const createBtn = ev.target?.closest?.('[data-aq-nmf-create]');
        if (createBtn) {
          ev.preventDefault();
          const inp = subEl.querySelector('input[data-aq-nmf-input]');
          const name = String(inp?.value || '').trim();
          if (!name) {
            inp?.focus();
            return;
          }
          sendGroupAction({ type: 'create', name, item: buildConversationInfoById(curCid) });
          if (inp) inp.value = '';
        }
      });
      subEl.addEventListener('keydown', (ev) => {
        const inp = ev.target?.closest?.('input[data-aq-nmf-input]');
        if (!inp) return;
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const curCid = entryEl.getAttribute('data-aq-nmf-cid') || '';
          const name = String(inp.value || '').trim();
          if (!name || !curCid) return;
          sendGroupAction({ type: 'create', name, item: buildConversationInfoById(curCid) });
          inp.value = '';
        }
      });
    }

    rmEl.addEventListener('pointerenter', () => subEl?.classList.remove('is-open'));
    rmEl.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const curCid = entryEl.getAttribute('data-aq-nmf-cid') || '';
      const curGid = entryEl.getAttribute('data-aq-nmf-gid') || '';
      if (!curCid) return;
      const assigned = getConversationAssignedGroups(curCid);
      const targetGroupId = curGid && assigned.some((g) => g.id === curGid) ? curGid : '';
      if (targetGroupId) {
        sendGroupAction({ type: 'remove-item', groupId: targetGroupId, cascadeId: curCid });
      } else {
        for (let j = 0; j < assigned.length; j++) {
          sendGroupAction({ type: 'remove-item', groupId: assigned[j].id, cascadeId: curCid });
        }
      }
      closeNativeBaseUiMenu(menu);
    });

    detachEl.addEventListener('pointerenter', () => subEl?.classList.remove('is-open'));
    detachEl.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const curCid = detachEl.getAttribute('data-aq-nmd-cid') || entryEl.getAttribute('data-aq-nmf-cid') || '';
      if (curCid) {
        const latestConv = buildConversationInfoById(curCid);
        requestDetachConversation(curCid, latestConv?.title || '');
      }
      closeNativeBaseUiMenu(menu);
    });

    const firstSep = menu.querySelector(':scope > [role="separator"]');
    if (firstSep) {
      menu.insertBefore(sep, firstSep);
      menu.insertBefore(detachEl, firstSep);
      menu.insertBefore(entryEl, firstSep);
      menu.insertBefore(rmEl, firstSep);
    } else {
      menu.appendChild(sep);
      menu.appendChild(detachEl);
      menu.appendChild(entryEl);
      menu.appendChild(rmEl);
    }

    menu.addEventListener('pointerover', (ev) => {
      const otherItem = ev.target?.closest?.('[role="menuitem"]:not([data-aq-native-menu-ext])');
      if (otherItem) {
        subEl?.classList.remove('is-open');
      }
    });
  }
}

export function syncNativeSettingsModal() {
  if (!isInstanceAlive()) return;
  const modal = document.querySelector('.settings-modal-container');
  if (!modal) return;
  const headings = modal.querySelectorAll('h2');
  let appearanceHeading = null;
  for (let i = 0; i < headings.length; i++) {
    const text = String(headings[i]?.textContent || '').trim();
    if (text === 'Appearance' || text === '外观') {
      appearanceHeading = headings[i];
      break;
    }
  }
  if (!appearanceHeading) {
    modal.querySelectorAll('[data-aq-settings-ext]').forEach((el) => el.remove());
    return;
  }

  let screenWrap = appearanceHeading.parentElement;
  let bodyStack = null;
  while (screenWrap && screenWrap !== modal) {
    const chList = screenWrap.children || [];
    for (let i = 0; i < chList.length; i++) {
      const ch = chList[i];
      if (
        ch?.classList?.contains?.('flex') &&
        ch.classList.contains('flex-col') &&
        ch.classList.contains('gap-8')
      ) {
        bodyStack = ch;
        break;
      }
    }
    if (bodyStack) break;
    screenWrap = screenWrap.parentElement;
  }
  if (!bodyStack || !screenWrap) return;

  let extEl = null;
  const wrapChildren = screenWrap.children || [];
  for (let i = 0; i < wrapChildren.length; i++) {
    if (wrapChildren[i]?.getAttribute?.('data-aq-settings-ext') === 'sidebar-groups') {
      extEl = wrapChildren[i];
      break;
    }
  }
  if (extEl && extEl.dataset.aqOwner !== INSTANCE_TOKEN) {
    extEl.remove();
    extEl = null;
  }
  const isOn = state.showCollapsedGroupCount !== false;
  const isClaudeOn = state.showClaudeQuota === true;
  if (!extEl) {
    extEl = document.createElement('div');
    extEl.className = 'mt-8 w-full space-y-2';
    extEl.dataset.aqOwner = INSTANCE_TOKEN;
    extEl.setAttribute('data-aq-settings-ext', 'sidebar-groups');
    extEl.innerHTML = `
      <div class="flex flex-col gap-1">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-1.5">
            <h3 class="m-0 font-medium">侧边栏与文件交互</h3>
          </div>
        </div>
      </div>
      <div class="agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border">
        <div class="py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center flex-wrap">
          <div class="flex-1 flex flex-col gap-0.5 min-w-[200px]">
            <div class="flex items-center gap-1.5">
              <span>点击文件名默认打开方式</span>
            </div>
            <span class="text-sm text-muted-foreground whitespace-pre-wrap">作用于文本/代码文件，配置左键默认打开工具；图片与会话报告保留内置预览，办公文档自动系统打开，安装包/二进制自动在文件管理器中定位（右键始终可自选）。</span>
          </div>
          <div class="shrink-0">
            <select class="aq-stg-select" data-aq-file-open-select="1" aria-label="点击文件名默认打开方式">${renderFileOpenSelectOptionsHtml()}</select>
          </div>
        </div>
        <div class="py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center flex-wrap">
          <div class="flex-1 flex flex-col gap-0.5 min-w-[200px]">
            <div class="flex items-center gap-1.5">
              <span>HTML 文件默认打开方式</span>
            </div>
            <span class="text-sm text-muted-foreground whitespace-pre-wrap">配置点击 .html / .htm 链接时的默认打开程序（默认 Chrome，未安装时回退系统默认程序；带行号锚点仍按源码跳行，右键展示本机全部浏览器与编辑器）。</span>
          </div>
          <div class="shrink-0">
            <select class="aq-stg-select" data-aq-html-open-select="1" aria-label="HTML 文件默认打开方式">${renderHtmlOpenSelectOptionsHtml()}</select>
          </div>
        </div>
        <div class="py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center">
          <div class="flex-1 flex flex-col gap-0.5">
            <div class="flex items-center gap-1.5">
              <span id="aq-stg-collapsed-count-lbl">显示收起文件夹数字</span>
            </div>
            <span class="text-sm text-muted-foreground whitespace-pre-wrap">文件夹收起时，在右侧淡化显示其包含的对话数量。</span>
          </div>
          <div class="shrink-0">
            <button type="button" role="switch" data-aq-stg-collapsed-count="1" aria-checked="${isOn ? 'true' : 'false'}" aria-labelledby="aq-stg-collapsed-count-lbl" class="relative inline-flex items-center rounded-full transition-colors duration-200 ease-in-out shrink-0 h-6 w-11 ${isOn ? 'bg-primary' : 'bg-secondary'} cursor-pointer">
              <span class="inline-block rounded-full bg-white transition-transform duration-200 ease-in-out shadow-sm h-4 w-4" style="transform: ${isOn ? 'translateX(24px)' : 'translateX(4px)'};"></span>
            </button>
          </div>
        </div>
        <div class="py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center">
          <div class="flex-1 flex flex-col gap-0.5">
            <div class="flex items-center gap-1.5">
              <span id="aq-stg-claude-quota-lbl">显示 Claude 额度</span>
            </div>
            <span class="text-sm text-muted-foreground whitespace-pre-wrap">关闭时隐藏配额悬浮框、切号副框与账户历史额度中的所有 Claude 相关额度，并同步停止其自动与批量唤醒（默认隐藏）。</span>
          </div>
          <div class="shrink-0">
            <button type="button" role="switch" data-aq-stg-claude-quota="1" aria-checked="${isClaudeOn ? 'true' : 'false'}" aria-labelledby="aq-stg-claude-quota-lbl" class="relative inline-flex items-center rounded-full transition-colors duration-200 ease-in-out shrink-0 h-6 w-11 ${isClaudeOn ? 'bg-primary' : 'bg-secondary'} cursor-pointer">
              <span class="inline-block rounded-full bg-white transition-transform duration-200 ease-in-out shadow-sm h-4 w-4" style="transform: ${isClaudeOn ? 'translateX(24px)' : 'translateX(4px)'};"></span>
            </button>
          </div>
        </div>
        <div class="py-2.5 px-3 w-full bg-transparent flex flex-col gap-2">
          <div class="flex flex-col gap-0.5">
            <span>配额百分比配色</span>
            <span class="text-sm text-muted-foreground whitespace-pre-wrap">切换输入框底栏配额数字的配色方案，选择后立即在所有窗口实时生效。</span>
          </div>
          <div class="aq-qt-swatches">${renderQuotaColorThemeOptionsHtml()}</div>
        </div>
      </div>
    `;
    const stgSelect = extEl.querySelector('select[data-aq-file-open-select]');
    stgSelect?.addEventListener?.('change', () => {
      setFileOpenDefaultPref(stgSelect.value || 'builtin', { notifyDaemon: true });
    });
    const stgHtmlSelect = extEl.querySelector('select[data-aq-html-open-select]');
    stgHtmlSelect?.addEventListener?.('change', () => {
      setHtmlOpenDefaultPref(stgHtmlSelect.value || 'chrome', { notifyDaemon: true });
    });
    extEl.addEventListener('click', (ev) => {
      const quotaThemeBtn = ev.target?.closest?.('[data-aq-quota-theme-opt]');
      if (quotaThemeBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        setQuotaColorThemePref(quotaThemeBtn.getAttribute('data-aq-quota-theme-opt'), { notifyDaemon: true });
        return;
      }
      const switchBtn = ev.target?.closest?.('[data-aq-stg-collapsed-count]');
      if (switchBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        setShowCollapsedGroupCountPref(!state.showCollapsedGroupCount, { notifyDaemon: true });
        return;
      }
      const claudeSwitchBtn = ev.target?.closest?.('[data-aq-stg-claude-quota]');
      if (claudeSwitchBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        setShowClaudeQuotaPref(!state.showClaudeQuota, { notifyDaemon: true });
      }
    });
    screenWrap.appendChild(extEl);
  } else {
    syncCollapsedGroupCountSwitchesInPlace();
    syncShowClaudeQuotaSwitchesInPlace();
    syncFileOpenDefaultControlsInPlace();
    syncHtmlOpenDefaultControlsInPlace();
    syncQuotaColorThemeControlsInPlace();
  }
}
