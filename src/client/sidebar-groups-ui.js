import {
  SVG_CHAT_BUBBLE,
  SVG_CLOSE,
  SVG_EDIT,
  SVG_FOLDER,
  SVG_FOLDER_OPEN,
  SVG_FOLDER_PLUS,
  SVG_PLUS,
} from './icons.js';
import {
  INSTANCE_TOKEN,
  escapeHtml,
  isInstanceAlive,
  state,
} from './runtime.js';
import {
  MAX_GROUP_DEPTH,
  buildGroupTreeIndex,
  cancelGroupConversationRename,
  clampGroupsBodyHeight,
  cleanupGroupResizeDrag,
  clearGroupDeleteConfirm,
  closeGroupCtxMenu,
  closeGroupMenu,
  collectAllConversationStates,
  ensureGroupMenuEl,
  extractRowConversationInfo,
  getDirectPeerDescriptors,
  getGroupConvRowScope,
  getGroupSubtreeHeight,
  getNormalizedGroupChildTokens,
  getOptimisticRenamedTitle,
  isConvRenamingRow,
  isConversationGrouped,
  isGroupDescendant,
  isNonProjectSectionId,
  navigateToConversation,
  openGroupCtxMenu,
  openNativeConversationContextMenu,
  readNativeSidebarProjectIndex,
  renderConvRenameFormHtml,
  renderGroupMenuContent,
  saveGroupsBodyHeight,
  saveSmartGroupCollapsed,
  sendGroupAction,
  submitGroupConversationRename,
  syncGroupedConversationMetadata,
} from './sidebar-data.js';
import {
  extractCascadeId,
  findSidebarRoot,
  mountSlimScroll,
} from './ui-helpers.js';

export function openGroupMenu(anchorEl, conversationInfo) {
  if (!anchorEl || !conversationInfo?.cascadeId) return;
  document.querySelectorAll('[data-aq-menu-open]').forEach((el) => el.removeAttribute('data-aq-menu-open'));
  anchorEl.setAttribute('data-aq-menu-open', '1');
  state.groupsError = '';
  state.groupMenuTarget = conversationInfo;
  const menu = ensureGroupMenuEl();
  menu.classList.add('is-visible');
  renderGroupMenuContent();

  const rect = anchorEl.getBoundingClientRect();
  const mRect = menu.getBoundingClientRect();
  const mw = mRect.width || 224;
  const mh = mRect.height || 180;
  let left = rect.right + 6;
  if (left + mw > window.innerWidth - 8) {
    left = Math.max(8, rect.left - mw - 6);
  }
  let top = rect.top - 4;
  if (top + mh > window.innerHeight - 8) {
    top = Math.max(8, window.innerHeight - mh - 8);
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  if (!state.groups.length) {
    menu.querySelector('input[data-aq-gm-input]')?.focus();
  }
}

function clearConvDragExpandTimer() {
  if (state.convDragLongPressTimer) {
    clearTimeout(state.convDragLongPressTimer);
    state.convDragLongPressTimer = null;
  }
  if (state.convDragExpandTimer) {
    clearTimeout(state.convDragExpandTimer);
    state.convDragExpandTimer = null;
  }
  if (state.convDragHoverGroupTimer) {
    clearTimeout(state.convDragHoverGroupTimer);
    state.convDragHoverGroupTimer = null;
  }
  state.convDragHoverGroupId = '';
}

function ensureConvDragGhostEl() {
  let el = document.getElementById('aq-conv-drag-ghost');
  if (!el) {
    el = document.createElement('div');
    el.id = 'aq-conv-drag-ghost';
    el.setAttribute('aria-hidden', 'true');
    document.body.appendChild(el);
  }
  return el;
}

export function cleanupConversationPointerDrag(opts = {}) {
  clearConvDragExpandTimer();
  if (state.convDragRaf) {
    cancelAnimationFrame(state.convDragRaf);
    state.convDragRaf = 0;
  }
  const d = state.convDrag;
  state.convDrag = null;
  if (d?.started) {
    d.sourceEl?.classList?.remove('is-dragging');
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  }
  document.body.classList.remove('aq-conv-dragging', 'aq-dragging-to-group');
  const panel = document.getElementById('aq-conv-groups');
  if (panel) {
    panel.classList.remove('aq-grp-panel-drop-target');
    panel
      .querySelectorAll(
        '.aq-grp-drop-target, .aq-grp-drag-before, .aq-grp-drag-after, .aq-grp-drag-inside, .aq-grp-drag-root, .aq-grp-item-drag-before, .aq-grp-item-drag-after'
      )
      .forEach((el) =>
        el.classList.remove(
          'aq-grp-drop-target',
          'aq-grp-drag-before',
          'aq-grp-drag-after',
          'aq-grp-drag-inside',
          'aq-grp-drag-root',
          'aq-grp-item-drag-before',
          'aq-grp-item-drag-after'
        )
      );
  }
  const ghost = document.getElementById('aq-conv-drag-ghost');
  if (ghost) ghost.classList.remove('is-visible');
  if (d?.switchedFromProjects && !opts.keepTab) {
    state.sidebarTab = 'projects';
    const sidebar = findSidebarRoot();
    if (sidebar) syncSidebarTabState(sidebar);
  }
}

export function activateConversationPointerDrag(d) {
  if (!d || d.started || state.convDrag !== d) return;
  if (state.convDragLongPressTimer) {
    clearTimeout(state.convDragLongPressTimer);
    state.convDragLongPressTimer = null;
  }
  d.started = true;
  closeGroupMenu();
  closeGroupCtxMenu();
  document.body.classList.add('aq-conv-dragging');
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'grabbing';
  if (d.mode === 'native-row' && state.sidebarTab === 'projects') {
    d.switchedFromProjects = true;
    state.sidebarTab = 'groups';
    const sidebar = findSidebarRoot();
    if (sidebar) syncSidebarTabState(sidebar);
    if (state.groupsCollapsedSection) {
      state.groupsCollapsedSection = false;
      renderSidebarGroupsPanel(true);
    }
  } else if (
    d.mode === 'group-item' ||
    d.mode === 'group-folder' ||
    d.sourceEl?.closest?.('#aq-conv-groups')
  ) {
    d.sourceEl?.classList?.add('is-dragging');
  }
}

export function startConversationPointerDrag({ mode, sourceGroupId = '', sourceEl = null, item, startX, startY }) {
  if (!item?.cascadeId) return;
  cleanupConversationPointerDrag({ keepTab: true });
  const d = {
    mode,
    sourceGroupId,
    sourceEl,
    item,
    startX,
    startY,
    lastX: startX,
    lastY: startY,
    started: false,
    switchedFromProjects: false,
    overPanel: false,
    overGroupId: '',
    overEmptyPanel: false,
    folderDragMode: '',
    folderTargetId: '',
    folderTargetCid: '',
    folderTargetParentId: '',
    itemDropMode: '',
    itemTargetCid: '',
    itemTargetGroupId: '',
  };
  state.convDrag = d;
  if (mode === 'native-row' && state.sidebarTab === 'projects') {
    state.convDragLongPressTimer = setTimeout(() => {
      state.convDragLongPressTimer = null;
      if (state.convDrag !== d || d.started) return;
      activateConversationPointerDrag(d);
      updateConversationDragTarget(d.lastX, d.lastY);
    }, 260);
  }
}

function autoScrollGroupsBodyOnDrag(panel, clientY) {
  const bodyEl = panel?.querySelector?.('.aq-grp-body');
  if (!bodyEl || bodyEl.scrollHeight <= bodyEl.clientHeight + 2) return false;
  const rect = bodyEl.getBoundingClientRect();
  if (rect.height <= 0) return false;
  const prevTop = bodyEl.scrollTop;
  const edgePx = Math.min(26, Math.floor(rect.height * 0.22));
  if (clientY >= rect.top - 8 && clientY < rect.top + edgePx && prevTop > 0) {
    const ratio = Math.min(1, (rect.top + edgePx - clientY) / Math.max(1, edgePx));
    bodyEl.scrollTop = Math.max(0, prevTop - Math.ceil(2 + ratio * 6));
  } else if (
    clientY > rect.bottom - edgePx &&
    clientY <= rect.bottom + 8 &&
    prevTop + bodyEl.clientHeight < bodyEl.scrollHeight
  ) {
    const ratio = Math.min(1, (clientY - (rect.bottom - edgePx)) / Math.max(1, edgePx));
    bodyEl.scrollTop = Math.min(
      bodyEl.scrollHeight - bodyEl.clientHeight,
      prevTop + Math.ceil(2 + ratio * 6)
    );
  }
  return bodyEl.scrollTop !== prevTop;
}

function scheduleConvDragAutoScrollTick() {
  if (!state.convDragRaf && !state.disposed && state.convDrag?.started) {
    state.convDragRaf = requestAnimationFrame(() => {
      state.convDragRaf = 0;
      const active = state.convDrag;
      if (!state.disposed && active?.started) {
        updateConversationDragTarget(active.lastX, active.lastY);
      }
    });
  }
}

function resolvePeerInsertHit(peers, fromIdx, clientY) {
  if (!Array.isArray(peers) || peers.length === 0) return null;
  if (fromIdx >= 0 && peers.length < 2) return null;
  const rects = peers.map((p) => p.el.getBoundingClientRect());
  const fRect = rects[0];
  const lRect = rects[rects.length - 1];
  if (fRect.height > 0 && clientY < fRect.top) {
    return fromIdx !== 0 ? { peer: peers[0], mode: 'before' } : null;
  }
  if (lRect.height > 0 && clientY > lRect.bottom) {
    return fromIdx !== peers.length - 1 ? { peer: peers[peers.length - 1], mode: 'after' } : null;
  }
  let hitIdx = -1;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (r.height > 0 && clientY >= r.top - 1 && clientY <= r.bottom + 1) {
      hitIdx = i;
      break;
    }
  }
  if (hitIdx < 0 || hitIdx === fromIdx) return null;
  const r = rects[hitIdx];
  if (fromIdx >= 0 && hitIdx === fromIdx + 1) {
    return clientY >= r.top + r.height * 0.2 ? { peer: peers[hitIdx], mode: 'after' } : null;
  }
  if (fromIdx >= 0 && hitIdx === fromIdx - 1) {
    return clientY <= r.bottom - r.height * 0.2 ? { peer: peers[hitIdx], mode: 'before' } : null;
  }
  return {
    peer: peers[hitIdx],
    mode: clientY <= r.top + r.height / 2 ? 'before' : 'after',
  };
}

function syncHoverExpandCollapsedGroup(candidateGroupId) {
  const targetGrp = candidateGroupId
    ? state.groups.find((g) => g.id === candidateGroupId)
    : null;
  if (targetGrp && targetGrp.collapsed) {
    if (state.convDragHoverGroupId !== targetGrp.id) {
      if (state.convDragHoverGroupTimer) clearTimeout(state.convDragHoverGroupTimer);
      state.convDragHoverGroupId = targetGrp.id;
      state.convDragHoverGroupTimer = setTimeout(() => {
        state.convDragHoverGroupTimer = null;
        const gid = state.convDragHoverGroupId;
        state.convDragHoverGroupId = '';
        if (state.convDrag?.started && gid) {
          const latest = state.groups.find((g) => g.id === gid);
          if (latest?.collapsed) {
            sendGroupAction({ type: 'toggle-collapse', groupId: gid });
          }
        }
      }, 350);
    }
  } else if (state.convDragHoverGroupTimer) {
    clearTimeout(state.convDragHoverGroupTimer);
    state.convDragHoverGroupTimer = null;
    state.convDragHoverGroupId = '';
  } else {
    state.convDragHoverGroupId = '';
  }
}

