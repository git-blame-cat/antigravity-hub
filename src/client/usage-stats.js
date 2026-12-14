import {
  classifyClientPoolKey,
  closeKeySettingsModal,
} from './compat-window-files.js';
import {
  closeQuotaTooltip,
  hideAccountQuotaTooltip,
  resolveActiveAccountEmail,
} from './quota-keepalive.js';
import {
  escapeHtml,
  state,
} from './runtime.js';
import {
  cleanupSlimScroll,
  ensureTooltipEl,
  isClaudeQuotaVisible,
  mountSlimScroll,
  sendUsageStatsAction,
} from './ui-helpers.js';

function shortMatrixPoolLabel(poolKey, displayName = '') {
  if (poolKey === 'gemini') return 'Gemini';
  if (poolKey === 'third_party') return 'Claude';
  if (poolKey === 'argon') return 'Argon';
  const clean = String(displayName || poolKey || '模型组').trim();
  return clean.length > 12 ? `${clean.slice(0, 11)}…` : clean;
}

function formatCompactMoney(val, currency = 'cny') {
  const num = Number(val);
  const sym = currency === 'usd' ? '$' : '¥';
  if (!Number.isFinite(num) || num <= 0) return `${sym}0`;
  if (num >= 1000) return `${sym}${Math.round(num)}`;
  if (num >= 100) return `${sym}${num.toFixed(0)}`;
  if (num >= 10) return `${sym}${num.toFixed(1).replace(/\.0$/, '')}`;
  if (num >= 1) return `${sym}${num.toFixed(2).replace(/0$/, '').replace(/\.$/, '')}`;
  return `${sym}${num.toFixed(2)}`;
}

function formatCompactTokensShort(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (num >= 100_000_000) return `${Math.round(num / 1_000_000)}M`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
  return `${Math.round(num)}`;
}

function formatShortDateTime(tsMs) {
  const n = Number(tsMs);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  const pad = (v) => String(v).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function hideQuotaCapTooltip() {
  if (state.qcapTooltipTimer) {
    clearTimeout(state.qcapTooltipTimer);
    state.qcapTooltipTimer = null;
  }
  const pop = document.getElementById('aq-qcap-tooltip');
  if (pop) pop.removeAttribute('data-visible');
}

function normalizeDisplaySegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const merged = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (!s || (s.kind !== 'clean' && s.kind !== 'bad')) continue;
    const fromPct = Math.round((Number(s.from) || 0) * 100);
    const toPct = Math.round((Number(s.to) || 0) * 100);
    if (fromPct <= toPct) continue;
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && prev.kind === s.kind && prev.toPct === fromPct) {
      prev.toPct = toPct;
    } else {
      merged.push({ kind: s.kind, fromPct, toPct });
    }
  }
  return merged;
}

function buildPartialSegmentsTitle(segments, cleanDeltaFrac, badDeltaFrac) {
  const segs = normalizeDisplaySegments(segments);
  const cleanPct = Math.round((Number(cleanDeltaFrac) || 0) * 100);
  const badPct = Math.round((Number(badDeltaFrac) || 0) * 100);
  if (segs.length === 0) {
    return `已剔除约 ${badPct}% 漏计断层，基于其余 ${cleanPct}% 干净区间推算`;
  }
  const cleanText = segs
    .filter((s) => s.kind === 'clean')
    .map((s) => `${s.fromPct}%→${s.toPct}%`)
    .join('、');
  const badText = segs
    .filter((s) => s.kind === 'bad')
    .map((s) => `${s.fromPct}%→${s.toPct}%`)
    .join('、');
  const parts = [];
  if (cleanText) parts.push(`有效区间：${cleanText}（合计 ${cleanPct}%）`);
  if (badText) parts.push(`剔除残缺：${badText}（合计 ${badPct}%）`);
  return parts.join('；');
}

function renderPartialSegmentsHtml(segments, fallbackSpan) {
  const segs = normalizeDisplaySegments(segments);
  if (segs.length === 0) return escapeHtml(fallbackSpan);
  const chips = segs
    .map((s) =>
      s.kind === 'bad'
        ? `<span class="aq-us-seg-gap">缺${s.fromPct}%→${s.toPct}%</span>`
        : `<span class="aq-us-seg-clean">${s.fromPct}%→${s.toPct}%</span>`
    )
    .join('');
  return `<span class="aq-us-segs">${chips}</span>`;
}

function renderQuotaCapPopoverHtml(cap, poolLabel, winLabel) {
  const title = `${poolLabel} · ${winLabel} 满额`;
  if (!cap || cap.status === 'none') {
    const used = cap?.currentUsed;
    const usedRow =
      used && used.tokens > 0
        ? `<div class="aq-qcap-pop-row"><span class="aq-qcap-pop-lbl">本周期已用</span><span class="aq-qcap-pop-val">${escapeHtml(formatCompactMoney(used.cny, 'cny'))}<span class="aq-qcap-pop-sub">${escapeHtml(formatCompactTokensShort(used.tokens))}</span></span></div>`
        : '';
    return `
      <div class="aq-qcap-pop-hdr">
        <span class="aq-qcap-pop-title">${escapeHtml(title)}</span>
        <span class="aq-us-badge is-tracking">待统计</span>
      </div>
      ${usedRow ? `<div class="aq-qcap-pop-rows" style="margin-bottom:5px">${usedRow}</div>` : ''}
      <div class="aq-qcap-pop-note">周期内消耗 5h ≥10% / 周 ≥5% 自动推算满额，100%→0% 记为实测。</div>
      <div class="aq-qcap-pop-foot"><span></span><span class="aq-qcap-pop-cta">查看历史 ›</span></div>
    `;
  }

  const isActual = cap.status === 'actual';
  const isDrift = cap.source === 'drift-est';
  const isPartial = !isActual && Boolean(cap.partialEst);
  const badgeCls = isDrift ? 'is-drift' : isActual ? 'is-actual' : 'is-est';
  const badgeText = isDrift
    ? '疑似调额'
    : cap.source === 'current-actual'
      ? '本周期实测'
      : isActual
        ? '最近实测'
        : isPartial
          ? '残缺推算'
          : cap.source === 'current-est'
            ? '本周期推算'
            : '历史推算';

  // 统一展示周期进度分段条（左 100% → 右 0%）与顺序区间标签，5h 与周无论实测/推算/残缺格式完全一致
  let segSectionHtml = '';
  const segs = normalizeDisplaySegments(cap.segments);
  if (segs.length > 0) {
    const cleanBarCls = isActual ? 'aq-qcap-bar-clean is-actual' : 'aq-qcap-bar-clean';
    const barParts = [];
    let cursor = 100;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.fromPct < cursor) {
        barParts.push(`<span class="aq-qcap-bar-idle" style="width:${cursor - s.fromPct}%"></span>`);
      }
      const w = Math.max(0, s.fromPct - s.toPct);
      if (w > 0) {
        const cls = s.kind === 'bad' ? 'aq-qcap-bar-gap' : cleanBarCls;
        barParts.push(`<span class="${cls}" style="width:${w}%"></span>`);
      }
      cursor = s.toPct;
    }
    const isHistSource =
      cap.source === 'last-actual' || cap.source === 'last-est' || cap.source === 'last-partial-est';
    segSectionHtml = `
      <div class="aq-qcap-pop-segwrap">
        <div class="aq-qcap-pop-bar" aria-hidden="true">${barParts.join('')}</div>
        <div class="aq-qcap-pop-segrow">
          ${renderPartialSegmentsHtml(cap.segments, '')}
          ${isHistSource ? '<span class="aq-qcap-seg-src">历史样本</span>' : ''}
        </div>
      </div>
    `;
  }

  const rows = [];
  const cachePct = Number(cap.cacheHitRate) > 0 ? Math.round(cap.cacheHitRate * 100) : 0;
  if (cap.currentUsed && cap.currentUsed.tokens > 0) {
    const subParts = [formatCompactTokensShort(cap.currentUsed.tokens)];
    if (cachePct > 0) subParts.push(`缓存${cachePct}%`);
    rows.push(
      `<div class="aq-qcap-pop-row"><span class="aq-qcap-pop-lbl">本周期已用</span><span class="aq-qcap-pop-val">${escapeHtml(formatCompactMoney(cap.currentUsed.cny, 'cny'))}<span class="aq-qcap-pop-sub">· ${escapeHtml(subParts.join(' · '))}</span></span></div>`
    );
  } else if (cachePct > 0) {
    rows.push(
      `<div class="aq-qcap-pop-row"><span class="aq-qcap-pop-lbl">缓存命中率</span><span class="aq-qcap-pop-val">${cachePct}%</span></div>`
    );
  }
  if (isDrift && cap.driftFromActual) {
    const pctChg = Math.round((Number(cap.driftFromActual.pctChange) || 0) * 100);
    const sign = pctChg >= 0 ? '+' : '';
    rows.push(
      `<div class="aq-qcap-pop-row"><span class="aq-qcap-pop-lbl">上次实测</span><span class="aq-qcap-pop-val">${escapeHtml(formatCompactMoney(cap.driftFromActual.prevCny, 'cny'))}<span class="aq-qcap-pop-sub">${sign}${pctChg}%</span></span></div>`
    );
  } else if (!isActual && cap.lastActual && Number(cap.lastActual.usd) > 0) {
    const refDate = cap.lastActual.measuredAt ? formatShortDateTime(cap.lastActual.measuredAt).split(' ')[0] : '';
    rows.push(
      `<div class="aq-qcap-pop-row"><span class="aq-qcap-pop-lbl">上次实测</span><span class="aq-qcap-pop-val">${escapeHtml(formatCompactMoney(cap.lastActual.cny, 'cny'))}${refDate ? `<span class="aq-qcap-pop-sub">· ${escapeHtml(refDate)}</span>` : ''}</span></div>`
    );
  }

  const footTime = cap.measuredAt ? formatShortDateTime(cap.measuredAt) : '';

  return `
    <div class="aq-qcap-pop-hdr">
      <span class="aq-qcap-pop-title">${escapeHtml(title)}</span>
      <span class="aq-us-badge ${badgeCls}">${badgeText}</span>
    </div>
    <div class="aq-qcap-pop-hero">
      <span class="aq-qcap-pop-money">${escapeHtml(formatCompactMoney(cap.fullCny, 'cny'))}</span>
      <span class="aq-qcap-pop-meta">${escapeHtml(formatCompactMoney(cap.fullUsd, 'usd'))} · 参考 ${escapeHtml(formatCompactTokensShort(cap.fullTokens))}</span>
    </div>
    ${segSectionHtml}
    ${rows.length > 0 ? `<div class="aq-qcap-pop-rows">${rows.join('')}</div>` : ''}
    <div class="aq-qcap-pop-foot">
      <span>${escapeHtml(footTime)}</span>
      <span class="aq-qcap-pop-cta">查看历史 ›</span>
    </div>
  `;
}

