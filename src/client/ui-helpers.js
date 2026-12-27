import {
  INSTANCE_TOKEN,
  callDaemon,
  isInstanceAlive,
  state,
} from './runtime.js';

export function extractCascadeId() {
  try {
    const view = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
    const viewCid = view?.getAttribute('data-cascade-id')?.trim() || '';
    if (viewCid && /^[0-9a-f-]{36}$/i.test(viewCid)) return viewCid;

    const selected = document.querySelector(
      '.bg-sidebar [data-testid="conversation-row-sidebar"][data-selected="true"][data-cascade-id]'
    );
    const selCid = selected?.getAttribute('data-cascade-id')?.trim() || '';
    if (selCid && /^[0-9a-f-]{36}$/i.test(selCid)) return selCid;

    const hasSidebarRows = Boolean(
      document.querySelector('.bg-sidebar [data-testid="conversation-row-sidebar"]')
    );
    if (hasSidebarRows) return '';

    const m = window.location.pathname.match(/\/c\/([0-9a-f-]{36})/i);
    if (m) return m[1];
    const q = new URLSearchParams(window.location.search).get('cascadeId');
    if (q && /^[0-9a-f-]{36}$/i.test(q)) return q;
  } catch {}
  return '';
}

export function positionTooltipAbove(tt, anchorRect) {
  const ttW = tt.offsetWidth || 320;
  const ttH = tt.offsetHeight || 180;
  const left = Math.max(10, Math.min(anchorRect.left, window.innerWidth - ttW - 12));
  const preferTop = anchorRect.top - ttH - 8;
  const top = preferTop >= 10 ? preferTop : Math.min(window.innerHeight - ttH - 10, anchorRect.bottom + 8);
  tt.style.left = `${Math.round(left)}px`;
  tt.style.top = `${Math.round(Math.max(8, top))}px`;
}

export function getReactFiberFromElement(el) {
  if (!el || typeof el !== 'object') return null;
  const keys = Object.keys(el);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$')) {
      return el[k];
    }
  }
  return null;
}

export function findSidebarRoot() {
  const convList = document.querySelector('[data-testid="conversation-list-sidebar"]');
  if (convList) {
    const sb = convList.closest('.bg-sidebar');
    if (sb) return sb;
  }
  const navItems = document.querySelector('[data-testid="sidebar-navigation-items"]');
  if (navItems) {
    const sb = navItems.closest('.bg-sidebar');
    if (sb) return sb;
  }
  return document.querySelector('.bg-sidebar:not([data-testid="title-menu-bar"])');
}

export function isClaudeQuotaVisible() {
  return state.showClaudeQuota === true;
}

export function isWorkbenchUiReady() {
  try {
    if (typeof document === 'undefined' || typeof location === 'undefined') return false;
    const pathname = String(location.pathname || '');
    if (pathname === '/onboarding' || pathname.startsWith('/onboarding/')) return false;
    if (document.querySelector('[data-testid="unauthenticated-standalone-overlay"]')) return false;
    return Boolean(
      document.querySelector('[data-testid="sidebar-split"], .bg-sidebar, [data-testid="conversation-view"]')
    );
  } catch {
    return false;
  }
}

export function sendUpdateAction(payload) {
  callDaemon('update', payload || {});
}

export function sendUiPrefsAction(payload) {
  return callDaemon('uiPrefs', payload || {});
}

export function sendBatchKeepAliveAction(payload) {
  return callDaemon('batchKeepAlive', payload || {});
}

export function sendFileAction(payload) {
  return callDaemon('file', payload || {});
}

export function showFileActionToast(message, isError = false) {
  if (typeof document === 'undefined' || !document.body) return;
  const clean = String(message || '').trim();
  if (!clean) return;
  if (state.fileToastTimer) {
    clearTimeout(state.fileToastTimer);
    state.fileToastTimer = null;
  }
  let toast = document.getElementById('aq-file-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'aq-file-toast';
    document.body.appendChild(toast);
  }
  toast.classList.toggle('is-error', Boolean(isError));
  toast.textContent = clean;
  state.fileToastTimer = setTimeout(() => {
    state.fileToastTimer = null;
    document.getElementById('aq-file-toast')?.remove();
  }, isError ? 3600 : 2000);
}

export function sendWindowAction(payload) {
  return callDaemon('window', payload || {});
}

export function sendUsageStatsAction(payload) {
  return callDaemon('usageStats', payload || {});
}

export function ensureTooltipEl(id) {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'aq-floating-tooltip';
    document.body.appendChild(el);
  } else if (el.parentElement !== document.body) {
    document.body.appendChild(el);
  }
  return el;
}

export function cancelActiveScrollRestore() {
  const r = state.activeScrollRestore;
  if (!r) return;
  state.activeScrollRestore = null;
  if (r.timer) clearTimeout(r.timer);
  if (r.settleTimer) clearTimeout(r.settleTimer);
  if (r.settleRaf) cancelAnimationFrame(r.settleRaf);
  if (r.resizeObserver) {
    try {
      r.resizeObserver.disconnect();
    } catch {}
  }
}