function updateFolderDragTarget(d, panel, clientX, clientY) {
  const dragId = d.sourceGroupId;
  const dragGrp = state.groups.find((g) => g.id === dragId);
  const ghost = ensureConvDragGhostEl();
  if (!dragGrp || !panel || !panel.isConnected) {
    syncHoverExpandCollapsedGroup('');
    if (panel) {
      panel
        .querySelectorAll(
          '.aq-grp-drag-before, .aq-grp-drag-after, .aq-grp-drag-inside, .aq-grp-drag-root, .aq-grp-item-drag-before, .aq-grp-item-drag-after'
        )
        .forEach((el) =>
          el.classList.remove(
            'aq-grp-drag-before',
            'aq-grp-drag-after',
            'aq-grp-drag-inside',
            'aq-grp-drag-root',
            'aq-grp-item-drag-before',
            'aq-grp-item-drag-after'
          )
        );
    }
    d.folderDragMode = '';
    d.folderTargetId = '';
    d.folderTargetCid = '';
    d.folderTargetParentId = '';
    ghost.classList.remove('is-visible');
    return;
  }

  // 1. Scroll & read layout bounds BEFORE mutating classes to avoid forced synchronous reflow
  const didScroll = autoScrollGroupsBodyOnDrag(panel, clientY);
  let nextMode = '';
  let nextTargetId = '';
  let nextTargetCid = '';
  let nextParentId = '';
  let highlightEl = null;
  let highlightClass = '';

  const smartHdr = panel.querySelector('[data-aq-smart-hdr]');
  if (smartHdr && dragGrp.parentId) {
    const sRect = smartHdr.getBoundingClientRect();
    if (
      sRect.height > 0 &&
      clientY >= sRect.top - 4 &&
      clientY <= sRect.bottom + 4 &&
      clientX >= sRect.left - 8 &&
      clientX <= sRect.right + 8
    ) {
      nextMode = 'root';
      highlightEl = smartHdr;
      highlightClass = 'aq-grp-drag-root';
    }
  }

  if (!nextMode) {
    const tree = buildGroupTreeIndex(state.groups);
    const dragHeight = getGroupSubtreeHeight(tree.childrenByParent, dragId);
    const bodyEl = panel.querySelector('.aq-grp-body');
    const bodyRect = bodyEl?.getBoundingClientRect?.();
    const topWrap = panel.querySelector('.aq-grp-top-wrap') || panel;
    const tRect = topWrap.getBoundingClientRect();
    const inHoriz =
      tRect.width > 0 && clientX >= tRect.left - 8 && clientX <= tRect.right + 8;
    const inBodyVert =
      !bodyRect || bodyRect.height <= 0
        ? true
        : clientY >= bodyRect.top - 2 && clientY <= bodyRect.bottom + 2;

    let bestBlock = null;
    let bestDepth = -1;
    if (inHoriz && inBodyVert) {
      const blocks = panel.querySelectorAll('[data-aq-grp-block]');
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        const bRect = b.getBoundingClientRect();
        if (bRect.height <= 0) continue;
        if (
          clientY >= bRect.top - 1 &&
          clientY <= bRect.bottom + 1 &&
          clientX >= bRect.left - 8 &&
          clientX <= bRect.right + 8
        ) {
          const depth = Number.parseInt(b.getAttribute('data-aq-grp-depth') || '0', 10) || 0;
          if (depth >= bestDepth) {
            bestDepth = depth;
            bestBlock = b;
          }
        }
      }
    }

    if (bestBlock) {
      const targetId = bestBlock.getAttribute('data-aq-grp-block') || '';
      if (targetId && targetId === (dragGrp.parentId || '')) {
        // Pointer is inside the dragged subfolder's own expanded parent folder:
        // allow mixed sorting with sibling conversations/subfolders without ejecting out to outer level
        const ownPeers = getDirectPeerDescriptors(bestBlock);
        const fromPeerIdx = ownPeers.findIndex((p) => p.token === `g:${dragId}`);
        const parentHdr = bestBlock.querySelector(':scope > [data-aq-grp-hdr]');
        const phRect = parentHdr?.getBoundingClientRect?.();
        if (phRect && phRect.height > 0 && clientY <= phRect.bottom) {
          const rel = (clientY - phRect.top) / phRect.height;
          const ownParentGrp = tree.byId.get(targetId);
          const outerParentId = ownParentGrp?.parentId || '';
          const outerParentDepth = outerParentId ? (tree.depthById.get(outerParentId) ?? 0) : -1;
          const canPullBeforeParent = outerParentDepth + 1 + dragHeight < MAX_GROUP_DEPTH;
          if (rel <= 0.5 && canPullBeforeParent) {
            nextMode = 'before';
            nextTargetId = targetId;
            nextParentId = outerParentId;
            highlightEl = bestBlock;
            highlightClass = 'aq-grp-drag-before';
          } else if (rel > 0.5 && ownPeers.length >= 2 && fromPeerIdx > 0) {
            const firstPeer = ownPeers[0];
            nextMode = 'before';
            nextParentId = targetId;
            highlightEl = firstPeer.el;
            if (firstPeer.kind === 'group') {
              nextTargetId = firstPeer.id;
              highlightClass = 'aq-grp-drag-before';
            } else {
              nextTargetCid = firstPeer.id;
              highlightClass = 'aq-grp-item-drag-before';
            }
          }
        } else {
          const peerHit = resolvePeerInsertHit(ownPeers, fromPeerIdx, clientY);
          if (peerHit) {
            nextMode = peerHit.mode;
            nextParentId = targetId;
            highlightEl = peerHit.peer.el;
            if (peerHit.peer.kind === 'group') {
              nextTargetId = peerHit.peer.id;
              highlightClass =
                peerHit.mode === 'before' ? 'aq-grp-drag-before' : 'aq-grp-drag-after';
            } else {
              nextTargetCid = peerHit.peer.id;
              highlightClass =
                peerHit.mode === 'before' ? 'aq-grp-item-drag-before' : 'aq-grp-item-drag-after';
            }
          }
        }
      } else if (targetId && targetId !== dragId && !isGroupDescendant(state.groups, dragId, targetId)) {
        const targetDepth = tree.depthById.get(targetId) ?? 0;
        const canNestInside =
          (dragGrp.parentId || '') !== targetId && targetDepth + 1 + dragHeight < MAX_GROUP_DEPTH;
        const targetGrp = tree.byId.get(targetId);
        const targetParentId = targetGrp?.parentId || '';
        const targetParentDepth = targetParentId ? (tree.depthById.get(targetParentId) ?? 0) : -1;
        const canBeSibling = targetParentDepth + 1 + dragHeight < MAX_GROUP_DEPTH;
        const sameParent = (dragGrp.parentId || '') === targetParentId;
        let fromSibIdx = -1;
        let toSibIdx = -1;
        if (sameParent) {
          if (targetParentId) {
            const parentGrp = tree.byId.get(targetParentId);
            const peerTokens = getNormalizedGroupChildTokens(
              parentGrp,
              tree.childrenByParent.get(targetParentId) || []
            );
            fromSibIdx = peerTokens.indexOf(`g:${dragId}`);
            toSibIdx = peerTokens.indexOf(`g:${targetId}`);
          } else {
            const rootSiblings = tree.childrenByParent.get('') || [];
            fromSibIdx = rootSiblings.findIndex((g) => g.id === dragId);
            toSibIdx = rootSiblings.findIndex((g) => g.id === targetId);
          }
        }
        const isBeforeNoop = sameParent && fromSibIdx >= 0 && toSibIdx === fromSibIdx + 1;
        const isAfterNoop = sameParent && fromSibIdx >= 0 && toSibIdx === fromSibIdx - 1;

        const hdr = bestBlock.querySelector(':scope > [data-aq-grp-hdr]');
        const hRect = hdr?.getBoundingClientRect?.();
        const onHeader = Boolean(
          targetGrp?.collapsed || (hRect && hRect.height > 0 && clientY <= hRect.bottom)
        );

        if (!onHeader) {
          if (canNestInside) {
            const targetPeers = getDirectPeerDescriptors(bestBlock);
            const peerHit =
              targetPeers.length >= 1 ? resolvePeerInsertHit(targetPeers, -1, clientY) : null;
            if (peerHit) {
              nextMode = peerHit.mode;
              nextParentId = targetId;
              highlightEl = peerHit.peer.el;
              if (peerHit.peer.kind === 'group') {
                nextTargetId = peerHit.peer.id;
                highlightClass =
                  peerHit.mode === 'before' ? 'aq-grp-drag-before' : 'aq-grp-drag-after';
              } else {
                nextTargetCid = peerHit.peer.id;
                highlightClass =
                  peerHit.mode === 'before'
                    ? 'aq-grp-item-drag-before'
                    : 'aq-grp-item-drag-after';
              }
            } else {
              nextMode = 'inside';
              nextTargetId = targetId;
              highlightEl = bestBlock;
              highlightClass = 'aq-grp-drag-inside';
            }
          } else if (!isAfterNoop && canBeSibling) {
            nextMode = 'after';
            nextTargetId = targetId;
            nextParentId = targetParentId;
            highlightEl = bestBlock;
            highlightClass = 'aq-grp-drag-after';
          }
        } else {
          const rel = hRect && hRect.height > 0 ? (clientY - hRect.top) / hRect.height : 0.5;
          let mode = '';
          if (!targetGrp?.collapsed && canNestInside) {
            if (isBeforeNoop) {
              if (rel >= 0.18) mode = 'inside';
            } else if (rel <= 0.32 && canBeSibling) {
              mode = 'before';
            } else {
              mode = 'inside';
            }
          } else if (!canNestInside) {
            if (isBeforeNoop) {
              mode = rel >= 0.22 ? 'after' : '';
            } else if (isAfterNoop) {
              mode = rel <= 0.78 ? 'before' : '';
            } else {
              mode = rel <= 0.5 ? 'before' : 'after';
            }
          } else if (isBeforeNoop) {
            if (rel >= 0.55) mode = 'after';
            else if (rel >= 0.18) mode = 'inside';
          } else if (isAfterNoop) {
            if (rel <= 0.45) mode = 'before';
            else if (rel <= 0.82) mode = 'inside';
          } else if (rel <= 0.32) {
            mode = 'before';
          } else if (rel < 0.68) {
            mode = 'inside';
          } else {
            mode = 'after';
          }

          if ((mode === 'before' || mode === 'after') && !canBeSibling) {
            mode = canNestInside ? 'inside' : '';
          }
          if (mode) {
            nextMode = mode;
            nextTargetId = targetId;
            nextParentId = mode === 'inside' ? '' : targetParentId;
            highlightEl = bestBlock;
            highlightClass =
              mode === 'inside'
                ? 'aq-grp-drag-inside'
                : mode === 'before'
                  ? 'aq-grp-drag-before'
                  : 'aq-grp-drag-after';
          }
        }
      }
    } else if (
      inHoriz &&
      tRect.height > 0 &&
      clientY >= tRect.top - 6 &&
      clientY <= tRect.bottom + 8 &&
      dragHeight < MAX_GROUP_DEPTH
    ) {
      const topBlocks = bodyEl ? [...bodyEl.querySelectorAll(':scope > [data-aq-grp-block]')] : [];
      if (topBlocks.length > 0) {
        const firstBlock = topBlocks[0];
        const firstId = firstBlock.getAttribute('data-aq-grp-block') || '';
        const fRect = firstBlock.getBoundingClientRect();
        const lastBlock = topBlocks[topBlocks.length - 1];
        const lastId = lastBlock.getAttribute('data-aq-grp-block') || '';
        const lRect = lastBlock.getBoundingClientRect();
        if (fRect.height > 0 && clientY < fRect.top && firstId && firstId !== dragId) {
          nextMode = 'before';
          nextTargetId = firstId;
          highlightEl = firstBlock;
          highlightClass = 'aq-grp-drag-before';
        } else if (lRect.height > 0 && clientY > lRect.bottom && lastId && lastId !== dragId) {
          nextMode = 'after';
          nextTargetId = lastId;
          highlightEl = lastBlock;
          highlightClass = 'aq-grp-drag-after';
        }
      }
    }
  }

  syncHoverExpandCollapsedGroup(nextMode === 'inside' && nextTargetId ? nextTargetId : '');

  // 2. Write DOM classes in one batch
  panel
    .querySelectorAll(
      '.aq-grp-drag-before, .aq-grp-drag-after, .aq-grp-drag-inside, .aq-grp-drag-root, .aq-grp-item-drag-before, .aq-grp-item-drag-after'
    )
    .forEach((el) =>
      el.classList.remove(
        'aq-grp-drag-before',
        'aq-grp-drag-after',
        'aq-grp-drag-inside',
        'aq-grp-drag-root',
        'aq-grp-item-drag-before',
        'aq-grp-item-drag-after'
      )
    );
  if (highlightEl && highlightClass) {
    highlightEl.classList.add(highlightClass);
  }

  d.folderDragMode = nextMode;
  d.folderTargetId = nextTargetId;
  d.folderTargetCid = nextTargetCid;
  d.folderTargetParentId = nextParentId;

  const anchorParentId = nextParentId || dragGrp.parentId || '';
  let badgeText = '';
  if (nextMode === 'root') {
    badgeText = '移至顶层';
  } else if (nextTargetCid && anchorParentId) {
    const pGrp = state.groups.find((g) => g.id === anchorParentId);
    const tItem = pGrp?.items?.find(
      (it) => String(it.cascadeId || '').toLowerCase() === nextTargetCid.toLowerCase()
    );
    const rawTitle = String(tItem?.title || '').trim();
    const shortTitle = rawTitle.length > 5 ? `${rawTitle.slice(0, 4)}…` : rawTitle;
    badgeText = shortTitle
      ? `移到 ${shortTitle} ${nextMode === 'before' ? '前' : '后'}`
      : nextMode === 'before'
        ? '移至上方'
        : '移至下方';
  } else if (nextTargetId) {
    const tGrp = state.groups.find((g) => g.id === nextTargetId);
    if (tGrp?.name) {
      const shortName = tGrp.name.length > 6 ? `${tGrp.name.slice(0, 5)}…` : tGrp.name;
      badgeText =
        nextMode === 'inside'
          ? `放入 ${shortName}`
          : nextMode === 'before'
            ? `移到 ${shortName} 前`
            : `移到 ${shortName} 后`;
    }
  }

  const ghostSig = `folder|${d.item.title}|${badgeText}`;
  if (ghost.dataset.sig !== ghostSig) {
    ghost.dataset.sig = ghostSig;
    ghost.innerHTML = `
      <span class="aq-cdg-ico">${SVG_FOLDER}</span>
      <span class="aq-cdg-title">${escapeHtml(d.item.title)}</span>
      ${badgeText ? `<span class="aq-cdg-badge">${escapeHtml(badgeText)}</span>` : ''}
    `;
  }
  const left = Math.min(window.innerWidth - 236, Math.max(8, Math.round(clientX + 12)));
  const top = Math.min(window.innerHeight - 38, Math.max(8, Math.round(clientY - 14)));
  ghost.style.left = `${left}px`;
  ghost.style.top = `${top}px`;
  ghost.classList.add('is-visible');
  if (didScroll) scheduleConvDragAutoScrollTick();
}