function showQuotaCapTooltip(cellEl) {
  if (!cellEl || !cellEl.isConnected) return;
  const email = cellEl.getAttribute('data-aq-open-history') || '';
  const poolKey = cellEl.getAttribute('data-aq-qcap-pool') || '';
  const poolLabel = cellEl.getAttribute('data-aq-qcap-label') || poolKey || '模型组';
  const winKey = cellEl.getAttribute('data-aq-qcap-win') || '5h';
  const winLabel = winKey === 'weekly' ? '周' : '5h';
  const cap = email && poolKey ? state.quotaSummary?.byAccount?.[email]?.pools?.[poolKey]?.[winKey] || null : null;

  const pop = ensureTooltipEl('aq-qcap-tooltip');
  pop.innerHTML = renderQuotaCapPopoverHtml(cap, poolLabel, winLabel);

  const rect = cellEl.getBoundingClientRect();
  const popW = pop.offsetWidth || 256;
  const popH = pop.offsetHeight || 130;
  const centerLeft = rect.left + rect.width / 2 - popW / 2;
  const left = Math.max(10, Math.min(centerLeft, window.innerWidth - popW - 10));
  const preferTop = rect.top - popH - 8;
  const top = preferTop >= 10 ? preferTop : Math.min(window.innerHeight - popH - 10, rect.bottom + 8);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(Math.max(8, top))}px`;
  pop.setAttribute('data-visible', '1');
}

export function renderOfficialQuotaMatrixHtml(groups, email = '') {
  if (!Array.isArray(groups) || groups.length === 0) return '';
  const normEmail = String(email || '').trim().toLowerCase();
  const acctSummary = normEmail ? state.quotaSummary?.byAccount?.[normEmail] || null : null;
  const seenPools = new Set();
  const rows = [];

  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!g || typeof g !== 'object') continue;
    const poolKey = classifyClientPoolKey(g);
    if (!isClaudeQuotaVisible() && poolKey === 'third_party') continue;
    if (seenPools.has(poolKey)) continue;
    seenPools.add(poolKey);
    const poolLabel = shortMatrixPoolLabel(poolKey, g.displayName);
    const poolSum = acctSummary?.pools?.[poolKey] || null;
    const renderCell = (cap, winKey) => {
      const attrs = `data-aq-open-history="${escapeHtml(normEmail)}" data-aq-qcap-pool="${escapeHtml(poolKey)}" data-aq-qcap-label="${escapeHtml(poolLabel)}" data-aq-qcap-win="${escapeHtml(winKey)}"`;
      if (!cap || cap.status === 'none') {
        return `<span class="aq-qcap-cell" ${attrs}><span class="aq-qcap-none">—</span></span>`;
      }
      const isActual = cap.status === 'actual';
      const isDrift = cap.source === 'drift-est';
      const dot = isActual ? '<span class="aq-qcap-dot" aria-hidden="true"></span>' : '';
      const mCls = isDrift ? ' is-drift' : isActual ? '' : ' is-est';
      return `<span class="aq-qcap-cell" ${attrs}>${dot}<span class="aq-qcap-m${mCls}">${escapeHtml(formatCompactMoney(cap.fullCny, 'cny'))}</span></span>`;
    };
    rows.push(
      `<tr><td title="${escapeHtml(g.displayName || poolKey)}">${escapeHtml(poolLabel)}</td><td>${renderCell(poolSum?.['5h'], '5h')}</td><td>${renderCell(poolSum?.weekly, 'weekly')}</td></tr>`
    );
  }

  if (rows.length === 0) return '';
  return `
    <div class="aq-qcap-sec">
      <div class="aq-qcap-hdr">
        <span class="aq-qcap-title" data-aq-open-history="${escapeHtml(normEmail)}" title="点击查看账户历史额度">官方参考满额</span>
        <span class="aq-qcap-legend"><span><span class="aq-qcap-dot"></span>实测</span></span>
      </div>
      <table class="aq-qcap-table">
        <thead><tr><th>模型组</th><th class="aq-qcap-win-th" data-aq-open-history="${escapeHtml(normEmail)}" data-aq-qcap-win="5h" title="点击查看 5h 满额历史">5h 满额</th><th class="aq-qcap-win-th" data-aq-open-history="${escapeHtml(normEmail)}" data-aq-qcap-win="weekly" title="点击查看周满额历史">周满额</th></tr></thead>
        <tbody>${rows.join('')}</tbody>
      </table>
    </div>
  `;
}

export function bindOpenHistoryButtons(container) {
  if (!container) return;
  const triggers = container.querySelectorAll('[data-aq-open-history]');
  for (let i = 0; i < triggers.length; i++) {
    const el = triggers[i];
    el.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const email = el.getAttribute('data-aq-open-history') || '';
      const win = el.getAttribute('data-aq-qcap-win') || 'all';
      hideQuotaCapTooltip();
      closeQuotaTooltip();
      hideAccountQuotaTooltip();
      openUsageStatsModal({ tab: 'history', email, window: win });
    });
    if (el.hasAttribute('data-aq-qcap-pool')) {
      el.addEventListener('pointerenter', () => {
        if (state.qcapTooltipTimer) clearTimeout(state.qcapTooltipTimer);
        state.qcapTooltipTimer = setTimeout(() => {
          state.qcapTooltipTimer = null;
          showQuotaCapTooltip(el);
        }, 40);
      });
      el.addEventListener('pointerleave', () => {
        hideQuotaCapTooltip();
      });
    }
  }
}

export function cleanupUsageStatsDrag() {
  const d = state.usageStatsDrag;
  if (!d) return;
  state.usageStatsDrag = null;
  document.body.classList.remove('aq-us-resizing');
  try {
    window.removeEventListener('pointermove', d.onMove, true);
    window.removeEventListener('pointerup', d.onUp, true);
    window.removeEventListener('pointercancel', d.onUp, true);
  } catch {}
  d.resizerEl?.classList?.remove('is-resizing');
}

export function closeUsageStatsModal() {
  cleanupUsageStatsDrag();
  cleanupSlimScroll('modalSlimScrollState');
  state.usageStats.open = false;
  document.getElementById('aq-usage-stats-modal')?.remove();
}

function requestUsageStatsHistory() {
  const us = state.usageStats;
  const reqId = `hist-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  us.historyRequestId = reqId;
  us.historyLoading = true;
  us.historyError = '';
  renderUsageStatsModal();
  const ok = sendUsageStatsAction({
    type: 'get-history',
    requestId: reqId,
  });
  if (!ok) {
    us.historyLoading = false;
    us.historyError = '后台守护进程未连接，请确认注入器运行正常';
    renderUsageStatsModal();
  }
}