export function cleanupSlimScroll(stateKey) {
  state[stateKey]?.cleanup?.();
  state[stateKey] = null;
}

function createSlimScrollController(eventRoot, { getThumbHost, resolveMeta, ignoreSelector }) {
  if (!eventRoot?.isConnected) return null;
  const entries = new Map();

  const flashThumb = (el, axis = 'y') => {
    const thumbHost = getThumbHost?.();
    if (!thumbHost?.isConnected || !el?.isConnected) return;
    const meta = resolveMeta(el);
    if (!meta) return;
    const isHoriz = axis === 'x';
    const maxScroll = isHoriz ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    const clientDim = isHoriz ? el.clientWidth : el.clientHeight;
    const scrollDim = isHoriz ? el.scrollWidth : el.scrollHeight;
    if (maxScroll <= 1 || clientDim <= 0) return;

    const entryKey = `${meta.key}:${axis}`;
    let entry = entries.get(entryKey);
    if (!entry) {
      const thumbEl = document.createElement('div');
      thumbEl.className = `aq-slim-scrollbar-thumb${isHoriz ? ' is-horiz' : ''}`;
      thumbEl.dataset.aqOwner = INSTANCE_TOKEN;
      thumbEl.setAttribute('data-aq-slim-thumb', entryKey);
      thumbEl.setAttribute('aria-hidden', 'true');
      thumbHost.appendChild(thumbEl);
      entry = { thumbEl, hideTimer: 0 };
      entries.set(entryKey, entry);
    } else if (entry.thumbEl.parentElement !== thumbHost) {
      thumbHost.appendChild(entry.thumbEl);
    }

    const hostRect = thumbHost.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();

    if (isHoriz) {
      const fullTrackW = Math.max(24, clientDim - 6);
      const thumbW = Math.max(20, Math.round((clientDim / scrollDim) * fullTrackW));
      const rawLeft = elRect.left + 3 + (el.scrollLeft / maxScroll) * Math.max(0, fullTrackW - thumbW);
      const topPx = Math.round(elRect.bottom - hostRect.top - (meta.insetBottom ?? 2) - 3);
      entry.thumbEl.style.left = `${Math.round(rawLeft - hostRect.left)}px`;
      entry.thumbEl.style.width = `${Math.round(thumbW)}px`;
      entry.thumbEl.style.height = '';
      entry.thumbEl.style.transform = `translateY(${topPx}px)`;
    } else {
      let clipTop = elRect.top + 3;
      let clipBottom = elRect.bottom - 3;
      if (meta.clipSelector) {
        const clipEl = eventRoot.querySelector(meta.clipSelector) || document.querySelector(meta.clipSelector);
        if (clipEl?.isConnected) {
          const cRect = clipEl.getBoundingClientRect();
          clipTop = Math.max(clipTop, cRect.top + 2);
          clipBottom = Math.min(clipBottom, cRect.bottom - 2);
        }
      }
      const visibleH = clipBottom - clipTop;
      if (visibleH < 24) {
        entry.thumbEl.classList.remove('is-visible');
        return;
      }
      const fullTrackH = Math.max(24, clientDim - 6);
      const thumbH = Math.max(20, Math.round((clientDim / scrollDim) * fullTrackH));
      const rawTop = elRect.top + 3 + (el.scrollTop / maxScroll) * Math.max(0, fullTrackH - thumbH);
      const clampedTop = Math.max(clipTop, Math.min(clipBottom - thumbH, rawTop));
      const finalH = Math.max(12, Math.min(thumbH, clipBottom - clampedTop));
      const leftPx = Math.round(elRect.right - hostRect.left - (meta.insetRight ?? 4));
      entry.thumbEl.style.left = `${leftPx}px`;
      entry.thumbEl.style.width = '';
      entry.thumbEl.style.height = `${Math.round(finalH)}px`;
      entry.thumbEl.style.transform = `translateY(${Math.round(clampedTop - hostRect.top)}px)`;
    }

    entry.thumbEl.classList.add('is-visible');
    if (entry.hideTimer) clearTimeout(entry.hideTimer);
    entry.hideTimer = setTimeout(() => {
      entry.hideTimer = 0;
      entry.thumbEl?.classList?.remove('is-visible');
    }, 650);
  };

  const LATCH_IDLE_MS = 450;
  const LATCH_MOVE_PX = 6;
  let wheelLatch = null; // { chain, lastWheelAt, startX, startY }

  const onPointerMove = (ev) => {
    if (!wheelLatch) return;
    if (Math.hypot(ev.clientX - wheelLatch.startX, ev.clientY - wheelLatch.startY) > LATCH_MOVE_PX) {
      wheelLatch = null;
    }
  };
  const clearWheelLatch = () => {
    wheelLatch = null;
  };

  const onWheel = (ev) => {
    if (!isInstanceAlive() || !eventRoot.isConnected) return;
    if (ev.ctrlKey || ev.metaKey) return;

    const scaleY = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? eventRoot.clientHeight || 400 : 1;
    const scaleX = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? eventRoot.clientWidth || 400 : 1;
    let remY = (ev.deltaY || 0) * scaleY;
    let remX = (ev.deltaX || 0) * scaleX;
    if (!remY && !remX) return;

    // 锁定同一次连续滚轮手势的起始滚动链，防止滚动中途其他可滚容器滑入指针下方时被中途劫持
    const now = performance.now();
    let chain = null;
    let fromLatch = false;
    if (
      wheelLatch &&
      now - wheelLatch.lastWheelAt <= LATCH_IDLE_MS &&
      Math.hypot(ev.clientX - wheelLatch.startX, ev.clientY - wheelLatch.startY) <= LATCH_MOVE_PX
    ) {
      const aliveChain = wheelLatch.chain.filter((item) => item.el?.isConnected);
      if (aliveChain.length > 0) {
        wheelLatch.chain = aliveChain;
        chain = aliveChain;
        fromLatch = true;
      } else {
        wheelLatch = null;
      }
    } else {
      wheelLatch = null;
    }

    if (!chain) {
      const t = ev.target;
      if (ignoreSelector && t?.closest?.(ignoreSelector)) return;
      chain = [];
      const seenEls = new Set();
      let cur = t?.nodeType === 1 ? t : t?.parentElement;
      while (cur && cur !== eventRoot.parentElement) {
        const meta = resolveMeta(cur);
        if (meta) {
          const targetEl = meta.targetEl || cur;
          if (targetEl && !seenEls.has(targetEl)) {
            seenEls.add(targetEl);
            chain.push({ el: targetEl, meta });
          }
        }
        cur = cur.parentElement;
      }
      if (chain.length === 0) return;
    }

    let anyHandled = false;
    state.suppressSlimScrollUntil = performance.now() + 60;
    const scrollAxis = (el, axis, delta) => {
      const isX = axis === 'x';
      const clientDim = isX ? el.clientWidth : el.clientHeight;
      const scrollDim = isX ? el.scrollWidth : el.scrollHeight;
      if (clientDim <= 0 || scrollDim <= clientDim + 1) return { active: false, consumed: 0 };
      const prop = isX ? 'scrollLeft' : 'scrollTop';
      const prev = el[prop];
      const next = Math.max(0, Math.min(scrollDim - clientDim, prev + delta));
      const consumed = next - prev;
      if (Math.abs(consumed) > 0.05) {
        el[prop] = next;
        flashThumb(el, axis);
      }
      return { active: true, consumed };
    };

    if (Math.abs(remY) >= 0.5) {
      for (const { el, meta } of chain) {
        const axis = meta.allowY ? 'y' : meta.wheelYToX && meta.allowX && !remX ? 'x' : null;
        if (!axis) continue;
        const r = scrollAxis(el, axis, remY);
        if (!r.active) continue;
        anyHandled = true;
        remY -= r.consumed;
        if (meta.contain || Math.abs(remY) < 0.5) break;
      }
    }

    if (Math.abs(remX) >= 0.5) {
      for (const { el, meta } of chain) {
        if (!meta.allowX) continue;
        const r = scrollAxis(el, 'x', remX);
        if (!r.active) continue;
        anyHandled = true;
        remX -= r.consumed;
        if (meta.contain || Math.abs(remX) < 0.5) break;
      }
    }

    if (anyHandled) {
      if (fromLatch && wheelLatch) {
        wheelLatch.lastWheelAt = now;
      } else {
        wheelLatch = { chain, lastWheelAt: now, startX: ev.clientX, startY: ev.clientY };
      }
      ev.preventDefault();
      ev.stopPropagation();
    } else {
      wheelLatch = null;
    }
  };

  const onScroll = (ev) => {
    if (performance.now() < state.suppressSlimScrollUntil || !isInstanceAlive()) return;
    const el = ev.target;
    const meta = resolveMeta(el);
    if (!meta) return;
    if (meta.allowY && el.scrollHeight > el.clientHeight + 1) flashThumb(el, 'y');
    if (meta.allowX && el.scrollWidth > el.clientWidth + 1) flashThumb(el, 'x');
  };

  eventRoot.addEventListener('wheel', onWheel, { passive: false });
  eventRoot.addEventListener('scroll', onScroll, true);
  eventRoot.addEventListener('pointermove', onPointerMove, { passive: true });
  eventRoot.addEventListener('pointerdown', clearWheelLatch, { passive: true });

  return {
    root: eventRoot,
    cleanup: () => {
      wheelLatch = null;
      try {
        eventRoot.removeEventListener('wheel', onWheel);
        eventRoot.removeEventListener('scroll', onScroll, true);
        eventRoot.removeEventListener('pointermove', onPointerMove);
        eventRoot.removeEventListener('pointerdown', clearWheelLatch);
      } catch {}
      for (const entry of entries.values()) {
        if (entry.hideTimer) clearTimeout(entry.hideTimer);
        entry.thumbEl?.remove();
      }
      entries.clear();
    },
  };
}

export function mountSlimScroll(stateKey, root, opts) {
  if (!root?.isConnected || state[stateKey]?.root === root) return;
  cleanupSlimScroll(stateKey);
  state[stateKey] = createSlimScrollController(root, opts);
}