export function updateConversationDragTarget(clientX, clientY) {
  const d = state.convDrag;
  if (!d || !d.started) return;
  d.lastX = clientX;
  d.lastY = clientY;
  const panel = document.getElementById('aq-conv-groups');
  if (d.mode === 'group-folder') {
    updateFolderDragTarget(d, panel, clientX, clientY);
    return;
  }
  if (!panel || !panel.isConnected) {
    syncHoverExpandCollapsedGroup('');
    d.overPanel = false;
    d.overGroupId = '';
    d.overEmptyPanel = false;
    d.itemDropMode = '';
    d.itemTargetCid = '';
    d.itemTargetGroupId = '';
    document.body.classList.remove('aq-dragging-to-group');
    const ghost = document.getElementById('aq-conv-drag-ghost');
    if (ghost) ghost.classList.remove('is-visible');
    return;
  }

  // 1. Read layout bounds BEFORE mutating classes to avoid forced synchronous reflow
  const pRect = panel.getBoundingClientRect();
  const inPanel =
    pRect.width > 0 &&
    pRect.height > 0 &&
    clientX >= pRect.left - 8 &&
    clientX <= pRect.right + 8 &&
    clientY >= pRect.top - 4 &&
    clientY <= pRect.bottom + 4;

  const didScroll = inPanel ? autoScrollGroupsBodyOnDrag(panel, clientY) : false;

  const topWrap = panel.querySelector('.aq-grp-top-wrap') || panel;
  const tRect = topWrap.getBoundingClientRect();
  const inTopArea =
    tRect.width > 0 &&
    tRect.height > 0 &&
    clientX >= tRect.left - 8 &&
    clientX <= tRect.right + 8 &&
    clientY >= tRect.top - 4 &&
    clientY <= tRect.bottom + 4;

  const bodyEl = panel.querySelector('.aq-grp-body');
  const bodyRect = bodyEl?.getBoundingClientRect?.();
  const inGroupsBody =
    inTopArea &&
    (!bodyRect || bodyRect.height <= 0 || (clientY >= bodyRect.top - 2 && clientY <= bodyRect.bottom + 2));

  const allBlocks = panel.querySelectorAll('[data-aq-grp-block]');
  let rawHitGroupId = '';
  let rawHitBlock = null;
  if (inGroupsBody) {
    let bestDepth = -1;
    for (let i = 0; i < allBlocks.length; i++) {
      const b = allBlocks[i];
      const bRect = b.getBoundingClientRect();
      if (bRect.height <= 0) continue;
      if (clientY >= bRect.top - 1 && clientY <= bRect.bottom + 1) {
        const depth = Number.parseInt(b.getAttribute('data-aq-grp-depth') || '0', 10) || 0;
        if (depth >= bestDepth) {
          bestDepth = depth;
          rawHitGroupId = b.getAttribute('data-aq-grp-block') || '';
          rawHitBlock = b;
        }
      }
    }
  }

  let hitGroupId = rawHitGroupId;
  let nextItemDropMode = '';
  let nextItemTargetCid = '';
  let nextItemTargetGroupId = '';
  let pickedEl = null;
  let pickedClass = '';

  if (inGroupsBody && rawHitBlock && rawHitGroupId) {
    const rawHitGrp = state.groups.find((g) => g.id === rawHitGroupId);
    const hdr = rawHitBlock.querySelector(':scope > [data-aq-grp-hdr]');
    const hRect = hdr?.getBoundingClientRect?.();
    const onHeader = Boolean(
      rawHitGrp?.collapsed || (hRect && hRect.height > 0 && clientY <= hRect.bottom)
    );
    const dragCidLower = String(d.item?.cascadeId || '').toLowerCase();
    const isSameGroupDrag = d.mode === 'group-item' && d.sourceGroupId === rawHitGroupId;

    const assignFirstPeerBefore = (peers, containerGroupId) => {
      const firstPeer = peers[0];
      if (!firstPeer) return false;
      hitGroupId = containerGroupId;
      nextItemDropMode = 'before';
      pickedEl = firstPeer.el;
      if (firstPeer.kind === 'group') {
        nextItemTargetGroupId = firstPeer.id;
        pickedClass = 'aq-grp-drag-before';
      } else {
        nextItemTargetCid = firstPeer.id;
        pickedClass = 'aq-grp-item-drag-before';
      }
      return true;
    };

    if (onHeader) {
      const parentGrpId = rawHitGrp?.parentId || '';
      const rel = hRect && hRect.height > 0 ? (clientY - hRect.top) / hRect.height : 0.5;
      if (parentGrpId) {
        let parentBlock = null;
        for (let i = 0; i < allBlocks.length; i++) {
          if (allBlocks[i].getAttribute('data-aq-grp-block') === parentGrpId) {
            parentBlock = allBlocks[i];
            break;
          }
        }
        const parentPeers = getDirectPeerDescriptors(parentBlock);
        const fromInParentIdx = parentPeers.findIndex((p) => p.token === `c:${dragCidLower}`);
        const subPeerIdx = parentPeers.findIndex(
          (p) => p.kind === 'group' && p.id === rawHitGroupId
        );
        const checkNoop =
          (d.mode === 'group-item' && d.sourceGroupId === parentGrpId) ||
          (d.mode === 'native-row' && fromInParentIdx >= 0);
        const isBeforeNoop = checkNoop && fromInParentIdx >= 0 && subPeerIdx === fromInParentIdx + 1;
        const isAfterNoop = checkNoop && fromInParentIdx >= 0 && subPeerIdx === fromInParentIdx - 1;

        let subMode = 'inside';
        if (rawHitGrp?.collapsed) {
          if (isBeforeNoop) {
            if (rel >= 0.62) subMode = 'after';
            else if (rel >= 0.18) subMode = 'inside';
            else subMode = '';
          } else if (isAfterNoop) {
            if (rel <= 0.38) subMode = 'before';
            else if (rel <= 0.82) subMode = 'inside';
            else subMode = '';
          } else if (rel <= 0.3) {
            subMode = 'before';
          } else if (rel < 0.7) {
            subMode = 'inside';
          } else {
            subMode = 'after';
          }
        } else if (isBeforeNoop) {
          subMode = rel >= 0.18 ? 'inside' : '';
        } else if (rel <= 0.32) {
          subMode = 'before';
        } else {
          subMode = 'inside';
        }

        if (subMode === 'before' || subMode === 'after') {
          hitGroupId = parentGrpId;
          nextItemDropMode = subMode;
          nextItemTargetGroupId = rawHitGroupId;
          pickedEl = rawHitBlock;
          pickedClass = subMode === 'before' ? 'aq-grp-drag-before' : 'aq-grp-drag-after';
        } else if (subMode === 'inside') {
          if (isSameGroupDrag) {
            const ownPeers = getDirectPeerDescriptors(rawHitBlock);
            const ownIdx = ownPeers.findIndex((p) => p.token === `c:${dragCidLower}`);
            if (!(ownPeers.length >= 2 && ownIdx > 0 && assignFirstPeerBefore(ownPeers, rawHitGroupId))) {
              hitGroupId = '';
            }
          } else {
            hitGroupId = rawHitGroupId;
          }
        } else {
          hitGroupId = '';
        }
      } else if (isSameGroupDrag) {
        const ownPeers = getDirectPeerDescriptors(rawHitBlock);
        const ownIdx = ownPeers.findIndex((p) => p.token === `c:${dragCidLower}`);
        if (
          !rawHitGrp?.collapsed &&
          ownPeers.length >= 2 &&
          ownIdx > 0 &&
          assignFirstPeerBefore(ownPeers, rawHitGroupId)
        ) {
          // handled
        } else {
          hitGroupId = '';
        }
      } else {
        hitGroupId = rawHitGroupId;
      }
    } else {
      const targetPeers = getDirectPeerDescriptors(rawHitBlock);
      if (targetPeers.length === 0) {
        hitGroupId = isSameGroupDrag ? '' : rawHitGroupId;
      } else {
        const fromPeerIdx =
          isSameGroupDrag || d.mode === 'native-row'
            ? targetPeers.findIndex((p) => p.token === `c:${dragCidLower}`)
            : -1;
        const peerHit = resolvePeerInsertHit(targetPeers, fromPeerIdx, clientY);
        if (peerHit) {
          if (
            !isSameGroupDrag &&
            d.mode === 'group-item' &&
            peerHit.peer.token === `c:${dragCidLower}`
          ) {
            hitGroupId = rawHitGroupId;
          } else {
            hitGroupId = rawHitGroupId;
            nextItemDropMode = peerHit.mode;
            pickedEl = peerHit.peer.el;
            if (peerHit.peer.kind === 'group') {
              nextItemTargetGroupId = peerHit.peer.id;
              pickedClass =
                peerHit.mode === 'before' ? 'aq-grp-drag-before' : 'aq-grp-drag-after';
            } else {
              nextItemTargetCid = peerHit.peer.id;
              pickedClass =
                peerHit.mode === 'before' ? 'aq-grp-item-drag-before' : 'aq-grp-item-drag-after';
            }
          }
        } else {
          hitGroupId = isSameGroupDrag || fromPeerIdx >= 0 ? '' : rawHitGroupId;
        }
      }
    }
  }

  // Hovering over any collapsed target folder auto-expands it so users can inspect or drop inside
  syncHoverExpandCollapsedGroup(inGroupsBody && hitGroupId && !nextItemDropMode ? hitGroupId : '');

  // 2. Write DOM classes in one batch
  if (d.mode === 'native-row' && document.body.classList.contains('aq-dragging-to-group') !== inPanel) {
    document.body.classList.toggle('aq-dragging-to-group', inPanel);
  }
  panel
    .querySelectorAll(
      '.aq-grp-drag-before, .aq-grp-drag-after, .aq-grp-item-drag-before, .aq-grp-item-drag-after'
    )
    .forEach((el) =>
      el.classList.remove(
        'aq-grp-drag-before',
        'aq-grp-drag-after',
        'aq-grp-item-drag-before',
        'aq-grp-item-drag-after'
      )
    );
  if (pickedEl && pickedClass) {
    pickedEl.classList.add(pickedClass);
  }
  for (let i = 0; i < allBlocks.length; i++) {
    const b = allBlocks[i];
    const gid = b.getAttribute('data-aq-grp-block') || '';
    b.classList.toggle(
      'aq-grp-drop-target',
      Boolean(hitGroupId && !nextItemDropMode && gid === hitGroupId)
    );
  }

  const overEmptyPanel = Boolean(inTopArea && state.groups.length === 0 && !state.groupCreating);
  panel.classList.toggle('aq-grp-panel-drop-target', overEmptyPanel);

  d.overPanel = inPanel;
  d.overGroupId = hitGroupId;
  d.overEmptyPanel = overEmptyPanel;
  d.itemDropMode = nextItemDropMode;
  d.itemTargetCid = nextItemTargetCid;
  d.itemTargetGroupId = nextItemTargetGroupId;

  const showGhost = Boolean(d.switchedFromProjects || d.mode === 'group-item' || inPanel);
  const ghost = ensureConvDragGhostEl();
  if (!showGhost) {
    ghost.classList.remove('is-visible');
    if (didScroll) scheduleConvDragAutoScrollTick();
    return;
  }

  const verb = d.mode === 'native-row' ? '插到' : '移到';
  let badgeText = '';
  if (nextItemDropMode && nextItemTargetGroupId) {
    const tGrp = state.groups.find((g) => g.id === nextItemTargetGroupId);
    const rawName = String(tGrp?.name || '').trim();
    const shortName = rawName.length > 6 ? `${rawName.slice(0, 5)}…` : rawName;
    badgeText = shortName
      ? `${verb} ${shortName} ${nextItemDropMode === 'before' ? '前' : '后'}`
      : nextItemDropMode === 'before'
        ? '移至上方'
        : '移至下方';
  } else if (nextItemDropMode && nextItemTargetCid) {
    const containerGrp = state.groups.find((g) => g.id === hitGroupId);
    const tItem = containerGrp?.items?.find(
      (it) => String(it.cascadeId || '').toLowerCase() === nextItemTargetCid.toLowerCase()
    );
    const rawTitle = String(tItem?.title || '').trim();
    const shortTitle = rawTitle.length > 5 ? `${rawTitle.slice(0, 4)}…` : rawTitle;
    badgeText = shortTitle
      ? `${verb} ${shortTitle} ${nextItemDropMode === 'before' ? '前' : '后'}`
      : nextItemDropMode === 'before'
        ? '移至上方'
        : '移至下方';
  } else if (hitGroupId) {
    const targetGrp = state.groups.find((g) => g.id === hitGroupId);
    if (targetGrp?.name) {
      badgeText = `${d.mode === 'group-item' ? '移至' : '加入'} ${targetGrp.name}`;
    }
  } else if (overEmptyPanel) {
    badgeText = '新建分组';
  }

  const ghostSig = `${d.item.title}|${badgeText}`;
  if (ghost.dataset.sig !== ghostSig) {
    ghost.dataset.sig = ghostSig;
    ghost.innerHTML = `
      <span class="aq-cdg-ico">${SVG_FOLDER}</span>
      <span class="aq-cdg-title">${escapeHtml(d.item.title)}</span>
      ${badgeText ? `<span class="aq-cdg-badge">${escapeHtml(badgeText)}</span>` : ''}
    `;
  }
  const left = Math.min(window.innerWidth - 236, Math.max(8, Math.round(clientX + 12)));
  const top = Math.min(window.innerHeight - 38, Math.max(8, Math.round(clientY - 14)));
  ghost.style.left = `${left}px`;
  ghost.style.top = `${top}px`;
  ghost.classList.add('is-visible');
  if (didScroll) scheduleConvDragAutoScrollTick();
}

const SMART_EXIT_GRACE_MS = 1200;