function requestUsageStatsTimeRange({ forceRefresh = false } = {}) {
  const us = state.usageStats;
  const reqId = `use-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  us.usageRequestId = reqId;
  us.usageLoading = true;
  us.usageError = '';
  renderUsageStatsModal();
  let startMs = 0;
  let endMs = 0;
  if (us.usagePreset === 'custom') {
    if (us.customStartDate) {
      const s = Date.parse(`${us.customStartDate}T00:00:00`);
      if (Number.isFinite(s)) startMs = s;
    }
    if (us.customEndDate) {
      const e = Date.parse(`${us.customEndDate}T23:59:59.999`);
      if (Number.isFinite(e)) endMs = e;
    }
  }
  const ok = sendUsageStatsAction({
    type: 'query-usage',
    requestId: reqId,
    preset: us.usagePreset,
    startMs,
    endMs,
    forceRefresh,
  });
  if (!ok) {
    us.usageLoading = false;
    us.usageError = '后台守护进程未连接，请确认注入器运行正常';
    renderUsageStatsModal();
  }
}

export function openUsageStatsModal({ tab = 'history', email = null, window: win = null } = {}) {
  closeKeySettingsModal();
  const us = state.usageStats;
  us.open = true;
  us.tab = tab === 'usage' ? 'usage' : 'history';
  if (email !== null && email !== undefined) {
    us.historyEmail = String(email || '').trim().toLowerCase();
  }
  if (win === '5h' || win === 'weekly' || win === 'all') {
    us.historyWindow = win;
  }
  if (!us.customStartDate || !us.customEndDate) {
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 6 * 24 * 3600 * 1000);
    const toYmd = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    us.customStartDate = toYmd(weekAgo);
    us.customEndDate = toYmd(now);
  }

  let overlay = document.getElementById('aq-usage-stats-modal');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'aq-usage-stats-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '额度与消耗统计');
    overlay.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      const tblResizer = ev.target?.closest?.('[data-aq-us-tbl-top-resizer]');
      const dlgResizer = ev.target?.closest?.('[data-aq-us-dlg-resize]');
      const hdrEl = ev.target?.closest?.('.aq-us-hdr, .aq-us-toolbar');
      const interactive = ev.target?.closest?.('button, input, select, a, [data-aq-us-tab]');
      if (!tblResizer && !dlgResizer && !(hdrEl && !interactive)) return;

      const dialog = overlay.querySelector('.aq-us-dialog');
      if (!dialog) return;
      cleanupUsageStatsDrag();
      ev.preventDefault();

      const startX = ev.clientX;
      const startY = ev.clientY;
      const dRect = dialog.getBoundingClientRect();
      const beginDrag = (resizerEl, onMove, markBodyResizing = false) => {
        if (markBodyResizing) document.body.classList.add('aq-us-resizing');
        resizerEl?.classList?.add('is-resizing');
        const onUp = () => cleanupUsageStatsDrag();
        state.usageStatsDrag = { resizerEl, onMove, onUp };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onUp, true);
      };

      if (tblResizer) {
        const bodyEl = overlay.querySelector('.aq-us-body');
        const toolbarEl = overlay.querySelector('.aq-us-toolbar');
        const cardsEl = overlay.querySelector('.aq-us-grid-cards');
        if (!cardsEl || !bodyEl) return;
        const startH = Math.round(cardsEl.getBoundingClientRect().height);
        const bodyCS = getComputedStyle(bodyEl);
        const padY = (parseFloat(bodyCS.paddingTop) || 0) + (parseFloat(bodyCS.paddingBottom) || 0);
        const bodyInnerH = Math.round(bodyEl.clientHeight - padY);
        const toolbarH = Math.round(toolbarEl?.getBoundingClientRect().height || 0);
        const maxCardsH = Math.max(168, bodyInnerH - toolbarH - 24 - 156);
        beginDrag(
          tblResizer,
          (me) => {
            const nextH = Math.max(168, Math.min(maxCardsH, Math.round(startH + (me.clientY - startY))));
            us.historyCardsHeight = nextH;
            syncUsageStatsCardsLayout(overlay);
          },
          true
        );
        return;
      }

      if (dlgResizer) {
        const dir = dlgResizer.getAttribute('data-aq-us-dlg-resize') || 'se';
        const hasN = dir.includes('n');
        const hasS = dir.includes('s');
        const hasW = dir.includes('w');
        const hasE = dir.includes('e');
        const startW = Math.round(dRect.width);
        const startH = Math.round(dRect.height);
        const startOx = us.dialogOffsetX || 0;
        const startOy = us.dialogOffsetY || 0;
        beginDrag(
          dlgResizer,
          (me) => {
            const dx = me.clientX - startX;
            const dy = me.clientY - startY;
            const maxW = Math.max(460, window.innerWidth - 24);
            const maxH = Math.max(300, window.innerHeight - 24);
            let nextW = startW;
            let nextH = startH;
            if (hasE) nextW = Math.max(460, Math.min(maxW, Math.round(startW + dx)));
            else if (hasW) nextW = Math.max(460, Math.min(maxW, Math.round(startW - dx)));
            if (hasS) nextH = Math.max(300, Math.min(maxH, Math.round(startH + dy)));
            else if (hasN) nextH = Math.max(300, Math.min(maxH, Math.round(startH - dy)));

            const dw = nextW - startW;
            const dh = nextH - startH;
            const nx = Math.round(startOx + ((hasE ? dw : 0) - (hasW ? dw : 0)) / 2);
            const ny = Math.round(startOy + ((hasS ? dh : 0) - (hasN ? dh : 0)) / 2);

            us.dialogWidth = nextW;
            us.dialogHeight = nextH;
            us.dialogOffsetX = nx;
            us.dialogOffsetY = ny;
            dialog.style.width = `${nextW}px`;
            dialog.style.height = `${nextH}px`;
            dialog.style.maxHeight = `${maxH}px`;
            dialog.style.transform = nx || ny ? `translate3d(${nx}px, ${ny}px, 0)` : '';
            syncUsageStatsCardsLayout(overlay);
          },
          true
        );
        return;
      }

      if (hdrEl && !interactive) {
        const startOx = us.dialogOffsetX || 0;
        const startOy = us.dialogOffsetY || 0;
        beginDrag(null, (me) => {
          const dx = me.clientX - startX;
          const dy = me.clientY - startY;
          const maxOx = Math.max(0, Math.round((window.innerWidth - dRect.width) / 2));
          const maxOy = Math.max(0, Math.round((window.innerHeight - dRect.height) / 2));
          const nx = Math.max(-maxOx, Math.min(maxOx, Math.round(startOx + dx)));
          const ny = Math.max(-maxOy, Math.min(maxOy, Math.round(startOy + dy)));
          us.dialogOffsetX = nx;
          us.dialogOffsetY = ny;
          dialog.style.transform = `translate3d(${nx}px, ${ny}px, 0)`;
        });
      }
    });
    overlay.addEventListener('dblclick', (ev) => {
      if (ev.target?.closest?.('[data-aq-us-tbl-top-resizer]')) {
        ev.stopPropagation();
        us.historyCardsHeight = 0;
        renderUsageStatsModal();
        return;
      }
      const dlgResizer = ev.target?.closest?.('[data-aq-us-dlg-resize]');
      if (dlgResizer) {
        ev.stopPropagation();
        us.dialogWidth = 0;
        us.dialogHeight = 0;
        us.dialogOffsetX = 0;
        us.dialogOffsetY = 0;
        renderUsageStatsModal();
        return;
      }
      const hdrEl = ev.target?.closest?.('.aq-us-hdr');
      if (hdrEl && !ev.target?.closest?.('button, input, select, a, [data-aq-us-tab]')) {
        us.dialogOffsetX = 0;
        us.dialogOffsetY = 0;
        renderUsageStatsModal();
      }
    });
    overlay.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (ev.target === overlay || ev.target?.closest?.('[data-aq-us-close]')) {
        closeUsageStatsModal();
        return;
      }
      const tabBtn = ev.target?.closest?.('[data-aq-us-tab]');
      if (tabBtn) {
        const nextTab = tabBtn.getAttribute('data-aq-us-tab') || 'history';
        if (us.tab !== nextTab) {
          us.tab = nextTab;
          if (nextTab === 'history') requestUsageStatsHistory();
          else requestUsageStatsTimeRange();
        }
        return;
      }
      const curBtn = ev.target?.closest?.('[data-aq-us-currency]');
      if (curBtn) {
        us.currency = us.currency === 'usd' ? 'cny' : 'usd';
        renderUsageStatsModal();
        return;
      }
      if (ev.target?.closest?.('[data-aq-us-refresh]')) {
        if (us.tab === 'history') requestUsageStatsHistory();
        else requestUsageStatsTimeRange({ forceRefresh: true });
        return;
      }
      const winBtn = ev.target?.closest?.('[data-aq-us-win]');
      if (winBtn) {
        const nextWin = winBtn.getAttribute('data-aq-us-win') || 'all';
        if (us.historyWindow !== nextWin) {
          us.historyWindow = nextWin;
          if (us.historyData) renderUsageStatsModal();
          else requestUsageStatsHistory();
        }
        return;
      }
      const modeBtn = ev.target?.closest?.('[data-aq-us-mode]');
      if (modeBtn) {
        const nextOnlyActual = modeBtn.getAttribute('data-aq-us-mode') === 'actual';
        if (Boolean(us.historyOnlyActual) !== nextOnlyActual) {
          us.historyOnlyActual = nextOnlyActual;
          renderUsageStatsModal();
        }
        return;
      }
      const sortTh = ev.target?.closest?.('[data-aq-us-sort]');
      if (sortTh) {
        const key = sortTh.getAttribute('data-aq-us-sort') || '';
        if (key) {
          const defDir = key === 'account' || key === 'pool' || key === 'mode' ? 'asc' : 'desc';
          const oppDir = defDir === 'desc' ? 'asc' : 'desc';
          if (us.historySortKey !== key) {
            us.historySortKey = key;
            us.historySortDir = defDir;
          } else if (us.historySortDir === defDir) {
            us.historySortDir = oppDir;
          } else {
            us.historySortKey = '';
            us.historySortDir = 'desc';
          }
          renderUsageStatsModal();
        }
        return;
      }
      const pickWinEl = ev.target?.closest?.('[data-aq-us-pick-win]');
      if (pickWinEl) {
        const pickedWin = pickWinEl.getAttribute('data-aq-us-pick-win') || 'all';
        const pickedEmail = String(pickWinEl.getAttribute('data-aq-us-pick-win-email') || '').trim().toLowerCase();
        if (us.historyEmail === pickedEmail && us.historyWindow === pickedWin) {
          us.historyWindow = 'all';
        } else {
          if (pickedEmail) us.historyEmail = pickedEmail;
          if (pickedWin === '5h' || pickedWin === 'weekly') us.historyWindow = pickedWin;
        }
        if (us.historyData) renderUsageStatsModal();
        else requestUsageStatsHistory();
        return;
      }
      const pickEmailEl = ev.target?.closest?.('[data-aq-us-pick-email]');
      if (pickEmailEl) {
        const picked = String(pickEmailEl.getAttribute('data-aq-us-pick-email') || '').trim().toLowerCase();
        us.historyEmail = us.historyEmail === picked ? '' : picked;
        if (us.historyData) renderUsageStatsModal();
        else requestUsageStatsHistory();
        return;
      }
      const presetBtn = ev.target?.closest?.('[data-aq-us-preset]');
      if (presetBtn) {
        const nextPreset = presetBtn.getAttribute('data-aq-us-preset') || '7d';
        if (us.usagePreset !== nextPreset) {
          us.usagePreset = nextPreset;
          requestUsageStatsTimeRange();
        }
        return;
      }
      const metricBtn = ev.target?.closest?.('[data-aq-us-metric]');
      if (metricBtn) {
        const nextMetric = metricBtn.getAttribute('data-aq-us-metric') || 'cost';
        if (us.metric !== nextMetric) {
          us.metric = nextMetric;
          renderUsageStatsModal();
        }
        return;
      }
      const delBtn = ev.target?.closest?.('[data-aq-us-del-id]');
      if (delBtn) {
        const id = delBtn.getAttribute('data-aq-us-del-id') || '';
        const recEmail = delBtn.getAttribute('data-aq-us-del-email') || '';
        if (id && recEmail) {
          const reqId = `del-${Date.now()}`;
          us.historyRequestId = reqId;
          sendUsageStatsAction({
            type: 'delete-history-item',
            requestId: reqId,
            email: recEmail,
            id,
          });
        }
      }
    });
    overlay.addEventListener('change', (ev) => {
      ev.stopPropagation();
      if (ev.target?.matches?.('[data-aq-us-email-select]')) {
        us.historyEmail = String(ev.target.value || '').trim().toLowerCase();
        if (us.historyData) renderUsageStatsModal();
        else requestUsageStatsHistory();
      } else if (ev.target?.matches?.('[data-aq-us-date-start]')) {
        us.customStartDate = String(ev.target.value || '');
        if (us.usagePreset === 'custom') requestUsageStatsTimeRange();
      } else if (ev.target?.matches?.('[data-aq-us-date-end]')) {
        us.customEndDate = String(ev.target.value || '');
        if (us.usagePreset === 'custom') requestUsageStatsTimeRange();
      }
    });
    overlay.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeUsageStatsModal();
      }
    });
    document.body.appendChild(overlay);
  }
  mountSlimScroll('modalSlimScrollState', overlay, {
    getThumbHost: () => overlay.querySelector('.aq-us-dialog'),
    ignoreSelector: 'select, textarea, input[type="date"], [data-aq-scroll-native]',
    resolveMeta: (el) => {
      if (!el?.classList) return null;
      if (el.classList.contains('aq-us-grid-cards')) {
        const hasHoriz = el.scrollWidth > el.clientWidth + 1;
        const hasVert = el.scrollHeight > el.clientHeight + 2;
        return { key: 'us-cards', allowX: true, allowY: !hasHoriz && hasVert, wheelYToX: hasHoriz, insetRight: 2, insetBottom: 1 };
      }
      if (el.classList.contains('aq-us-table-wrap')) {
        return { key: 'us-tbl', allowX: true, allowY: true, insetRight: 3, insetBottom: 2 };
      }
      if (el.classList.contains('aq-us-body') && !el.querySelector('[data-aq-us-history-sec]')) {
        return { key: 'us-body', allowY: true, insetRight: 3 };
      }
      return null;
    },
  });

  if (us.tab === 'history') requestUsageStatsHistory();
  else requestUsageStatsTimeRange();
}

function renderUsageStatsHistoryTabHtml(us) {
  const data = us.historyData;
  const cur = us.currency;
  const moneyOf = (cny, usd) => formatCompactMoney(cur === 'usd' ? usd : cny, cur);

  const acctMap = new Map();
  for (const a of Array.isArray(state.accounts) ? state.accounts : []) {
    const norm = String(a?.email || '').trim().toLowerCase();
    if (norm) acctMap.set(norm, a.email);
  }
  for (const a of Array.isArray(data?.accounts) ? data.accounts : []) {
    const norm = String(a?.normEmail || a?.email || '').trim().toLowerCase();
    if (norm && !acctMap.has(norm)) acctMap.set(norm, a.email || norm);
  }
  const emailOptions = [
    `<option value=""${!us.historyEmail ? ' selected' : ''}>全部账号 (${acctMap.size})</option>`,
    ...[...acctMap.entries()].map(
      ([norm, display]) =>
        `<option value="${escapeHtml(norm)}"${us.historyEmail === norm ? ' selected' : ''}>${escapeHtml(display)}</option>`
    ),
  ].join('');

  const winPills = [
    ['all', '全部窗口'],
    ['5h', '5h 额度'],
    ['weekly', '周额度'],
  ]
    .map(
      ([val, lbl]) =>
        `<button type="button" class="aq-us-pill${us.historyWindow === val ? ' is-active' : ''}" data-aq-us-win="${val}">${lbl}</button>`
    )
    .join('');
  const modePills = [
    ['all', '全部类型'],
    ['actual', '只看实测'],
  ]
    .map(
      ([val, lbl]) =>
        `<button type="button" class="aq-us-pill${(val === 'actual') === Boolean(us.historyOnlyActual) ? ' is-active' : ''}" data-aq-us-mode="${val}">${lbl}</button>`
    )
    .join('');

  const toolbarHtml = `
    <div class="aq-us-toolbar">
      <div class="aq-us-filter-group">
        <select class="aq-us-select" data-aq-us-email-select="1" aria-label="按账号筛选">${emailOptions}</select>
        <div class="aq-us-pills">${winPills}</div>
        <div class="aq-us-pills">${modePills}</div>
      </div>
      <span class="aq-us-sec-sub"><span class="aq-qcap-dot"></span>实测（100%→0%） · 推算（按成本占比折算，金额为主标尺）</span>
    </div>
  `;

  if (us.historyLoading && !data) {
    return `${toolbarHtml}<div class="aq-us-empty">正在加载账户额度历史…</div>`;
  }
  if (us.historyError) {
    return `${toolbarHtml}<div class="aq-us-empty">${escapeHtml(us.historyError)}</div>`;
  }

  const summaries = Array.isArray(data?.summaries) ? data.summaries : [];
  const rawRecords = Array.isArray(data?.records) ? data.records : [];
  const filteredRecords = rawRecords.filter((r) => {
    if (!r) return false;
    if (!isClaudeQuotaVisible() && r.poolKey === 'third_party') return false;
    if (us.historyEmail && String(r.normEmail || r.email || '').trim().toLowerCase() !== us.historyEmail) {
      return false;
    }
    if (us.historyWindow !== 'all' && r.window !== us.historyWindow) return false;
    if (us.historyOnlyActual && r.mode !== 'actual') return false;
    return true;
  });
  const activeNormEmail = String(resolveActiveAccountEmail() || '').trim().toLowerCase();
  const isCurActiveRow = (r) =>
    Boolean(
      r?.isActive &&
        activeNormEmail &&
        String(r.normEmail || r.email || '')
          .trim()
          .toLowerCase() === activeNormEmail
    );
  const sortKey = us.historySortKey || '';
  const sortDir = us.historySortDir === 'asc' ? 'asc' : 'desc';
  const records = sortKey
    ? [...filteredRecords].sort((a, b) => {
        let cmp = 0;
        if (sortKey === 'time') {
          cmp = (Number(a.endTs || a.startTs) || 0) - (Number(b.endTs || b.startTs) || 0);
        } else if (sortKey === 'account') {
          cmp = String(a.email || '').localeCompare(String(b.email || ''));
        } else if (sortKey === 'pool') {
          const la = `${shortMatrixPoolLabel(a.poolKey, a.groupName)} ${a.window === '5h' ? '0' : '1'}`;
          const lb = `${shortMatrixPoolLabel(b.poolKey, b.groupName)} ${b.window === '5h' ? '0' : '1'}`;
          cmp = la.localeCompare(lb);
        } else if (sortKey === 'mode') {
          const rank = (r) =>
            r.mode === 'actual' ? 0 : isCurActiveRow(r) ? 1 : r.isActive ? 2 : r.mode === 'est' ? 3 : 4;
          cmp = rank(a) - rank(b);
        } else if (sortKey === 'delta') {
          cmp = (Number(a.deltaFrac) || 0) - (Number(b.deltaFrac) || 0);
        } else if (sortKey === 'used') {
          cmp = (Number(a.usedUsd) || 0) - (Number(b.usedUsd) || 0);
        } else if (sortKey === 'fullUsd') {
          cmp = (Number(a.fullUsd) || 0) - (Number(b.fullUsd) || 0);
        } else if (sortKey === 'fullTokens') {
          cmp = (Number(a.fullTokens) || 0) - (Number(b.fullTokens) || 0);
        } else if (sortKey === 'cache') {
          cmp = (Number(a.cacheHitRate) || 0) - (Number(b.cacheHitRate) || 0);
        }
        if (cmp === 0) {
          cmp = (Number(b.endTs || b.startTs) || 0) - (Number(a.endTs || a.startTs) || 0);
          return cmp;
        }
        return sortDir === 'asc' ? cmp : -cmp;
      })
    : [...filteredRecords].sort((a, b) => {
        const ca = isCurActiveRow(a);
        const cb = isCurActiveRow(b);
        if (ca !== cb) return ca ? -1 : 1;
        return (Number(b.endTs || b.startTs) || 0) - (Number(a.endTs || a.startTs) || 0);
      });
  const savedOrder = new Map();
  (Array.isArray(state.accounts) ? state.accounts : []).forEach((a, idx) => {
    const n = String(a?.email || '').trim().toLowerCase();
    if (n && !savedOrder.has(n)) savedOrder.set(n, idx);
  });

  // Group summaries by Account -> Model Pool -> [5h, weekly]
  const accountGroups = new Map();
  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    if (!isClaudeQuotaVisible() && s.poolKey === 'third_party') continue;
    const norm = String(s.normEmail || s.email || '').trim().toLowerCase();
    if (!norm) continue;
    let ag = accountGroups.get(norm);
    if (!ag) {
      ag = {
        normEmail: norm,
        email: s.email || norm,
        planName: s.planName || '',
        isCurrent: Boolean(activeNormEmail && norm === activeNormEmail),
        pools: new Map(),
      };
      accountGroups.set(norm, ag);
    }
    if (!ag.planName && s.planName) ag.planName = s.planName;
    let pg = ag.pools.get(s.poolKey);
    if (!pg) {
      pg = {
        poolKey: s.poolKey,
        groupName: s.groupName || '',
        items: [],
        latestTs: 0,
      };
      ag.pools.set(s.poolKey, pg);
    }
    pg.items.push(s);
    if (Number(s.measuredAt) > pg.latestTs) pg.latestTs = Number(s.measuredAt);
  }

  const sortedAcctCards = [...accountGroups.values()].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    const oa = savedOrder.has(a.normEmail) ? savedOrder.get(a.normEmail) : 9999;
    const ob = savedOrder.has(b.normEmail) ? savedOrder.get(b.normEmail) : 9999;
    if (oa !== ob) return oa - ob;
    return a.email.localeCompare(b.email);
  });

  const cardsPaneH = us.historyCardsHeight > 0 ? Math.round(us.historyCardsHeight) : 0;
  const cardsStyleAttr = cardsPaneH > 0 ? ` style="height:${cardsPaneH}px;max-height:${cardsPaneH}px"` : '';
  const summaryCardsHtml =
    sortedAcctCards.length > 0
      ? `<div class="aq-us-grid-cards"${cardsStyleAttr}>${sortedAcctCards
          .map((ag) => {
            const poolBlocks = [...ag.pools.values()]
              .map((pg) => {
                const orderedWins = pg.items
                  .slice()
                  .sort((a, b) => (a.window === '5h' ? 0 : 1) - (b.window === '5h' ? 0 : 1));
                const winBoxes = orderedWins
                  .map((s) => {
                    const winLbl = s.window === '5h' ? '5h 满额' : '周满额';
                    const isActual = s.status === 'actual';
                    const isDrift = s.source === 'drift-est';
                    const isPartialEst = s.status === 'est' && Boolean(s.partialEst);
                    const isIncomplete = s.status === 'none' && Boolean(s.currentUsed?.incomplete);
                    const badgeCls = isDrift || isIncomplete
                      ? 'is-drift'
                      : isActual
                        ? 'is-actual'
                        : s.status === 'est'
                          ? 'is-est'
                          : 'is-tracking';
                    const badgeText = isDrift
                      ? '疑似调额'
                      : isActual
                        ? '实测'
                        : isPartialEst
                          ? '残缺推算'
                          : s.status === 'est'
                            ? '推算'
                            : isIncomplete
                              ? '样本残缺'
                              : '追踪中';
                    const badgeTitle = isPartialEst
                      ? ` title="${escapeHtml(buildPartialSegmentsTitle(s.segments, s.cleanDeltaFrac, s.badDeltaFrac))}"`
                      : isIncomplete
                        ? ' title="本周期包含未在本机统计的大额额度消耗（如其他设备使用），且干净样本不足，暂不推算满额"'
                        : '';
                    const mainMoney = s.status === 'none' ? '—' : moneyOf(s.fullCny, s.fullUsd);
                    const mainTok =
                      s.status === 'none'
                        ? isIncomplete
                          ? '含跨端/漏计消耗'
                          : `待消耗 ≥${s.window === 'weekly' ? '5%' : '10%'}`
                        : `参考 ${formatCompactTokensShort(s.fullTokens)}`;
                    const subBits = [];
                    if (s.currentUsed && s.currentUsed.tokens > 0) {
                      subBits.push(`已用 ${moneyOf(s.currentUsed.cny, s.currentUsed.usd)}`);
                    } else {
                      subBits.push('本周期未用');
                    }
                    if (Number(s.cacheHitRate) > 0) {
                      subBits.push(`缓存 ${(s.cacheHitRate * 100).toFixed(0)}%`);
                    }
                    const isWinPicked = Boolean(
                      us.historyEmail === ag.normEmail && us.historyWindow === s.window
                    );
                    return `
                      <div class="aq-us-win-box is-clickable${isWinPicked ? ' is-picked' : ''}" data-aq-us-pick-win="${escapeHtml(s.window)}" data-aq-us-pick-win-email="${escapeHtml(ag.normEmail)}" title="${isWinPicked ? '点击恢复查看全部窗口' : `点击仅查看该账号的 ${winLbl} 历史`}">
                        <div class="aq-us-card-top">
                          <span>${winLbl}</span>
                          <span class="aq-us-badge ${badgeCls}"${badgeTitle}>${badgeText}</span>
                        </div>
                        <div class="aq-us-cap-hero">
                          <span class="aq-us-cap-money">${escapeHtml(mainMoney)}</span>
                          <span class="aq-us-cap-tok">${escapeHtml(mainTok)}</span>
                        </div>
                        <div class="aq-us-kpi-sub">${escapeHtml(subBits.join(' · '))}</div>
                      </div>
                    `;
                  })
                  .join('');
                const tsText = pg.latestTs > 0 ? `更新 ${formatShortDateTime(pg.latestTs)}` : '';
                return `
                  <div class="aq-us-pool-blk">
                    <div class="aq-us-pool-hdr">
                      <span class="aq-us-pool-name">${escapeHtml(shortMatrixPoolLabel(pg.poolKey, pg.groupName))}</span>
                      ${tsText ? `<span class="aq-us-kpi-sub">${escapeHtml(tsText)}</span>` : ''}
                    </div>
                    <div class="aq-us-win-grid${orderedWins.length === 1 ? ' is-one' : ''}">${winBoxes}</div>
                  </div>
                `;
              })
              .join('');
            const isPicked = Boolean(us.historyEmail && us.historyEmail === ag.normEmail);
            const pickHint = isPicked ? '点击恢复查看全部账号' : '点击仅查看该账号记录';
            return `
              <div class="aq-us-acct-card${ag.isCurrent ? ' is-current' : ''}${isPicked ? ' is-picked' : ''}">
                <div class="aq-us-acct-hdr" data-aq-us-pick-email="${escapeHtml(ag.normEmail)}" title="${pickHint}">
                  <span class="aq-us-acct-id">
                    <span class="aq-us-acct-dot" aria-hidden="true"></span>
                    <span class="aq-us-acct-email" title="${escapeHtml(ag.email)}">${escapeHtml(ag.email)}</span>
                  </span>
                  <span class="aq-us-acct-tags">
                    ${ag.planName ? `<span class="aq-qp-badge">${escapeHtml(ag.planName)}</span>` : ''}
                    ${isPicked ? '<span class="aq-us-picked-tag">已筛选</span>' : ''}
                    ${ag.isCurrent ? '<span class="aq-us-cur-tag">当前</span>' : ''}
                  </span>
                </div>
                <div class="aq-us-acct-body">${poolBlocks}</div>
              </div>
            `;
          })
          .join('')}</div>`
      : '';

  const hasDeletable = records.some((r) => !r.isActive);
  const renderSortTh = (key, label, isNum = false) => {
    const isSorted = sortKey === key;
    const cls = `is-sortable${isNum ? ' is-num' : ''}${isSorted ? ' is-sorted' : ''}`;
    const ind = isSorted ? `<span class="aq-us-sort-ind" aria-hidden="true">${sortDir === 'asc' ? '▲' : '▼'}</span>` : '';
    const ariaSort = isSorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
    return `<th class="${cls}" data-aq-us-sort="${key}" aria-sort="${ariaSort}" title="点击按${label}排序">${label}${ind}</th>`;
  };
  const tableBodyHtml =
    records.length > 0
      ? `
        <div class="aq-us-table-wrap is-history-wrap" data-aq-us-history-wrap="1">
          <table class="aq-us-table">
            <thead>
              <tr>
                ${renderSortTh('time', '周期时间')}
                ${renderSortTh('account', '账号 / 套餐')}
                ${renderSortTh('pool', '池 / 窗口')}
                ${renderSortTh('mode', '类型')}
                ${renderSortTh('delta', '消耗区间')}
                ${renderSortTh('used', '已用', true)}
                ${renderSortTh('fullUsd', '满额金额', true)}
                ${renderSortTh('fullTokens', '参考 Token', true)}
                ${renderSortTh('cache', '缓存', true)}
                ${hasDeletable ? '<th style="width:24px;padding:4px 6px 4px 2px"></th>' : ''}
              </tr>
            </thead>
            <tbody>
              ${records
                .map((r) => {
                  const isActual = r.mode === 'actual';
                  const isTrack = r.mode === 'tracking';
                  const isPartial = !isActual && Boolean(r.partialEst);
                  const isCurActive = isCurActiveRow(r);
                  const badgeCls = isActual
                    ? 'is-actual'
                    : r.isActive
                      ? isCurActive && !isTrack
                        ? 'is-est'
                        : 'is-tracking'
                      : isTrack
                        ? 'is-tracking'
                        : 'is-est';
                  const badgeText = isActual
                    ? '实测'
                    : r.isActive
                      ? isCurActive
                        ? isTrack
                          ? '进行中'
                          : isPartial
                            ? '进行中·残缺推算'
                            : '进行中·推算'
                        : isTrack
                          ? '未重置'
                          : isPartial
                            ? '未重置·残缺推算'
                            : '未重置·推算'
                      : isPartial
                        ? '残缺推算'
                        : '推算';
                  const partialTip = isPartial
                    ? buildPartialSegmentsTitle(r.segments, r.cleanDeltaFrac, r.badDeltaFrac)
                    : '';
                  const rowBadgeTitle = partialTip ? ` title="${escapeHtml(partialTip)}"` : '';
                  const spanStr = `${Math.round((Number(r.startFrac) || 0) * 100)}% → ${Math.round((Number(r.endFrac) || 0) * 100)}%`;
                  const spanCellHtml = isPartial
                    ? renderPartialSegmentsHtml(r.segments, spanStr)
                    : escapeHtml(spanStr);
                  const usedStr = `${moneyOf(r.usedCny, r.usedUsd)} · ${formatCompactTokensShort(r.usedTokens)}`;
                  const fullMoneyStr = r.fullUsd > 0 ? moneyOf(r.fullCny, r.fullUsd) : '—';
                  const fullTokStr = r.fullTokens > 0 ? formatCompactTokensShort(r.fullTokens) : '—';
                  const cacheStr = Number(r.cacheHitRate) > 0 ? `${(r.cacheHitRate * 100).toFixed(0)}%` : '—';
                  const delTdHtml = hasDeletable
                    ? `<td style="width:24px;padding:4px 6px 4px 2px;text-align:center">${
                        r.isActive
                          ? ''
                          : `<button type="button" class="aq-us-del-btn" data-aq-us-del-id="${escapeHtml(r.id)}" data-aq-us-del-email="${escapeHtml(r.normEmail || r.email)}" title="删除此条记录" aria-label="删除">×</button>`
                      }</td>`
                    : '';
                  return `
                    <tr>
                      <td>${escapeHtml(formatShortDateTime(r.endTs || r.startTs))}</td>
                      <td class="aq-us-tbl-email" title="${escapeHtml(r.email)}">${escapeHtml(r.email.length > 22 ? `${r.email.slice(0, 21)}…` : r.email)}${r.planName ? ` <span class="aq-qp-badge">${escapeHtml(r.planName)}</span>` : ''}</td>
                      <td>${escapeHtml(shortMatrixPoolLabel(r.poolKey, r.groupName))} · ${r.window === '5h' ? '5h' : '周'}</td>
                      <td><span class="aq-us-badge ${badgeCls}"${rowBadgeTitle}>${badgeText}</span></td>
                      <td${rowBadgeTitle}>${spanCellHtml}</td>
                      <td class="is-num">${escapeHtml(usedStr)}</td>
                      <td class="is-num" style="font-weight:600">${escapeHtml(fullMoneyStr)}</td>
                      <td class="is-num" style="opacity:0.75">${escapeHtml(fullTokStr)}</td>
                      <td class="is-num">${cacheStr}</td>
                      ${delTdHtml}
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `
      : (us.historyOnlyActual || us.historyEmail || us.historyWindow !== 'all') && rawRecords.length > 0
        ? `<div class="aq-us-empty">当前筛选条件下暂无${us.historyOnlyActual ? ' 100%→0% 实测' : ''}周期记录，可调整筛选条件查看。</div>`
        : `<div class="aq-us-empty">
          暂无账户额度周期记录。<br/>
          注入器会自动追踪当前登录账号的实时消耗：周期内消耗达到 <strong>5h 10% / 周 5%</strong> 即生成<strong>推算</strong>满额，从 <strong>100% 连续用至 0%</strong> 自动记录为官方<strong>实测</strong>并归档至此处。
        </div>`;

  return `
    ${toolbarHtml}
    ${summaryCardsHtml}
    <div class="aq-us-sec is-history-sec" data-aq-us-history-sec="1">
      ${sortedAcctCards.length > 0 ? '<div class="aq-us-tbl-top-resizer" data-aq-us-tbl-top-resizer="1" title="拖动调整上方账号卡片与历史列表高度比例，双击恢复默认"></div>' : ''}
      <div class="aq-us-sec-hdr">
        <span>周期历史记录</span>
        <span class="aq-us-sec-sub">共 ${records.length} 条</span>
      </div>
      ${tableBodyHtml}
    </div>
  `;
}

function renderUsageStatsTimeRangeTabHtml(us) {
  const data = us.usageData;
  const cur = us.currency;
  const isTokMetric = us.metric === 'tokens';
  const moneyOf = (cny, usd) => formatCompactMoney(cur === 'usd' ? usd : cny, cur);
  const altMoneyOf = (cny, usd) => formatCompactMoney(cur === 'usd' ? cny : usd, cur === 'usd' ? 'cny' : 'usd');

  const presets = [
    ['5h', '近 5h'],
    ['today', '今日'],
    ['7d', '近 7 天'],
    ['30d', '近 30 天'],
    ['all', '全部'],
    ['custom', '自定义'],
  ]
    .map(
      ([val, lbl]) =>
        `<button type="button" class="aq-us-pill${us.usagePreset === val ? ' is-active' : ''}" data-aq-us-preset="${val}">${lbl}</button>`
    )
    .join('');

  const customInputs =
    us.usagePreset === 'custom'
      ? `<input type="date" class="aq-us-date" data-aq-us-date-start="1" value="${escapeHtml(us.customStartDate)}" /><span>至</span><input type="date" class="aq-us-date" data-aq-us-date-end="1" value="${escapeHtml(us.customEndDate)}" />`
      : '';

  const metricPills = `
    <div class="aq-us-pills">
      <button type="button" class="aq-us-pill${!isTokMetric ? ' is-active' : ''}" data-aq-us-metric="cost">按金额</button>
      <button type="button" class="aq-us-pill${isTokMetric ? ' is-active' : ''}" data-aq-us-metric="tokens">按 Token</button>
    </div>
  `;

  const toolbarHtml = `
    <div class="aq-us-toolbar">
      <div class="aq-us-filter-group">
        <div class="aq-us-pills">${presets}</div>
        ${customInputs}
      </div>
      ${metricPills}
    </div>
  `;

  if (us.usageLoading && !data) {
    return `${toolbarHtml}<div class="aq-us-empty">正在汇总本机历史对话数据（首次扫描约需 2~3 秒，后续毫秒级缓存）…</div>`;
  }
  if (us.usageError) {
    return `${toolbarHtml}<div class="aq-us-empty">${escapeHtml(us.usageError)}</div>`;
  }
  if (!data || !data.summary) {
    return `${toolbarHtml}<div class="aq-us-empty">暂无统计数据</div>`;
  }

  const s = data.summary;
  const rateNote = data.exchangeRate?.rate ? `汇率 ${Number(data.exchangeRate.rate).toFixed(2)}` : '';
  const kpiHtml = `
    <div class="aq-us-grid-4">
      <div class="aq-us-card">
        <div class="aq-us-card-top"><span>总消耗金额</span><span>${escapeHtml(rateNote)}</span></div>
        <div class="aq-us-kpi-val">${escapeHtml(moneyOf(s.totalCny, s.totalUsd))}</div>
        <div class="aq-us-kpi-sub">折合 ${escapeHtml(altMoneyOf(s.totalCny, s.totalUsd))} · 跨全部账号</div>
      </div>
      <div class="aq-us-card">
        <div class="aq-us-card-top"><span>总 Token 消耗</span></div>
        <div class="aq-us-kpi-val">${escapeHtml(formatCompactTokensShort(s.totalTokens))}</div>
        <div class="aq-us-kpi-sub">输入 ${escapeHtml(formatCompactTokensShort(s.inputTokens))} · 输出 ${escapeHtml(formatCompactTokensShort(s.outputTokens))}</div>
      </div>
      <div class="aq-us-card">
        <div class="aq-us-card-top"><span>平均缓存命中率</span></div>
        <div class="aq-us-kpi-val">${(Number(s.cacheHitRate || 0) * 100).toFixed(1)}%</div>
        <div class="aq-us-kpi-sub">缓存读 ${escapeHtml(formatCompactTokensShort(s.cachedInputTokens))} · 新输入 ${escapeHtml(formatCompactTokensShort(s.uncachedInputTokens))}</div>
      </div>
      <div class="aq-us-card">
        <div class="aq-us-card-top"><span>活跃对话 / 轮次</span></div>
        <div class="aq-us-kpi-val">${s.conversations} / ${s.turns}</div>
        <div class="aq-us-kpi-sub">模型调用 ${s.calls} 次 · 共扫描 ${data.totalDbFiles || 0} 个会话库</div>
      </div>
    </div>
  `;

  const series = Array.isArray(data.series) ? data.series : [];
  const maxVal = series.reduce((m, b) => {
    const v = isTokMetric ? Number(b.totalTokens) || 0 : cur === 'usd' ? Number(b.usd) || 0 : Number(b.cny) || 0;
    return v > m ? v : m;
  }, 0);
  const labelStep = series.length > 18 ? Math.ceil(series.length / 8) : series.length > 10 ? 2 : 1;

  const chartHtml = `
    <div class="aq-us-sec">
      <div class="aq-us-sec-hdr">
        <span>时段消耗趋势（${isTokMetric ? 'Token' : cur === 'usd' ? '美元' : '人民币'}）</span>
        <span class="aq-us-sec-sub">峰值 ${escapeHtml(isTokMetric ? formatCompactTokensShort(maxVal) : formatCompactMoney(maxVal, cur))}</span>
      </div>
      <div class="aq-us-chart">
        ${
          series.length > 0
            ? `
              <div class="aq-us-bars">
                ${series
                  .map((b) => {
                    const v = isTokMetric
                      ? Number(b.totalTokens) || 0
                      : cur === 'usd'
                        ? Number(b.usd) || 0
                        : Number(b.cny) || 0;
                    const hPct = maxVal > 0 && v > 0 ? Math.max(4, Math.round((v / maxVal) * 100)) : 2;
                    const tip = `${b.label} · 金额 ${moneyOf(b.cny, b.usd)} · Token ${formatCompactTokensShort(b.totalTokens)} · ${b.calls} 次调用`;
                    return `<div class="aq-us-bar-col" title="${escapeHtml(tip)}"><div class="aq-us-bar-fill${v <= 0 ? ' is-zero' : ''}" style="height:${hPct}%"></div></div>`;
                  })
                  .join('')}
              </div>
              <div class="aq-us-axis">
                ${series
                  .map((b, idx) => {
                    const show = idx === 0 || idx === series.length - 1 || idx % labelStep === 0;
                    return `<span class="aq-us-axis-lbl">${show ? escapeHtml(b.label) : ''}</span>`;
                  })
                  .join('')}
              </div>
            `
            : '<div class="aq-us-empty">该时间段暂无消耗记录</div>'
        }
      </div>
    </div>
  `;

  const models = Array.isArray(data.byModel) ? data.byModel : [];
  const modelTableHtml = `
    <div class="aq-us-sec">
      <div class="aq-us-sec-hdr">
        <span>按模型消耗分布</span>
        <span class="aq-us-sec-sub">${models.length} 个模型</span>
      </div>
      ${
        models.length > 0
          ? `
            <div class="aq-us-table-wrap">
              <table class="aq-us-table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>占比</th>
                    <th class="is-num">金额</th>
                    <th class="is-num">总 Token</th>
                    <th class="is-num">缓存命中</th>
                    <th class="is-num">调用</th>
                  </tr>
                </thead>
                <tbody>
                  ${models
                    .map((m) => {
                      const share = Math.round(((isTokMetric ? m.shareTokens : m.shareUsd) || 0) * 100);
                      return `
                        <tr>
                          <td style="font-weight:550">${escapeHtml(m.label || m.model)}</td>
                          <td>
                            <span class="aq-us-share">
                              <span class="aq-us-share-track"><span class="aq-us-share-bar" style="width:${Math.max(2, share)}%"></span></span>
                              <span style="width:28px;text-align:right">${share}%</span>
                            </span>
                          </td>
                          <td class="is-num" style="font-weight:600">${m.priced === false ? '未定价' : escapeHtml(moneyOf(m.cny, m.usd))}</td>
                          <td class="is-num">${escapeHtml(formatCompactTokensShort(m.totalTokens))}</td>
                          <td class="is-num">${(Number(m.cacheHitRate || 0) * 100).toFixed(0)}%</td>
                          <td class="is-num">${m.calls}</td>
                        </tr>
                      `;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          `
          : '<div class="aq-us-empty">该时间段暂无模型调用记录</div>'
      }
    </div>
  `;

  return `${toolbarHtml}${kpiHtml}${chartHtml}${modelTableHtml}`;
}

function syncUsageStatsCardsLayout(overlay) {
  const grid = overlay?.querySelector?.('.aq-us-grid-cards');
  const body = overlay?.querySelector?.('.aq-us-body');
  if (!grid || !body) return;
  const cards = [...grid.querySelectorAll('.aq-us-acct-card')];
  if (cards.length === 0) return;
  const toolbarH = Math.round(overlay.querySelector('.aq-us-toolbar')?.getBoundingClientRect().height || 0);
  const bodyCS = getComputedStyle(body);
  const padY = (parseFloat(bodyCS.paddingTop) || 0) + (parseFloat(bodyCS.paddingBottom) || 0);
  const padX = (parseFloat(bodyCS.paddingLeft) || 0) + (parseFloat(bodyCS.paddingRight) || 0);
  const availW = Math.max(320, Math.round(body.clientWidth - padX));
  const bodyInnerH = Math.max(200, Math.round(body.clientHeight - padY));
  const maxManualCardsH = Math.max(168, bodyInnerH - toolbarH - 24 - 156);
  const maxAutoCardsH = Math.max(168, bodyInnerH - toolbarH - 24 - 255);
  const manualH = state.usageStats.historyCardsHeight;
  const availH = manualH > 0 ? Math.max(168, Math.min(maxManualCardsH, Math.round(manualH))) : maxAutoCardsH;
  const cardW = Math.min(418, availW);
  const gap = 10;
  const rowH = cards.reduce((m, c) => Math.max(m, Math.round(c.getBoundingClientRect().height || 0)), 164);
  const rowsFit = availH >= 3 * rowH + 2 * gap + 4 ? 3 : availH >= 2 * rowH + gap + 4 ? 2 : 1;
  const colsFit = Math.max(1, Math.floor((availW + gap) / (cardW + gap)));
  const cols = Math.max(colsFit, Math.ceil(cards.length / rowsFit));
  grid.style.gridTemplateColumns = `repeat(${cols}, ${cardW}px)`;
  if (manualH > 0) {
    grid.style.height = `${availH}px`;
    grid.style.maxHeight = `${availH}px`;
  } else {
    grid.style.height = '';
    grid.style.maxHeight = `${maxAutoCardsH}px`;
  }
}

export function renderUsageStatsModal() {
  const overlay = document.getElementById('aq-usage-stats-modal');
  if (!overlay || !state.usageStats.open) return;
  const prevBodyScroll = overlay.querySelector('.aq-us-body')?.scrollTop || 0;
  const prevCardsScrollX = overlay.querySelector('.aq-us-grid-cards')?.scrollLeft || 0;
  const prevCardsScrollY = overlay.querySelector('.aq-us-grid-cards')?.scrollTop || 0;
  const prevTableScroll = overlay.querySelector('[data-aq-us-history-wrap]')?.scrollTop || 0;
  const us = state.usageStats;
  const bodyHtml =
    us.tab === 'history' ? renderUsageStatsHistoryTabHtml(us) : renderUsageStatsTimeRangeTabHtml(us);
  const loading = us.tab === 'history' ? us.historyLoading : us.usageLoading;
  const dlgStyles = [];
  if (us.dialogWidth > 0) dlgStyles.push(`width:${Math.round(us.dialogWidth)}px`);
  if (us.dialogHeight > 0) {
    dlgStyles.push(`height:${Math.round(us.dialogHeight)}px`);
    dlgStyles.push(`max-height:${Math.max(320, window.innerHeight - 24)}px`);
  }
  if (us.dialogOffsetX || us.dialogOffsetY) {
    dlgStyles.push(`transform:translate3d(${Math.round(us.dialogOffsetX || 0)}px, ${Math.round(us.dialogOffsetY || 0)}px, 0)`);
  }
  const dlgStyleAttr = dlgStyles.length > 0 ? ` style="${dlgStyles.join(';')}"` : '';

  overlay.innerHTML = `
    <div class="aq-us-dialog"${dlgStyleAttr}>
      <div class="aq-us-hdr" title="按住可拖动弹窗位置，双击归位">
        <div class="aq-us-hdr-left">
          <span class="aq-us-title">额度与消耗统计</span>
          <div class="aq-us-tabs">
            <button type="button" class="aq-us-tab${us.tab === 'history' ? ' is-active' : ''}" data-aq-us-tab="history">账户历史额度</button>
            <button type="button" class="aq-us-tab${us.tab === 'usage' ? ' is-active' : ''}" data-aq-us-tab="usage">按时段总消耗</button>
          </div>
        </div>
        <div class="aq-us-hdr-right">
          <button type="button" class="aq-us-icon-btn" data-aq-us-currency="1" title="切换显示币种">${us.currency === 'usd' ? '$ 美元' : '¥ 人民币'}</button>
          <button type="button" class="aq-us-icon-btn" data-aq-us-refresh="1" title="刷新数据" ${loading ? 'disabled' : ''}>${loading ? '刷新中…' : '刷新'}</button>
          <button type="button" class="aq-us-icon-btn aq-us-close" data-aq-us-close="1" title="关闭" aria-label="关闭">×</button>
        </div>
      </div>
      <div class="aq-us-body">${bodyHtml}</div>
      <div class="aq-us-dlg-resizer is-n" data-aq-us-dlg-resize="n"></div>
      <div class="aq-us-dlg-resizer is-s" data-aq-us-dlg-resize="s"></div>
      <div class="aq-us-dlg-resizer is-w" data-aq-us-dlg-resize="w"></div>
      <div class="aq-us-dlg-resizer is-e" data-aq-us-dlg-resize="e"></div>
      <div class="aq-us-dlg-resizer is-nw" data-aq-us-dlg-resize="nw"></div>
      <div class="aq-us-dlg-resizer is-ne" data-aq-us-dlg-resize="ne"></div>
      <div class="aq-us-dlg-resizer is-sw" data-aq-us-dlg-resize="sw"></div>
      <div class="aq-us-dlg-resizer is-se" data-aq-us-dlg-resize="se"></div>
    </div>
  `;
  syncUsageStatsCardsLayout(overlay);
  const nextBody = overlay.querySelector('.aq-us-body');
  if (nextBody && prevBodyScroll > 0) nextBody.scrollTop = prevBodyScroll;
  const nextCards = overlay.querySelector('.aq-us-grid-cards');
  if (nextCards) {
    if (prevCardsScrollX > 0) nextCards.scrollLeft = prevCardsScrollX;
    if (prevCardsScrollY > 0) nextCards.scrollTop = prevCardsScrollY;
  }
  const nextWrap = overlay.querySelector('[data-aq-us-history-wrap]');
  if (nextWrap && prevTableScroll > 0) nextWrap.scrollTop = prevTableScroll;
}