function renderConvStatusBadgeHtml(status) {
  if (status === 'waiting') {
    return '<span class="aq-grp-item-status" data-aq-grp-status="waiting" aria-label="等待确认" title="等待确认"><span class="aq-grp-status-waiting" aria-hidden="true"><span class="aq-grp-status-waiting-halo"></span><span class="aq-grp-status-waiting-core"></span></span></span>';
  }
  if (status === 'running') {
    return '<span class="aq-grp-item-status" data-aq-grp-status="running" aria-label="正在运行" title="正在运行"><span class="aq-grp-status-spinner" aria-hidden="true"><span></span><span></span><span></span><span></span></span></span>';
  }
  if (status === 'unread') {
    return '<span class="aq-grp-item-status" data-aq-grp-status="unread" aria-label="未读消息" title="未读"><span class="aq-grp-status-unread" aria-hidden="true"><span class="aq-grp-status-unread-halo"></span><span class="aq-grp-status-unread-core"></span></span></span>';
  }
  return '';
}

function stabilizeSmartActiveItems(rawItems, activeCid) {
  const now = Date.now();
  const freshByCid = new Map();
  const brandNew = [];
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    const key = String(it.cascadeId || '').toLowerCase();
    if (!key || state.hiddenKeepAliveCids.has(key)) continue;
    freshByCid.set(key, it);
    const prev = state.smartStableMap.get(key);
    if (prev) {
      prev.item = it;
      prev.missingSince = 0;
      prev.retainedWhileActive = false;
    } else {
      brandNew.push({ key, item: it });
    }
  }
  if (brandNew.length > 0) {
    brandNew.sort((a, b) => (b.item.lastModifiedMs || 0) - (a.item.lastModifiedMs || 0));
    for (let i = 0; i < brandNew.length; i++) {
      const { key, item } = brandNew[i];
      state.smartStableMap.set(key, {
        item,
        missingSince: 0,
        retainedWhileActive: false,
        seq: state.smartNextSeq++,
      });
    }
  }

  let nextWakeInMs = 0;
  for (const [key, entry] of state.smartStableMap.entries()) {
    if (freshByCid.has(key)) continue;
    const meta = state.trajMetaById[key] || null;
    if (meta?.archived || state.hiddenKeepAliveCids.has(key)) {
      state.smartStableMap.delete(key);
      continue;
    }
    const isCurrentPage = Boolean(activeCid && key === activeCid);
    if (isCurrentPage) {
      // Keep the active page in "进行中" while the user is still viewing it;
      // clear unread immediately on open, or clear running/waiting after brief grace to prevent flicker.
      if (entry.retainedWhileActive || entry.item?.status === 'unread') {
        entry.retainedWhileActive = true;
        entry.missingSince = 0;
        const nextTitle = meta?.title || entry.item?.title || '';
        const nextProject = meta?.project ?? entry.item?.project ?? '';
        if (entry.item?.status || entry.item?.title !== nextTitle || entry.item?.project !== nextProject) {
          entry.item = { ...entry.item, title: nextTitle, project: nextProject, status: '' };
        }
        continue;
      }
      if (!entry.missingSince) {
        entry.missingSince = now;
      }
      const elapsed = now - entry.missingSince;
      if (elapsed >= SMART_EXIT_GRACE_MS) {
        entry.retainedWhileActive = true;
        entry.missingSince = 0;
        const nextTitle = meta?.title || entry.item?.title || '';
        const nextProject = meta?.project ?? entry.item?.project ?? '';
        entry.item = { ...entry.item, title: nextTitle, project: nextProject, status: '' };
      } else {
        const remain = SMART_EXIT_GRACE_MS - elapsed + 40;
        if (!nextWakeInMs || remain < nextWakeInMs) {
          nextWakeInMs = remain;
        }
      }
      continue;
    }

    if (entry.retainedWhileActive) {
      state.smartStableMap.delete(key);
      continue;
    }
    if (!entry.missingSince) {
      entry.missingSince = now;
    }
    const elapsed = now - entry.missingSince;
    if (elapsed >= SMART_EXIT_GRACE_MS) {
      state.smartStableMap.delete(key);
    } else {
      const remain = SMART_EXIT_GRACE_MS - elapsed + 40;
      if (!nextWakeInMs || remain < nextWakeInMs) {
        nextWakeInMs = remain;
      }
    }
  }

  if (nextWakeInMs > 0) {
    if (!state.smartGraceTimer) {
      state.smartGraceTimer = setTimeout(() => {
        state.smartGraceTimer = null;
        renderSidebarGroupsPanel();
      }, nextWakeInMs);
    }
  } else if (state.smartGraceTimer) {
    clearTimeout(state.smartGraceTimer);
    state.smartGraceTimer = null;
  }

  // Lock relative order by first-seen sequence so running/waiting transitions never reshuffle items
  const entries = [...state.smartStableMap.values()];
  entries.sort((a, b) => a.seq - b.seq);
  return entries.map((e) => e.item);
}

function patchItemStatusBadgeInPlace(itemEl, nextStatus) {
  const normStatus = nextStatus || '';
  const prevStatus = itemEl.dataset.aqStatus || '';
  if (prevStatus === normStatus) return;
  itemEl.dataset.aqStatus = normStatus;
  const existing = itemEl.querySelector(':scope > .aq-grp-item-status');
  if (!normStatus) {
    if (existing) existing.remove();
    return;
  }
  const actionsEl = itemEl.querySelector(':scope > .aq-grp-item-actions');
  const html = renderConvStatusBadgeHtml(normStatus);
  if (existing) {
    existing.outerHTML = html;
  } else if (actionsEl) {
    actionsEl.insertAdjacentHTML('beforebegin', html);
  } else {
    itemEl.insertAdjacentHTML('beforeend', html);
  }
}

function renderConvProjectSubHtml(project) {
  if (project) {
    return `<span class="aq-grp-item-sub">${SVG_FOLDER}<span>${escapeHtml(project)}</span></span>`;
  }
  return `<span class="aq-grp-item-sub is-no-project">${SVG_CHAT_BUBBLE}<span>无项目</span></span>`;
}

function syncConvProjectSubEl(mainEl, nextProj) {
  if (!mainEl) return;
  const existingSub = mainEl.querySelector(':scope > .aq-grp-item-sub');
  const wantEmpty = !nextProj;
  if (!existingSub) {
    mainEl.insertAdjacentHTML('beforeend', renderConvProjectSubHtml(nextProj));
    return;
  }
  const isCurrentlyEmpty = existingSub.classList.contains('is-no-project');
  if (wantEmpty !== isCurrentlyEmpty) {
    existingSub.outerHTML = renderConvProjectSubHtml(nextProj);
    return;
  }
  if (!wantEmpty) {
    const sp = existingSub.querySelector('span');
    if (sp && sp.textContent !== nextProj) sp.textContent = nextProj;
  }
}

function buildSmartSlotInnerHtml(it, activeCid) {
  const cid = String(it.cascadeId || '');
  const cidLower = cid.toLowerCase();
  if (isConvRenamingRow(cidLower, 'active')) {
    return `<div class="aq-smart-slot-inner">${renderConvRenameFormHtml(cid, it.title)}</div>`;
  }
  const isActive = Boolean(activeCid && cidLower === activeCid);
  const tipText = it.project ? `${it.title} · ${it.project}` : it.title;
  return `
    <div class="aq-smart-slot-inner">
      <div class="aq-grp-item ${isActive ? 'is-active' : ''}" data-aq-grp-open="${escapeHtml(cid)}" data-aq-smart-item="active" data-aq-status="${escapeHtml(it.status || '')}" data-aq-project="${escapeHtml(it.project || '')}" title="${escapeHtml(tipText)}">
        <div class="aq-grp-item-main">
          <span class="aq-grp-item-title">${escapeHtml(it.title)}</span>
          ${renderConvProjectSubHtml(it.project)}
        </div>
        ${renderConvStatusBadgeHtml(it.status)}
        <span class="aq-grp-item-actions">
          <button type="button" class="aq-grp-icon-btn" data-aq-grp-item-menu="${escapeHtml(cid)}" title="管理所属分组">${SVG_FOLDER_PLUS}</button>
        </span>
      </div>
    </div>
  `;
}

function createSmartSlotEl(it, activeCid, animateEnter) {
  const cid = String(it.cascadeId || '');
  const cidLower = cid.toLowerCase();
  const slot = document.createElement('div');
  slot.className = animateEnter ? 'aq-smart-slot is-entering' : 'aq-smart-slot';
  slot.setAttribute('data-aq-smart-cid', cidLower);
  slot.innerHTML = buildSmartSlotInnerHtml(it, activeCid);
  return slot;
}

function updateSmartSlotElInPlace(slot, it, activeCid) {
  if (slot._leaveTimer) {
    clearTimeout(slot._leaveTimer);
    slot._leaveTimer = null;
  }
  if (slot.classList.contains('is-leaving')) {
    slot.classList.remove('is-leaving');
  }
  const cidLower = String(it.cascadeId || '').toLowerCase();
  const wantRename = isConvRenamingRow(cidLower, 'active');
  const hasRenameForm = Boolean(slot.querySelector('[data-aq-conv-rename-form]'));
  if (wantRename) {
    if (!hasRenameForm) {
      slot.innerHTML = buildSmartSlotInnerHtml(it, activeCid);
    }
    return;
  }
  if (hasRenameForm) {
    slot.innerHTML = buildSmartSlotInnerHtml(it, activeCid);
    return;
  }
  const itemEl = slot.querySelector('.aq-grp-item');
  if (!itemEl) return;
  itemEl.classList.toggle('is-active', Boolean(activeCid && cidLower === activeCid));
  const tipText = it.project ? `${it.title} · ${it.project}` : it.title;
  if (itemEl.getAttribute('title') !== tipText) {
    itemEl.setAttribute('title', tipText);
  }
  const prevProj = itemEl.getAttribute('data-aq-project') || '';
  const nextProj = it.project || '';
  if (prevProj !== nextProj) {
    itemEl.setAttribute('data-aq-project', nextProj);
  }
  const mainEl = itemEl.querySelector('.aq-grp-item-main');
  const titleEl = mainEl?.querySelector('.aq-grp-item-title');
  if (titleEl && titleEl.textContent !== it.title) {
    titleEl.textContent = it.title;
  }
  syncConvProjectSubEl(mainEl, nextProj);
  patchItemStatusBadgeInPlace(itemEl, it.status);
}

function patchSidebarGroupsDynamicState(panel, activeCid, convStatuses, stableActiveItems, recentItems = []) {
  // Read layout measurement BEFORE mutating DOM to avoid forced synchronous reflow in step 3
  const bodyElForHeight =
    !state.groupResizeDrag && !state.groupResizeSnapTimer ? panel.querySelector('.aq-grp-body') : null;
  const expectedMaxH = bodyElForHeight
    ? state.groupsBodyHeight > 0
      ? `${clampGroupsBodyHeight(state.groupsBodyHeight, panel)}px`
      : ''
    : null;

  // 1. Update smart group header, collapse state, count, empty placeholder, and keyed list
  const activeBlockEl = panel.querySelector('[data-aq-smart-block="active"]');
  const smartFoldHintEl = panel.querySelector('[data-aq-smart-fold-hint]');
  const countEl = panel.querySelector('[data-aq-smart-count]');
  const childrenEl = panel.querySelector('[data-aq-smart-children]');
  const listEl = panel.querySelector('[data-aq-smart-list]');
  const emptyEl = panel.querySelector('[data-aq-smart-empty]');

  const smartExpanded = !state.smartActiveCollapsed;
  const count = stableActiveItems.length;
  if (activeBlockEl) activeBlockEl.classList.toggle('is-empty', count === 0);
  if (smartFoldHintEl) {
    const hintText = !smartExpanded ? '已收起' : '';
    if (smartFoldHintEl.textContent !== hintText) smartFoldHintEl.textContent = hintText;
    smartFoldHintEl.classList.toggle('is-highlight', !smartExpanded && count > 0);
  }
  if (countEl) {
    const countText = String(count);
    if (countEl.textContent !== countText) countEl.textContent = countText;
    countEl.classList.toggle('is-highlight', count > 0);
  }
  if (childrenEl) childrenEl.classList.toggle('is-collapsed', !smartExpanded || count === 0);
  if (emptyEl) emptyEl.classList.toggle('is-hidden', true);

  if (listEl) {
    const animateNew = listEl.dataset.aqHydrated === '1';
    const existingByCid = new Map();
    const currentSlots = [...listEl.querySelectorAll(':scope > .aq-smart-slot[data-aq-smart-cid]')];
    for (let i = 0; i < currentSlots.length; i++) {
      const s = currentSlots[i];
      const k = s.getAttribute('data-aq-smart-cid') || '';
      if (k) existingByCid.set(k, s);
    }

    const desiredKeys = new Set();
    const enteringSlots = [];
    let cursor = null;

    for (let i = 0; i < stableActiveItems.length; i++) {
      const it = stableActiveItems[i];
      const key = String(it.cascadeId || '').toLowerCase();
      if (!key) continue;
      desiredKeys.add(key);

      let slot = existingByCid.get(key);
      if (slot) {
        updateSmartSlotElInPlace(slot, it, activeCid);
      } else {
        slot = createSmartSlotEl(it, activeCid, animateNew);
        if (animateNew) enteringSlots.push(slot);
      }

      const expectedNext = cursor ? cursor.nextElementSibling : listEl.firstElementChild;
      if (slot !== expectedNext) {
        listEl.insertBefore(slot, expectedNext || null);
      }
      cursor = slot;
    }

    // Smoothly collapse and remove items no longer in active list
    for (const [key, slot] of existingByCid.entries()) {
      if (desiredKeys.has(key)) continue;
      if (!animateNew) {
        if (slot._leaveTimer) {
          clearTimeout(slot._leaveTimer);
          slot._leaveTimer = null;
        }
        slot.remove();
        continue;
      }
      if (!slot.classList.contains('is-leaving')) {
        slot.classList.remove('is-entering');
        slot.classList.add('is-leaving');
        slot._leaveTimer = setTimeout(() => {
          slot._leaveTimer = null;
          if (slot.isConnected && slot.classList.contains('is-leaving')) {
            slot.remove();
          }
        }, 230);
      }
    }

    if (enteringSlots.length > 0) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          for (let i = 0; i < enteringSlots.length; i++) {
            const s = enteringSlots[i];
            if (s.isConnected && !s.classList.contains('is-leaving')) {
              s.classList.remove('is-entering');
            }
          }
        });
      });
    }
    listEl.dataset.aqHydrated = '1';
  }

  // 2. Patch custom folder items' active state and status badges in-place (zero rebuild!)
  const customItems = panel.querySelectorAll('.aq-grp-item[data-aq-grp-gid]');
  for (let i = 0; i < customItems.length; i++) {
    const itemEl = customItems[i];
    const cidLower = String(itemEl.getAttribute('data-aq-grp-open') || '').toLowerCase();
    itemEl.classList.toggle('is-active', Boolean(activeCid && cidLower === activeCid));
    patchItemStatusBadgeInPlace(itemEl, convStatuses[cidLower] || '');
  }

  // 2b. Patch recent 10 conversations section at the bottom of Groups tab in-place
  const recentFoldHintEl = panel.querySelector('[data-aq-recent-fold-hint]');
  const recentChildrenEl = panel.querySelector('[data-aq-recent-children]');
  const recentListEl = panel.querySelector('[data-aq-recent-list]');
  const recentExpanded = !state.recentCollapsed;
  if (recentFoldHintEl) {
    const rHint = !recentExpanded ? '已收起' : '';
    if (recentFoldHintEl.textContent !== rHint) recentFoldHintEl.textContent = rHint;
  }
  if (recentChildrenEl) recentChildrenEl.classList.toggle('is-collapsed', !recentExpanded);
  if (recentListEl && Array.isArray(recentItems)) {
    const existingRecentByCid = new Map();
    const curRecentNodes = [...recentListEl.querySelectorAll(':scope > [data-aq-recent-cid]')];
    for (let i = 0; i < curRecentNodes.length; i++) {
      const el = curRecentNodes[i];
      const k = el.getAttribute('data-aq-recent-cid') || '';
      if (k) existingRecentByCid.set(k, el);
    }
    const desiredRecentKeys = new Set();
    let rCursor = null;
    for (let i = 0; i < recentItems.length; i++) {
      const it = recentItems[i];
      const cid = String(it.cascadeId || '');
      const key = cid.toLowerCase();
      if (state.hiddenKeepAliveCids.has(key)) continue;
      if (!key) continue;
      desiredRecentKeys.add(key);
      const isActive = Boolean(activeCid && key === activeCid);
      const tipText = it.project ? `${it.title} · ${it.project}` : it.title;
      const wantRename = isConvRenamingRow(key, 'recent');
      let itemEl = existingRecentByCid.get(key);
      const isRenameNode = Boolean(itemEl?.hasAttribute?.('data-aq-conv-rename-form'));
      if (wantRename) {
        if (!isRenameNode) {
          const wrap = document.createElement('div');
          wrap.innerHTML = renderConvRenameFormHtml(
            cid,
            it.title,
            `data-aq-recent-cid="${escapeHtml(key)}"`
          ).trim();
          const nextEl = wrap.firstElementChild;
          if (itemEl && nextEl) {
            recentListEl.replaceChild(nextEl, itemEl);
          }
          itemEl = nextEl;
        }
      } else if (itemEl && !isRenameNode) {
        itemEl.classList.toggle('is-active', isActive);
        if (itemEl.getAttribute('title') !== tipText) itemEl.setAttribute('title', tipText);
        const nextProj = it.project || '';
        if ((itemEl.getAttribute('data-aq-project') || '') !== nextProj) {
          itemEl.setAttribute('data-aq-project', nextProj);
        }
        const mainEl = itemEl.querySelector('.aq-grp-item-main');
        const titleEl = mainEl?.querySelector('.aq-grp-item-title');
        if (titleEl && titleEl.textContent !== it.title) titleEl.textContent = it.title;
        syncConvProjectSubEl(mainEl, nextProj);
        patchItemStatusBadgeInPlace(itemEl, it.status);
      } else {
        const prevNode = itemEl;
        itemEl = document.createElement('div');
        itemEl.className = `aq-grp-item ${isActive ? 'is-active' : ''}`;
        itemEl.setAttribute('data-aq-grp-open', cid);
        itemEl.setAttribute('data-aq-recent-cid', key);
        itemEl.setAttribute('data-aq-status', it.status || '');
        itemEl.setAttribute('data-aq-project', it.project || '');
        itemEl.setAttribute('title', tipText);
        itemEl.innerHTML = `
          <div class="aq-grp-item-main">
            <span class="aq-grp-item-title">${escapeHtml(it.title)}</span>
            ${renderConvProjectSubHtml(it.project)}
          </div>
          ${renderConvStatusBadgeHtml(it.status)}
          <span class="aq-grp-item-actions">
            <button type="button" class="aq-grp-icon-btn" data-aq-grp-item-menu="${escapeHtml(cid)}" title="管理所属分组">${SVG_FOLDER_PLUS}</button>
          </span>
        `;
        if (prevNode) {
          recentListEl.replaceChild(itemEl, prevNode);
        }
      }
      if (!itemEl) continue;
      const expectedNext = rCursor ? rCursor.nextElementSibling : recentListEl.firstElementChild;
      if (itemEl !== expectedNext) {
        recentListEl.insertBefore(itemEl, expectedNext || null);
      }
      rCursor = itemEl;
    }
    for (const [k, el] of existingRecentByCid.entries()) {
      if (!desiredRecentKeys.has(k)) el.remove();
    }
    let recentEmpty = recentListEl.querySelector(':scope > .aq-grp-item-empty[data-aq-recent-empty]');
    if (desiredRecentKeys.size === 0) {
      if (!recentEmpty) {
        recentEmpty = document.createElement('div');
        recentEmpty.className = 'aq-grp-item-empty';
        recentEmpty.setAttribute('data-aq-recent-empty', '1');
        recentEmpty.textContent = '暂无未归档会话';
        recentListEl.appendChild(recentEmpty);
      }
    } else if (recentEmpty) {
      recentEmpty.remove();
    }
  }

  // 3. Keep max-height ceiling synced without disturbing active drag or spring-back animation
  if (bodyElForHeight) {
    if (expectedMaxH !== null && bodyElForHeight.style.maxHeight !== expectedMaxH) {
      bodyElForHeight.style.maxHeight = expectedMaxH;
    }
    if (bodyElForHeight.style.height && bodyElForHeight.style.height !== 'auto') {
      bodyElForHeight.style.height = 'auto';
    }
  }
}

export function renderSidebarGroupsPanel(force = false) {
  if (!isInstanceAlive()) return;
  const panel = document.getElementById('aq-conv-groups');
  if (!panel || !panel.isConnected) return;
  if (panel.dataset.aqOwner && panel.dataset.aqOwner !== INSTANCE_TOKEN) return;

  const editingActive = Boolean(state.groupCreating || state.groupRenamingId || state.convRenaming);
  if (!force && editingActive && panel.querySelector('input.aq-grp-input')) {
    return;
  }

  const activeCid = extractCascadeId().toLowerCase();
  const { statusById: convStatuses, activeItems, recentItems } = collectAllConversationStates(activeCid);
  const stableActiveItems = stabilizeSmartActiveItems(activeItems, activeCid);

  // Only structural changes rebuild panel.innerHTML; status/active/smart-list updates patch in-place!
  const structureKey = JSON.stringify({
    g: state.groups,
    err: state.groupsError,
    cr: state.groupCreating,
    cp: state.groupCreateParentId,
    ci: Boolean(state.groupCreateInitialItem),
    rn: state.groupRenamingId,
    cn: state.convRenaming,
    dc: state.groupDeleteConfirmId,
    sc: state.showCollapsedGroupCount !== false,
  });

  const missingDomBlocks =
    state.groups.length > 0 && !panel.querySelector('[data-aq-grp-block]');
  const needRebuild =
    force ||
    structureKey !== state.groupRenderKey ||
    !panel.querySelector('.aq-grp-body') ||
    missingDomBlocks;
  if (!needRebuild) {
    patchSidebarGroupsDynamicState(panel, activeCid, convStatuses, stableActiveItems, recentItems);
    return;
  }

  const prevScrollEl = panel.querySelector('[data-aq-grp-scroll]');
  const prevPanelScrollTop = prevScrollEl?.scrollTop || panel.scrollTop || 0;
  const prevScrollTop = panel.querySelector('.aq-grp-body')?.scrollTop || 0;

  const smartExpanded = !state.smartActiveCollapsed;
  const smartGroupsHtml = `
    <div class="aq-grp-active-sec ${stableActiveItems.length === 0 ? 'is-empty' : ''}" data-aq-smart-block="active">
      <div class="aq-grp-hdr is-smart" data-aq-smart-hdr="active" title="进行中：正在运行、待确认或未读会话（点击可收起/展开）">
        <span class="aq-grp-active-dot" aria-hidden="true"></span>
        <span class="aq-grp-name">进行中</span>
        <span class="aq-grp-fold-hint" data-aq-smart-fold-hint="1"></span>
      </div>
      <div class="aq-smart-children ${smartExpanded && stableActiveItems.length > 0 ? '' : 'is-collapsed'}" data-aq-smart-children="1">
        <div class="aq-smart-children-inner">
          <div class="aq-grp-children">
            <div class="aq-smart-list" data-aq-smart-list="1"></div>
          </div>
        </div>
      </div>
    </div>
  `;

  const tree = buildGroupTreeIndex(state.groups);
  const totalGroups = state.groups.length;
  const creatingTop = Boolean(
    state.groupCreating && (!state.groupCreateParentId || !tree.byId.has(state.groupCreateParentId))
  );
  const buildCreateFormHtml = (placeholder) => `
    <div class="aq-grp-inline-form" data-aq-grp-create-form="1">
      <input type="text" class="aq-grp-input" data-aq-grp-create-input="1" maxlength="48" placeholder="${escapeHtml(placeholder)}" />
      <button type="button" class="aq-grp-mini-btn is-primary" data-aq-grp-create-ok="1">确定</button>
      <button type="button" class="aq-grp-mini-btn" data-aq-grp-create-cancel="1">取消</button>
    </div>
  `;
  const topCreateFormHtml = creatingTop
    ? buildCreateFormHtml(state.groupCreateInitialItem ? '输入新分组名并归入该对话' : '输入分组名称')
    : '';

  const renderGroupBlock = (g, depth) => {
    const items = Array.isArray(g.items) ? g.items : [];
    const childGroups = tree.childrenByParent.get(g.id) || [];
    const isRenaming = state.groupRenamingId === g.id;
    const isDeleteConfirm = state.groupDeleteConfirmId === g.id;
    const isCreatingChildHere = Boolean(state.groupCreating && state.groupCreateParentId === g.id);
    const canCreateChild = depth < MAX_GROUP_DEPTH - 1;
    const isExpanded = !g.collapsed || isCreatingChildHere;

    const newChildBtnHtml = canCreateChild
      ? `<button type="button" class="aq-grp-icon-btn" data-aq-grp-new-child="${escapeHtml(g.id)}" title="新建子分组">${SVG_FOLDER_PLUS}</button>`
      : '';
    const delTitle = isDeleteConfirm
      ? '再次点击确认删除分组'
      : childGroups.length
        ? '删除分组及全部子分组'
        : '删除分组';

    const totalCount = tree.totalCountById.get(g.id) ?? items.length;
    const collapsedCountHtml =
      !isExpanded && state.showCollapsedGroupCount !== false
        ? `<span class="aq-grp-count" data-aq-grp-count="${escapeHtml(g.id)}" title="共 ${totalCount} 个会话">${totalCount}</span>`
        : '';

    const hdrHtml = isRenaming
      ? `
        <div class="aq-grp-inline-form" data-aq-grp-rename-form="${escapeHtml(g.id)}">
          <input type="text" class="aq-grp-input" data-aq-grp-rename-input="${escapeHtml(g.id)}" maxlength="48" value="${escapeHtml(g.name)}" />
          <button type="button" class="aq-grp-mini-btn is-primary" data-aq-grp-rename-ok="${escapeHtml(g.id)}">保存</button>
          <button type="button" class="aq-grp-mini-btn" data-aq-grp-rename-cancel="1">取消</button>
        </div>
      `
      : `
        <div class="aq-grp-hdr ${isDeleteConfirm ? 'has-confirm' : ''}" data-aq-grp-hdr="${escapeHtml(g.id)}" title="${escapeHtml(g.name)}">
          <span class="aq-grp-folder-ico ${isExpanded ? 'is-open' : ''}">${isExpanded ? SVG_FOLDER_OPEN : SVG_FOLDER}</span>
          <span class="aq-grp-name">${escapeHtml(g.name)}</span>
          ${collapsedCountHtml}
          <span class="aq-grp-actions">
            ${newChildBtnHtml}
            <button type="button" class="aq-grp-icon-btn" data-aq-grp-rename="${escapeHtml(g.id)}" title="重命名分组">${SVG_EDIT}</button>
            <button type="button" class="aq-grp-icon-btn ${isDeleteConfirm ? 'aq-grp-danger-confirm' : ''}" data-aq-grp-del="${escapeHtml(g.id)}" title="${delTitle}">${isDeleteConfirm ? '删?' : SVG_CLOSE}</button>
          </span>
        </div>
      `;

    let childrenHtml = '';
    if (isExpanded) {
      const childCreateHtml = isCreatingChildHere ? buildCreateFormHtml('输入子分组名称') : '';
      const renderItemRow = (it) => {
        const cidLower = String(it.cascadeId || '').toLowerCase();
        const dispTitle = getOptimisticRenamedTitle(cidLower) || it.title;
        if (isConvRenamingRow(cidLower, `group:${g.id}`)) {
          return renderConvRenameFormHtml(it.cascadeId, dispTitle);
        }
        const isActive = activeCid && cidLower === activeCid;
        const status = convStatuses[cidLower] || '';
        const statusHtml = renderConvStatusBadgeHtml(status);
        const tipText = it.project ? `${dispTitle} · ${it.project}` : dispTitle;
        return `
          <div class="aq-grp-item ${isActive ? 'is-active' : ''}" data-aq-grp-open="${escapeHtml(it.cascadeId)}" data-aq-grp-gid="${escapeHtml(g.id)}" data-aq-status="${escapeHtml(status)}" data-aq-project="${escapeHtml(it.project || '')}" title="${escapeHtml(tipText)}">
            <div class="aq-grp-item-main">
              <span class="aq-grp-item-title">${escapeHtml(dispTitle)}</span>
              ${renderConvProjectSubHtml(it.project)}
            </div>
            ${statusHtml}
            <span class="aq-grp-item-actions">
              <button type="button" class="aq-grp-icon-btn" data-aq-grp-item-rm="${escapeHtml(it.cascadeId)}" data-aq-grp-gid="${escapeHtml(g.id)}" title="移出此分组">${SVG_CLOSE}</button>
            </span>
          </div>
        `;
      };
      const subById = new Map(childGroups.map((cg) => [cg.id, cg]));
      const itemByKey = new Map(
        items.map((it) => [String(it.cascadeId || '').toLowerCase(), it])
      );
      const childTokens = getNormalizedGroupChildTokens(g, childGroups);
      const mixedChildrenHtml = childTokens
        .map((tok) => {
          if (tok.startsWith('g:')) {
            const sg = subById.get(tok.slice(2));
            return sg ? renderGroupBlock(sg, depth + 1) : '';
          }
          if (tok.startsWith('c:')) {
            const it = itemByKey.get(tok.slice(2));
            return it ? renderItemRow(it) : '';
          }
          return '';
        })
        .join('');
      const emptyHtml =
        !isCreatingChildHere && childGroups.length === 0 && items.length === 0
          ? '<div class="aq-grp-item-empty">暂无对话</div>'
          : '';
      childrenHtml = `<div class="aq-grp-children">${childCreateHtml}${mixedChildrenHtml}${emptyHtml}</div>`;
    }

    return `<div class="aq-grp-block" data-aq-grp-block="${escapeHtml(g.id)}" data-aq-grp-depth="${depth}">${hdrHtml}${childrenHtml}</div>`;
  };

  const topGroups = tree.childrenByParent.get('') || [];
  const groupsHtml = topGroups.map((g) => renderGroupBlock(g, 0)).join('');

  const recentExpanded = !state.recentCollapsed;
  const errHtml = state.groupsError
    ? `<div class="aq-grp-error">${escapeHtml(state.groupsError)}</div>`
    : '';
  const bodyHeightStyle =
    state.groupsBodyHeight > 0
      ? ` style="max-height:${clampGroupsBodyHeight(state.groupsBodyHeight, panel)}px"`
      : '';
  const resizerHtml =
    '<div class="aq-grp-resizer" data-aq-grp-resizer="1" title="上下拖动设置分组最大高度，双击恢复默认"><span class="aq-grp-resizer-badge" data-aq-grp-resizer-badge="1"></span></div>';
  const recentSectionHtml = `
    <div class="aq-grp-recent-sec" data-aq-recent-sec="1">
      <div class="aq-grp-hdr is-smart" data-aq-recent-hdr="1" title="最近会话（按最后发消息时间排序，最多 20 条，点击可收起/展开）">
        <span class="aq-grp-name">最近会话</span>
        <span class="aq-grp-fold-hint" data-aq-recent-fold-hint="1"></span>
      </div>
      <div class="aq-smart-children ${recentExpanded ? '' : 'is-collapsed'}" data-aq-recent-children="1">
        <div class="aq-smart-children-inner">
          <div class="aq-grp-children" data-aq-recent-list="1"></div>
        </div>
      </div>
    </div>
  `;
  const rootAddRowHtml = creatingTop
    ? topCreateFormHtml
    : totalGroups === 0
      ? `<button type="button" class="aq-grp-empty-cta" data-aq-grp-new="1">${SVG_FOLDER_PLUS}<span>新建根文件夹，或拖入下方会话</span></button>`
      : '';
  const bodyHtml = `
    ${smartGroupsHtml}
    <div class="aq-grp-scroll" data-aq-grp-scroll="1">
      <div class="aq-grp-top-wrap">
        ${errHtml}
        <div class="aq-grp-body"${bodyHeightStyle}>
          ${groupsHtml}
          ${rootAddRowHtml}
        </div>
        ${resizerHtml}
      </div>
      ${recentSectionHtml}
    </div>
  `;

  panel.innerHTML = bodyHtml;
  state.groupRenderKey = structureKey;

  patchSidebarGroupsDynamicState(panel, activeCid, convStatuses, stableActiveItems, recentItems);

  if (prevScrollTop > 0 || prevPanelScrollTop > 0) {
    state.suppressSlimScrollUntil = performance.now() + 60;
    if (prevScrollTop > 0) {
      const nextBody = panel.querySelector('.aq-grp-body');
      if (nextBody) nextBody.scrollTop = prevScrollTop;
    }
    if (prevPanelScrollTop > 0) {
      const nextScrollEl = panel.querySelector('[data-aq-grp-scroll]');
      if (nextScrollEl) nextScrollEl.scrollTop = prevPanelScrollTop;
    }
  }

  if (state.convDrag?.started) {
    const d = state.convDrag;
    if (d.mode === 'group-folder' && d.sourceGroupId) {
      const allBlocks = panel.querySelectorAll('[data-aq-grp-block]');
      for (let i = 0; i < allBlocks.length; i++) {
        if (allBlocks[i].getAttribute('data-aq-grp-block') === d.sourceGroupId) {
          d.sourceEl = allBlocks[i];
          d.sourceEl.classList.add('is-dragging');
          break;
        }
      }
    } else if (d.mode === 'group-item' && d.sourceGroupId && d.item?.cascadeId) {
      const cidLower = String(d.item.cascadeId).toLowerCase();
      const allItems = panel.querySelectorAll('.aq-grp-item[data-aq-grp-gid]');
      for (let i = 0; i < allItems.length; i++) {
        if (
          allItems[i].getAttribute('data-aq-grp-gid') === d.sourceGroupId &&
          String(allItems[i].getAttribute('data-aq-grp-open') || '').toLowerCase() === cidLower
        ) {
          d.sourceEl = allItems[i];
          d.sourceEl.classList.add('is-dragging');
          break;
        }
      }
    } else if (d.mode === 'native-row' && !d.switchedFromProjects && d.item?.cascadeId) {
      const cidLower = String(d.item.cascadeId).toLowerCase();
      const smartAndRecent = panel.querySelectorAll('[data-aq-grp-open]:not([data-aq-grp-gid])');
      for (let i = 0; i < smartAndRecent.length; i++) {
        if (
          String(smartAndRecent[i].getAttribute('data-aq-grp-open') || '').toLowerCase() ===
          cidLower
        ) {
          d.sourceEl = smartAndRecent[i];
          d.sourceEl.classList.add('is-dragging');
          break;
        }
      }
    }
    updateConversationDragTarget(d.lastX, d.lastY);
  }

  if (state.groupCreating) {
    const inp = panel.querySelector('input[data-aq-grp-create-input]');
    if (inp) inp.focus();
  } else if (state.groupRenamingId) {
    const inp = panel.querySelector('input[data-aq-grp-rename-input]');
    if (inp) {
      inp.focus();
      inp.select();
    }
  } else if (state.convRenaming) {
    const inp = panel.querySelector('input[data-aq-conv-rename-input]');
    if (inp && document.activeElement !== inp) {
      inp.focus();
      inp.select?.();
    }
  }
}

function bindSidebarGroupsEvents(panel) {
  if (panel.dataset.aqBound === '1') return;
  panel.dataset.aqBound = '1';

  panel.addEventListener('dblclick', (ev) => {
    const resizer = ev.target?.closest?.('[data-aq-grp-resizer]');
    if (!resizer) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (state.groupResizeSnapTimer) {
      clearTimeout(state.groupResizeSnapTimer);
      state.groupResizeSnapTimer = null;
    }
    cleanupGroupResizeDrag();
    saveGroupsBodyHeight(0);
    renderSidebarGroupsPanel(false);
  });

  panel.addEventListener('click', (ev) => {
    if (Date.now() < state.suppressGroupClickUntil) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    const target = ev.target;
    const secToggle = target?.closest?.('[data-aq-grp-sec-toggle]');
    if (secToggle) {
      ev.preventDefault();
      ev.stopPropagation();
      state.groupsError = '';
      sendGroupAction({ type: 'toggle-collapse', section: true });
      return;
    }

    const newBtn = target?.closest?.('[data-aq-grp-new]');
    if (newBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      state.groupsError = '';
      state.groupRenamingId = '';
      clearGroupDeleteConfirm();
      state.groupCreateInitialItem = null;
      if (state.groupCreating && !state.groupCreateParentId) {
        state.groupCreating = false;
      } else {
        state.groupCreateParentId = '';
        state.groupCreating = true;
      }
      renderSidebarGroupsPanel(true);
      return;
    }

    const newChildBtn = target?.closest?.('[data-aq-grp-new-child]');
    if (newChildBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const parentId = newChildBtn.getAttribute('data-aq-grp-new-child') || '';
      state.groupsError = '';
      state.groupRenamingId = '';
      clearGroupDeleteConfirm();
      state.groupCreateInitialItem = null;
      if (state.groupCreating && state.groupCreateParentId === parentId) {
        state.groupCreating = false;
        state.groupCreateParentId = '';
      } else {
        state.groupCreateParentId = parentId;
        state.groupCreating = true;
      }
      renderSidebarGroupsPanel(true);
      return;
    }

    const createOk = target?.closest?.('[data-aq-grp-create-ok]');
    if (createOk) {
      ev.preventDefault();
      ev.stopPropagation();
      const inp = panel.querySelector('input[data-aq-grp-create-input]');
      const name = String(inp?.value || '').trim();
      if (!name) {
        state.groupsError = '请输入分组名称';
        renderSidebarGroupsPanel(true);
        return;
      }
      const pendingItem = state.groupCreateInitialItem;
      const parentId = state.groupCreateParentId || '';
      state.groupsError = '';
      state.groupCreating = false;
      state.groupCreateParentId = '';
      state.groupCreateInitialItem = null;
      sendGroupAction({
        type: 'create',
        name,
        ...(parentId ? { parentId } : {}),
        ...(pendingItem ? { item: pendingItem } : {}),
      });
      return;
    }

    const createCancel = target?.closest?.('[data-aq-grp-create-cancel]');
    if (createCancel) {
      ev.preventDefault();
      ev.stopPropagation();
      state.groupsError = '';
      state.groupCreating = false;
      state.groupCreateParentId = '';
      state.groupCreateInitialItem = null;
      renderSidebarGroupsPanel(true);
      return;
    }

    const renameOk = target?.closest?.('[data-aq-grp-rename-ok]');
    if (renameOk) {
      ev.preventDefault();
      ev.stopPropagation();
      const groupId = renameOk.getAttribute('data-aq-grp-rename-ok') || '';
      const inp = panel.querySelector(`input[data-aq-grp-rename-input="${groupId}"]`);
      const name = String(inp?.value || '').trim();
      if (!name) {
        state.groupsError = '请输入分组名称';
        renderSidebarGroupsPanel(true);
        return;
      }
      state.groupsError = '';
      state.groupRenamingId = '';
      sendGroupAction({ type: 'rename', groupId, name });
      return;
    }

    const renameCancel = target?.closest?.('[data-aq-grp-rename-cancel]');
    if (renameCancel) {
      ev.preventDefault();
      ev.stopPropagation();
      state.groupsError = '';
      state.groupRenamingId = '';
      renderSidebarGroupsPanel(true);
      return;
    }

    const convRenameOk = target?.closest?.('[data-aq-conv-rename-ok]');
    if (convRenameOk) {
      ev.preventDefault();
      ev.stopPropagation();
      const cid = convRenameOk.getAttribute('data-aq-conv-rename-ok') || '';
      const inp = panel.querySelector('input[data-aq-conv-rename-input]');
      void submitGroupConversationRename(cid, inp?.value || '');
      return;
    }

    const convRenameCancel = target?.closest?.('[data-aq-conv-rename-cancel]');
    if (convRenameCancel) {
      ev.preventDefault();
      ev.stopPropagation();
      cancelGroupConversationRename();
      return;
    }

    if (target?.closest?.('[data-aq-conv-rename-form]')) {
      ev.stopPropagation();
      return;
    }

    const renameBtn = target?.closest?.('[data-aq-grp-rename]');
    if (renameBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      state.groupsError = '';
      state.groupCreating = false;
      state.groupCreateParentId = '';
      state.groupCreateInitialItem = null;
      state.convRenaming = null;
      clearGroupDeleteConfirm();
      state.groupRenamingId = renameBtn.getAttribute('data-aq-grp-rename') || '';
      renderSidebarGroupsPanel(true);
      return;
    }

    const delBtn = target?.closest?.('[data-aq-grp-del]');
    if (delBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const groupId = delBtn.getAttribute('data-aq-grp-del') || '';
      if (!groupId) return;
      if (state.groupDeleteConfirmId !== groupId) {
        clearGroupDeleteConfirm();
        state.groupDeleteConfirmId = groupId;
        state.groupDeleteConfirmTimer = setTimeout(() => {
          clearGroupDeleteConfirm();
          renderSidebarGroupsPanel(true);
        }, 3000);
        renderSidebarGroupsPanel(true);
        return;
      }
      clearGroupDeleteConfirm();
      state.groupsError = '';
      sendGroupAction({ type: 'delete', groupId });
      return;
    }

    const smartHdr = target?.closest?.('[data-aq-smart-hdr]');
    if (smartHdr) {
      ev.preventDefault();
      ev.stopPropagation();
      state.smartActiveCollapsed = !state.smartActiveCollapsed;
      saveSmartGroupCollapsed();
      renderSidebarGroupsPanel(false);
      return;
    }

    const foldersHdr = target?.closest?.('[data-aq-folders-hdr]');
    if (foldersHdr) {
      ev.preventDefault();
      ev.stopPropagation();
      state.foldersCollapsed = !state.foldersCollapsed;
      saveSmartGroupCollapsed();
      renderSidebarGroupsPanel(false);
      return;
    }

    const recentHdr = target?.closest?.('[data-aq-recent-hdr]');
    if (recentHdr) {
      ev.preventDefault();
      ev.stopPropagation();
      state.recentCollapsed = !state.recentCollapsed;
      saveSmartGroupCollapsed();
      renderSidebarGroupsPanel(false);
      return;
    }

    const hdr = target?.closest?.('[data-aq-grp-hdr]');
    if (hdr) {
      ev.preventDefault();
      ev.stopPropagation();
      const groupId = hdr.getAttribute('data-aq-grp-hdr') || '';
      if (groupId) {
        state.groupsError = '';
        sendGroupAction({ type: 'toggle-collapse', groupId });
      }
      return;
    }

    const itemMenuBtn = target?.closest?.('[data-aq-grp-item-menu]');
    if (itemMenuBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const cid = itemMenuBtn.getAttribute('data-aq-grp-item-menu') || '';
      const gid = itemMenuBtn.getAttribute('data-aq-grp-gid') || '';
      let item = null;
      if (gid) {
        const grp = state.groups.find((g) => g.id === gid);
        item = grp?.items?.find((it) => String(it.cascadeId || '') === cid) || null;
      }
      if (!item && cid) {
        const meta = state.trajMetaById[cid.toLowerCase()];
        const rowEl = itemMenuBtn.closest('.aq-grp-item');
        const title =
          meta?.title ||
          rowEl?.querySelector('.aq-grp-item-title')?.textContent?.trim() ||
          '未命名对话';
        const project =
          meta?.project ||
          rowEl?.getAttribute('data-aq-project') ||
          rowEl?.querySelector('.aq-grp-item-sub > span')?.textContent?.trim() ||
          '';
        item = { cascadeId: cid, title, project };
      }
      if (item) {
        openGroupMenu(itemMenuBtn, item);
      }
      return;
    }

    const itemRmBtn = target?.closest?.('[data-aq-grp-item-rm]');
    if (itemRmBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const cid = itemRmBtn.getAttribute('data-aq-grp-item-rm') || '';
      const gid = itemRmBtn.getAttribute('data-aq-grp-gid') || '';
      if (cid && gid) {
        sendGroupAction({ type: 'remove-item', groupId: gid, cascadeId: cid });
      }
      return;
    }

    const openRow = target?.closest?.('[data-aq-grp-open]');
    if (openRow) {
      ev.preventDefault();
      ev.stopPropagation();
      const cid = openRow.getAttribute('data-aq-grp-open') || '';
      navigateToConversation(cid);
    }
  });

  panel.addEventListener('keydown', (ev) => {
    const createInp = ev.target?.closest?.('input[data-aq-grp-create-input]');
    if (createInp) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        const name = String(createInp.value || '').trim();
        if (!name) {
          state.groupsError = '请输入分组名称';
          renderSidebarGroupsPanel(true);
          return;
        }
        const pendingItem = state.groupCreateInitialItem;
        const parentId = state.groupCreateParentId || '';
        state.groupsError = '';
        state.groupCreating = false;
        state.groupCreateParentId = '';
        state.groupCreateInitialItem = null;
        sendGroupAction({
          type: 'create',
          name,
          ...(parentId ? { parentId } : {}),
          ...(pendingItem ? { item: pendingItem } : {}),
        });
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        state.groupsError = '';
        state.groupCreating = false;
        state.groupCreateParentId = '';
        state.groupCreateInitialItem = null;
        renderSidebarGroupsPanel(true);
      }
      return;
    }

    const renameInp = ev.target?.closest?.('input[data-aq-grp-rename-input]');
    if (renameInp) {
      const groupId = renameInp.getAttribute('data-aq-grp-rename-input') || '';
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        const name = String(renameInp.value || '').trim();
        if (!name) {
          state.groupsError = '请输入分组名称';
          renderSidebarGroupsPanel(true);
          return;
        }
        state.groupsError = '';
        state.groupRenamingId = '';
        sendGroupAction({ type: 'rename', groupId, name });
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        state.groupsError = '';
        state.groupRenamingId = '';
        renderSidebarGroupsPanel(true);
      }
      return;
    }

    const convRenameInp = ev.target?.closest?.('input[data-aq-conv-rename-input]');
    if (convRenameInp) {
      const cid = convRenameInp.getAttribute('data-aq-conv-rename-input') || '';
      if (ev.key === 'Enter' && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        ev.stopPropagation();
        void submitGroupConversationRename(cid, convRenameInp.value || '');
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        cancelGroupConversationRename();
      }
    }
  });

  panel.addEventListener('contextmenu', (ev) => {
    if (ev.target?.closest?.('input, textarea')) return;
    ev.preventDefault();
    ev.stopPropagation();
    const hdr = ev.target?.closest?.('[data-aq-grp-hdr]');
    if (hdr) {
      const gid = hdr.getAttribute('data-aq-grp-hdr') || '';
      const block = hdr.closest('[data-aq-grp-block]');
      const depth = Number.parseInt(block?.getAttribute('data-aq-grp-depth') || '0', 10) || 0;
      openGroupCtxMenu(ev.clientX, ev.clientY, { groupId: gid, depth });
      return;
    }
    const convRowEl = ev.target?.closest?.('[data-aq-grp-open], [data-aq-recent-cid]');
    if (convRowEl) {
      const cid =
        convRowEl.getAttribute('data-aq-grp-open') ||
        convRowEl.getAttribute('data-aq-recent-cid') ||
        '';
      const itemGroupId = convRowEl.getAttribute('data-aq-grp-gid') || '';
      const scope = getGroupConvRowScope(convRowEl);
      closeGroupCtxMenu();
      if (
        openNativeConversationContextMenu(cid, ev.clientX, ev.clientY, {
          anchorEl: convRowEl,
          scope,
          itemGroupId,
        })
      ) {
        return;
      }
      openGroupCtxMenu(ev.clientX, ev.clientY, {
        item: cid ? { cascadeId: cid, scope } : null,
        itemGroupId,
      });
      return;
    }
    openGroupCtxMenu(ev.clientX, ev.clientY);
  });
}

export function saveSidebarTab(tab) {
  try {
    localStorage.setItem('aq_sidebar_tab_v1', tab === 'projects' ? 'projects' : 'groups');
  } catch {}
}

function parseTranslateYPx(el) {
  if (!el) return null;
  const tf = el.style?.transform || '';
  const m = tf.match(/translateY\(([-\d.]+)px\)/i);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

export function triggerNewTopFolder() {
  state.sidebarTab = 'groups';
  saveSidebarTab('groups');
  state.groupsError = '';
  state.groupRenamingId = '';
  clearGroupDeleteConfirm();
  state.groupCreateParentId = '';
  state.groupCreateInitialItem = null;
  state.groupCreating = true;
  state.groupsCollapsedSection = false;
  const sb = findSidebarRoot();
  if (sb) syncSidebarTabState(sb);
  renderSidebarGroupsPanel(true);
}

function syncPinnedNewFolderButton(sidebar) {
  const pinnedHdr = sidebar?.querySelector?.('[data-testid="pinned-section-header"]');
  if (!pinnedHdr) return;
  let btn = pinnedHdr.querySelector('[data-aq-pinned-new-grp="1"]');
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'aq-grp-icon-btn aq-pinned-add-folder-btn';
    btn.setAttribute('data-aq-pinned-new-grp', '1');
    btn.setAttribute('title', '新建文件夹');
    btn.setAttribute('aria-label', '新建文件夹');
    btn.innerHTML = SVG_PLUS;
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      triggerNewTopFolder();
    });
    const anchor = pinnedHdr.querySelector('h2') || pinnedHdr.firstElementChild;
    if (anchor) {
      anchor.insertAdjacentElement('afterend', btn);
    } else {
      pinnedHdr.appendChild(btn);
    }
  }
}

function syncProjectRowGroupButtons(sidebar) {
  if (!sidebar) return;
  const nativeProjIdx = readNativeSidebarProjectIndex(sidebar);
  const rows = sidebar.querySelectorAll('[data-testid="conversation-row-sidebar"][data-cascade-id]');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.closest('[aria-hidden="true"]')) continue;
    const cid = String(row.getAttribute('data-cascade-id') || '').trim();
    if (!cid) continue;
    const cidLower = cid.toLowerCase();
    const secId = row.closest('[data-sidebar-section-id]')?.getAttribute('data-sidebar-section-id') || '';
    const hasProject = nativeProjIdx.standaloneCids.has(cidLower)
      ? false
      : Boolean(
          row.getAttribute('data-subtext') ||
            nativeProjIdx.projectByCid.get(cidLower) ||
            state.trajMetaById[cidLower]?.project ||
            (secId && !isNonProjectSectionId(secId))
        );
    const wantNoProj = !hasProject;
    if (row.hasAttribute('data-aq-no-project') !== wantNoProj) {
      row.toggleAttribute('data-aq-no-project', wantNoProj);
    }
    const actionsEl = row.querySelector('.agy-row-actions');
    if (!actionsEl) continue;

    let btn = actionsEl.querySelector('[data-aq-row-grp-btn]');
    if (!btn || btn.dataset.aqOwner !== INSTANCE_TOKEN) {
      if (btn) btn.remove();
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'aq-row-grp-btn';
      btn.dataset.aqOwner = INSTANCE_TOKEN;
      btn.setAttribute('data-aq-row-grp-btn', cid);
      btn.innerHTML = SVG_FOLDER_PLUS;
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const curRow = btn.closest('[data-testid="conversation-row-sidebar"][data-cascade-id]');
        const curCid = String(btn.getAttribute('data-aq-row-grp-btn') || '').trim();
        const info = (curRow && extractRowConversationInfo(curRow)) || {
          cascadeId: curCid,
          title: state.trajMetaById[curCid.toLowerCase()]?.title || '未命名对话',
          project: state.trajMetaById[curCid.toLowerCase()]?.project || '',
        };
        if (info?.cascadeId) {
          openGroupMenu(btn, info);
        }
      });
      actionsEl.insertBefore(btn, actionsEl.firstElementChild);
    } else if (btn.getAttribute('data-aq-row-grp-btn') !== cid) {
      btn.setAttribute('data-aq-row-grp-btn', cid);
    }

    const grouped = isConversationGrouped(cid);
    btn.classList.toggle('is-grouped', grouped);
    const label = grouped ? '管理所属分组' : '加入文件夹';
    if (btn.getAttribute('title') !== label) {
      btn.setAttribute('title', label);
      btn.setAttribute('aria-label', label);
    }
  }
}

function syncProjectSplitCards(sidebar) {
  const convList = sidebar?.querySelector?.('[data-testid="conversation-list-sidebar"]');
  const inner = convList?.firstElementChild;
  if (!convList || !inner) return;

  if (state.projScrollEl !== convList) {
    if (state.projScrollEl) {
      state.projScrollEl.classList.remove('aq-proj-scrolled');
      if (state.onProjScroll) {
        state.projScrollEl.removeEventListener('scroll', state.onProjScroll);
      }
    }
    state.onProjScroll = () => {
      if (state.projScrollRaf || state.disposed) return;
      state.projScrollRaf = requestAnimationFrame(() => {
        state.projScrollRaf = 0;
        if (!state.disposed) syncProjectSplitCards(findSidebarRoot());
      });
    };
    convList.addEventListener('scroll', state.onProjScroll, { passive: true });
    state.projScrollEl = convList;
  }
  convList.classList.toggle('aq-proj-scrolled', convList.scrollTop > 1);

  let pinnedCard = inner.querySelector('[data-aq-proj-card="pinned"]');
  if (pinnedCard && pinnedCard.dataset.aqOwner !== INSTANCE_TOKEN) {
    pinnedCard.remove();
    pinnedCard = null;
  }
  if (!pinnedCard) {
    pinnedCard = document.createElement('div');
    pinnedCard.className = 'aq-proj-card';
    pinnedCard.dataset.aqOwner = INSTANCE_TOKEN;
    pinnedCard.setAttribute('data-aq-proj-card', 'pinned');
    pinnedCard.setAttribute('aria-hidden', 'true');
    inner.insertBefore(pinnedCard, inner.firstElementChild);
  }

  let projectsCard = inner.querySelector('[data-aq-proj-card="projects"]');
  if (projectsCard && projectsCard.dataset.aqOwner !== INSTANCE_TOKEN) {
    projectsCard.remove();
    projectsCard = null;
  }
  if (!projectsCard) {
    projectsCard = document.createElement('div');
    projectsCard.className = 'aq-proj-card';
    projectsCard.dataset.aqOwner = INSTANCE_TOKEN;
    projectsCard.setAttribute('data-aq-proj-card', 'projects');
    projectsCard.setAttribute('aria-hidden', 'true');
    inner.insertBefore(projectsCard, pinnedCard.nextSibling || inner.firstElementChild);
  }

  let pinnedLastBottom = 0;
  let mainHdrTop = null;
  const children = inner.children;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (!c.hasAttribute('data-index')) continue;
    const dropId = c.getAttribute('data-sidebar-section-drop-id');
    const secId = c.getAttribute('data-sidebar-section-id');
    if (dropId === 'pinned') {
      const y = parseTranslateYPx(c);
      if (y !== null) {
        pinnedLastBottom = Math.max(pinnedLastBottom, y + (c.offsetHeight || 28));
      } else if (c.style.position === 'sticky' && convList.scrollTop < 4) {
        pinnedLastBottom = Math.max(pinnedLastBottom, c.offsetHeight || 28);
      }
    } else if (secId === 'pinned') {
      const y = parseTranslateYPx(c);
      if (y !== null) {
        pinnedLastBottom = Math.max(pinnedLastBottom, y + (c.offsetHeight || 43));
      }
    } else if (dropId === 'main-section-header') {
      const y = parseTranslateYPx(c);
      if (y !== null) {
        mainHdrTop = y;
      }
    }
  }

  let split = state.cachedProjSplit;
  if (mainHdrTop !== null) {
    split =
      mainHdrTop >= 16
        ? { pinnedCardH: Math.max(28, mainHdrTop - 12), projectsTop: mainHdrTop - 4 }
        : { pinnedCardH: 0, projectsTop: 0 };
    state.cachedProjSplit = split;
  } else if (pinnedLastBottom > 0) {
    split = { pinnedCardH: pinnedLastBottom + 4, projectsTop: pinnedLastBottom + 12 };
    state.cachedProjSplit = split;
  } else if (!split) {
    split = { pinnedCardH: 0, projectsTop: 0 };
  }

  if (split.pinnedCardH > 0) {
    pinnedCard.style.display = 'block';
    pinnedCard.style.top = '0px';
    pinnedCard.style.height = `${Math.round(split.pinnedCardH)}px`;
  } else {
    pinnedCard.style.display = 'none';
  }
  projectsCard.style.display = 'block';
  projectsCard.style.top = `${Math.round(split.projectsTop)}px`;
  projectsCard.style.bottom = '0px';
}

function syncSidebarTabState(sidebar) {
  if (!sidebar) return;
  const activeTab = state.sidebarTab === 'projects' ? 'projects' : 'groups';
  const prevTab = sidebar.getAttribute('data-aq-tab');
  if (prevTab !== activeTab) {
    sidebar.setAttribute('data-aq-tab', activeTab);
    if (activeTab === 'projects') {
      requestAnimationFrame(() => {
        if (state.disposed) return;
        try {
          window.dispatchEvent(new Event('resize'));
        } catch {}
        syncProjectSplitCards(findSidebarRoot());
      });
    }
  }
  const tabBar = document.getElementById('aq-sidebar-tabs');
  if (tabBar) {
    tabBar.querySelectorAll('[data-aq-sidebar-tab]').forEach((btn) => {
      const isOn = btn.getAttribute('data-aq-sidebar-tab') === activeTab;
      btn.classList.toggle('is-active', isOn);
      btn.setAttribute('aria-selected', isOn ? 'true' : 'false');
    });
  }
  syncPinnedNewFolderButton(sidebar);
  syncProjectRowGroupButtons(sidebar);
  syncProjectSplitCards(sidebar);
}

function getSidebarNavElements(sidebar) {
  if (!sidebar) return { nav: null, primary: null, primarySlot: null, secondary: [] };
  const nav = sidebar.querySelector('[data-testid="sidebar-navigation-items"]');
  if (!nav) return { nav: null, primary: null, primarySlot: null, secondary: [] };
  let primary = null;
  let primarySlot = null;
  const secondary = [];
  const kids = nav.children;
  for (let i = 0; i < kids.length; i++) {
    const slot = kids[i];
    if (!slot) continue;
    const primaryHit =
      slot.getAttribute('data-testid') === 'new-conversation-button'
        ? slot
        : slot.querySelector?.('[data-testid="new-conversation-button"]') || null;
    if (primaryHit && !primary) {
      primary = primaryHit;
      primarySlot = slot;
      continue;
    }
    const control =
      slot.tagName === 'A' || slot.tagName === 'BUTTON'
        ? slot
        : slot.querySelector?.('a, button') || null;
    if (control) {
      secondary.push({ slot, control });
    }
  }
  return { nav, primary, primarySlot, secondary };
}

function resolveNativeNavItemLabel(el) {
  if (!el) return '';
  return String(el.textContent || el.getAttribute('aria-label') || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNativeSidebarNavItemActive(el) {
  if (!el) return false;
  if (
    el.getAttribute('aria-current') === 'page' ||
    el.getAttribute('data-active') === 'true' ||
    el.getAttribute('data-selected') === 'true'
  ) {
    return true;
  }
  const href = String(el.getAttribute('href') || '').trim();
  const pathname = String(window.location?.pathname || '').trim();
  if (href && href !== '/' && (pathname === href || pathname.startsWith(`${href}/`))) {
    return true;
  }
  const testid = String(el.getAttribute('data-testid') || '').trim();
  if (testid === 'automations-button' && /^\/(automations|scheduled)(\/|$)/i.test(pathname)) {
    return true;
  }
  const cls = typeof el.className === 'string' ? el.className : '';
  if (
    cls &&
    !/\bbg-transparent\b/.test(cls) &&
    /\b(bg-sidebar-secondary|bg-accent|bg-secondary|bg-card|bg-muted)\b/.test(cls)
  ) {
    return true;
  }
  return false;
}

function ensureSidebarInlineNav(sidebar) {
  if (!isInstanceAlive() || !sidebar) return;
  const { nav, primary, primarySlot, secondary } = getSidebarNavElements(sidebar);
  if (!nav) return;
  if (!primary || !primarySlot || secondary.length === 0) {
    if (nav.hasAttribute('data-aq-nav-inline')) nav.removeAttribute('data-aq-nav-inline');
    nav.querySelectorAll('[data-aq-nav-slot]').forEach((el) => el.removeAttribute('data-aq-nav-slot'));
    nav.querySelectorAll('[data-aq-nav-wrap]').forEach((el) => el.removeAttribute('data-aq-nav-wrap'));
    nav.querySelectorAll('[data-aq-nav-control]').forEach((el) => el.removeAttribute('data-aq-nav-control'));
    nav.querySelectorAll('[data-aq-nav-active]').forEach((el) => el.removeAttribute('data-aq-nav-active'));
    return;
  }

  if (nav.getAttribute('data-aq-nav-inline') !== '1') {
    nav.setAttribute('data-aq-nav-inline', '1');
  }
  if (primarySlot.getAttribute('data-aq-nav-slot') !== 'primary') {
    primarySlot.setAttribute('data-aq-nav-slot', 'primary');
  }
  if (primarySlot.hasAttribute('data-aq-nav-wrap')) primarySlot.removeAttribute('data-aq-nav-wrap');
  if (primarySlot.hasAttribute('data-aq-nav-control')) primarySlot.removeAttribute('data-aq-nav-control');

  for (let i = 0; i < secondary.length; i++) {
    const { slot, control } = secondary[i];
    if (slot.getAttribute('data-aq-nav-slot') !== 'secondary') {
      slot.setAttribute('data-aq-nav-slot', 'secondary');
    }
    if (slot !== control) {
      if (slot.getAttribute('data-aq-nav-wrap') !== '1') {
        slot.setAttribute('data-aq-nav-wrap', '1');
      }
      if (slot.hasAttribute('data-aq-nav-control')) {
        slot.removeAttribute('data-aq-nav-control');
      }
    } else if (slot.hasAttribute('data-aq-nav-wrap')) {
      slot.removeAttribute('data-aq-nav-wrap');
    }
    if (control.getAttribute('data-aq-nav-control') !== '1') {
      control.setAttribute('data-aq-nav-control', '1');
    }
    const label = resolveNativeNavItemLabel(control);
    if (label) {
      if (control.getAttribute('title') !== label) {
        control.setAttribute('title', label);
        control.setAttribute('data-aq-nav-title', '1');
      }
      if (control.getAttribute('aria-label') !== label) {
        control.setAttribute('aria-label', label);
      }
    }
    const active = isNativeSidebarNavItemActive(control);
    if (active) {
      if (control.getAttribute('data-aq-nav-active') !== '1') {
        control.setAttribute('data-aq-nav-active', '1');
      }
    } else if (control.hasAttribute('data-aq-nav-active')) {
      control.removeAttribute('data-aq-nav-active');
    }
  }
}

export function ensureSidebarGroupsPanel() {
  if (!isInstanceAlive()) return;
  const sidebar = findSidebarRoot();
  if (!sidebar) return;
  ensureSidebarInlineNav(sidebar);
  const convList = sidebar.querySelector('[data-testid="conversation-list-sidebar"]');
  if (!convList) return;

  let scrollWrap = convList;
  while (scrollWrap && scrollWrap.parentElement && scrollWrap.parentElement !== sidebar) {
    scrollWrap = scrollWrap.parentElement;
  }
  if (!scrollWrap || scrollWrap.parentElement !== sidebar) return;

  document.getElementById('aq-sidebar-tabs-row')?.remove();
  let tabBar = document.getElementById('aq-sidebar-tabs');
  if (tabBar && tabBar.dataset.aqOwner !== INSTANCE_TOKEN) {
    tabBar.remove();
    tabBar = null;
  }
  if (!tabBar) {
    tabBar = document.createElement('div');
    tabBar.id = 'aq-sidebar-tabs';
    tabBar.dataset.aqOwner = INSTANCE_TOKEN;
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-label', '侧栏视图切换');
    tabBar.innerHTML =
      '<button type="button" class="aq-st-tab" role="tab" data-aq-sidebar-tab="groups" aria-selected="true">分组</button>' +
      '<button type="button" class="aq-st-tab" role="tab" data-aq-sidebar-tab="projects" aria-selected="false">项目</button>';
    tabBar.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('[data-aq-sidebar-tab]');
      if (!btn) return;
      const nextTab = btn.getAttribute('data-aq-sidebar-tab') === 'projects' ? 'projects' : 'groups';
      if (nextTab === state.sidebarTab) return;
      state.sidebarTab = nextTab;
      saveSidebarTab(nextTab);
      const sb = findSidebarRoot();
      if (sb) syncSidebarTabState(sb);
      if (nextTab === 'groups') {
        renderSidebarGroupsPanel(false);
      } else {
        requestAnimationFrame(() => syncProjectSplitCards(findSidebarRoot()));
      }
    });
  }

  let panel = document.getElementById('aq-conv-groups');
  if (panel && panel.dataset.aqOwner !== INSTANCE_TOKEN) {
    panel.remove();
    panel = null;
  }
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'aq-conv-groups';
    panel.dataset.aqOwner = INSTANCE_TOKEN;
    bindSidebarGroupsEvents(panel);
  }
  if (tabBar.parentElement !== sidebar || tabBar.nextElementSibling !== panel) {
    sidebar.insertBefore(tabBar, panel.parentElement === sidebar ? panel : scrollWrap);
  }
  if (panel.parentElement !== sidebar || panel.nextElementSibling !== scrollWrap) {
    sidebar.insertBefore(panel, scrollWrap);
    state.groupRenderKey = '';
  }
  syncSidebarTabState(sidebar);
  mountSlimScroll('slimScrollState', sidebar, {
    getThumbHost: () => sidebar,
    ignoreSelector: 'textarea, input, [data-aq-scroll-native], #aq-group-menu, #aq-grp-ctx-menu, #aq-file-ctx-menu',
    resolveMeta: (el) => {
      if (!el) return null;
      if (el.classList?.contains('aq-grp-scroll')) {
        return { key: 'panel', allowY: true, clipSelector: '#aq-conv-groups', insetRight: 4 };
      }
      if (el.getAttribute?.('data-testid') === 'conversation-list-sidebar') {
        return { key: 'projects', allowY: true, insetRight: 4 };
      }
      if (el.classList?.contains('aq-grp-body')) {
        return { key: 'body', allowY: true, contain: true, clipSelector: '#aq-conv-groups', insetRight: 0 };
      }
      if (el.classList?.contains('aq-grp-top-wrap')) {
        const bodyEl = el.querySelector('.aq-grp-body');
        if (bodyEl && bodyEl.scrollHeight > bodyEl.clientHeight + 1) {
          return {
            key: 'body',
            targetEl: bodyEl,
            allowY: true,
            contain: true,
            clipSelector: '#aq-conv-groups',
            insetRight: 0,
          };
        }
      }
      if (el.classList?.contains('aq-smart-list') && el.closest?.('#aq-conv-groups')) {
        return { key: 'smart', allowY: true, clipSelector: '#aq-conv-groups', insetRight: 0 };
      }
      return null;
    },
  });
  state.latestSidebarDomInfo = null;
  renderSidebarGroupsPanel(false);
  syncGroupedConversationMetadata(state.latestSidebarDomInfo);
  state.latestSidebarDomInfo = null;
}
