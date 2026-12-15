import {
  KEEP_ALIVE_COOLDOWN_MS,
  classifyQuotaGroupKeepAlive,
  contextLevelClass,
  evaluateQuotaPoolKeepAlive,
  extractQuotaBuckets,
  formatContextK,
  formatContextTokensPrecise,
  formatRemainingPercent,
  formatResetCountdownParts,
  isQuotaBucketUnstarted,
  matchQuotaGroup,
  orderQuotaBuckets,
  pickKeepAliveModelForGroup,
  quotaLevelClass,
  resolveComposerChipMode,
  resolveGeminiQuotaAvailability,
  resolveUserPlanLabel,
} from '../formatting.mjs';
import {
  QUOTA_COLOR_THEMES,
  classifyClientPoolKey,
  copyCompatReportToClipboard,
  cycleQuotaColorThemePref,
  dismissCurrentCompatAlert,
  getActiveCompatAlert,
  getLsCsrfToken,
  openKeySettingsModal,
  renderCompatBannerHtml,
  sanitizeClientQuotaColorTheme,
} from './compat-window-files.js';
import {
  QUOTA_FORCE_COOLDOWN_MS,
  QUOTA_TOOLTIP_DELAY_MS,
  bindTooltipTrigger,
  callDaemon,
  escapeHtml,
  isInstanceAlive,
  scheduleRender,
  state,
} from './runtime.js';
import {
  findNativeReduxStore,
  purgeHiddenKeepAliveFromRedux,
} from './sidebar-data.js';
import {
  ensureTooltipEl,
  extractCascadeId,
  isClaudeQuotaVisible,
  isWorkbenchUiReady,
  positionTooltipAbove,
  sendBatchKeepAliveAction,
  sendUpdateAction,
} from './ui-helpers.js';
import {
  bindOpenHistoryButtons,
  hideQuotaCapTooltip,
  openUsageStatsModal,
  renderOfficialQuotaMatrixHtml,
} from './usage-stats.js';

export function filterVisibleQuotaGroups(groups, { fallbackToAll = false } = {}) {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  if (isClaudeQuotaVisible()) return groups;
  const filtered = groups.filter((g) => classifyClientPoolKey(g) !== 'third_party');
  return fallbackToAll && filtered.length === 0 ? groups : filtered;
}

// ---- Quota Chip & Hover Panel ----

export function findComposerParts() {
  const box = document.getElementById('antigravity.agentSidePanelInputBox');
  if (!box) return null;
  const footer =
    box.querySelector('.agy-composer-footer') ||
    [...box.querySelectorAll('div.flex.w-full.items-center.justify-between')].find((r) =>
      r.querySelector('[data-testid="permissions-selector-trigger"], [data-testid="send-button"]')
    );
  if (!footer) return null;
  const turboBtn = footer.querySelector('[data-testid="permissions-selector-trigger"]');
  const rightGroup = turboBtn?.parentElement || footer.children[1] || null;
  const leftGroup = footer.children[0] || null;
  return { box, footer, leftGroup, rightGroup, turboBtn };
}

function detectSelectedModelLabel(leftGroup) {
  if (!leftGroup) return '';
  const explicit = leftGroup.querySelector('[data-testid="model-selector-trigger"]');
  if (explicit) {
    const aria = String(explicit.getAttribute('aria-label') || '');
    const m = aria.match(/current:\s*(.+)$/i);
    if (m && m[1]?.trim()) return m[1].trim();
    if (explicit.textContent?.trim()) return explicit.textContent.trim();
  }
  const btns = [...leftGroup.querySelectorAll('button')];
  for (let i = btns.length - 1; i >= 0; i--) {
    const aria = String(btns[i].getAttribute('aria-label') || '');
    if (/add context/i.test(aria)) continue;
    const m = aria.match(/current:\s*(.+)$/i);
    if (m && m[1]?.trim()) return m[1].trim();
    const text = String(btns[i].textContent || '').trim();
    if (text) return text;
  }
  return '';
}

export function getActiveContext() {
  const cid = extractCascadeId();
  const payload = state.turnsPayload;
  if (!cid || !payload || payload.cascadeId !== cid || !payload.latestContext) return null;
  const { usedTokens, maxTokens, instructionTokens, conversationTokens } = payload.latestContext;
  if (!(Number(usedTokens) > 0 && Number(maxTokens) > 0)) return null;
  const used = Number(usedTokens);
  const max = Number(maxTokens);
  const hasBreakdown =
    Number.isFinite(Number(instructionTokens)) &&
    Number.isFinite(Number(conversationTokens)) &&
    Number(instructionTokens) + Number(conversationTokens) > 0;
  return {
    usedTokens: used,
    maxTokens: max,
    freeTokens: Math.max(0, max - used),
    instructionTokens: hasBreakdown ? Math.max(0, Number(instructionTokens)) : null,
    conversationTokens: hasBreakdown ? Math.max(0, Number(conversationTokens)) : null,
  };
}

export function resolveActiveAccountEmail() {
  const fromProfile = String(state.userProfile?.email || '').trim();
  if (fromProfile) return fromProfile;
  const activeAcct = Array.isArray(state.accounts) ? state.accounts.find((a) => a?.active && a?.email) : null;
  if (activeAcct?.email) return String(activeAcct.email).trim();
  const fromKa = String(state.keepAliveState?.accountId || '').trim();
  if (fromKa && fromKa !== 'default') return fromKa;
  return '';
}

function buildKeepAliveToggleTitle(group, kaPlan, poolCfg, kaEnabled, kaRunning) {
  if (!kaPlan) return '';
  if (!kaEnabled) return '点击开启：周期重置满额后静默发一次轻请求开启倒计时';
  const pickedModel = pickKeepAliveModelForGroup(group, state.clientModelConfigs, poolCfg?.preferredModel || '');
  const modelNote = pickedModel?.label ? ` · ${pickedModel.label}` : '';
  const stateNote = kaRunning
    ? '唤醒中…'
    : poolCfg?.lastError
      ? poolCfg.lastError
      : !isQuotaBucketUnstarted(kaPlan.targetBucket, kaPlan.cadence, Date.now())
        ? kaPlan.cadence === 'weekly'
          ? '本周计时中'
          : '计时中'
        : '待触发';
  return `已开启自动唤醒（${stateNote}${modelNote}），点击关闭`;
}

export function syncQuotaTooltipKeepAliveInPlace() {
  const tt = document.getElementById('aq-quota-tooltip');
  if (!tt || tt.getAttribute('data-visible') !== '1') return;
  const btns = tt.querySelectorAll('[data-aq-ka-toggle]');
  if (!btns.length) return;
  const groups = Array.isArray(state.quotaData?.groups) ? state.quotaData.groups : [];
  const byPoolKey = new Map();
  for (let i = 0; i < groups.length; i++) {
    const kaPlan = classifyQuotaGroupKeepAlive(groups[i]);
    if (kaPlan?.poolKey) byPoolKey.set(kaPlan.poolKey, { group: groups[i], plan: kaPlan });
  }
  let changed = false;
  for (let i = 0; i < btns.length; i++) {
    const btn = btns[i];
    const poolKey = btn.getAttribute('data-aq-ka-toggle') || '';
    if (!poolKey) continue;
    const poolCfg = state.keepAliveState?.pools?.[poolKey] || null;
    const kaEnabled = Boolean(poolCfg?.enabled);
    const kaRunning = Boolean(state.keepAliveRunningPools.has(poolKey) || poolCfg?.inFlight);
    if (btn.classList.contains('is-on') !== kaEnabled) {
      btn.classList.toggle('is-on', kaEnabled);
      changed = true;
    }
    if (btn.classList.contains('is-running') !== kaRunning) {
      btn.classList.toggle('is-running', kaRunning);
      changed = true;
    }
    const nextPressed = kaEnabled ? 'true' : 'false';
    if (btn.getAttribute('aria-pressed') !== nextPressed) {
      btn.setAttribute('aria-pressed', nextPressed);
      changed = true;
    }
    const info = byPoolKey.get(poolKey);
    if (info) {
      const nextTitle = buildKeepAliveToggleTitle(info.group, info.plan, poolCfg, kaEnabled, kaRunning);
      if (btn.getAttribute('title') !== nextTitle) {
        btn.setAttribute('title', nextTitle);
        changed = true;
      }
    }
  }
  if (changed) {
    tt.__aqLastHtml = '';
  }
}

function clampRatio(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function renderRingArcGroup({ r, strokeWidth, ratio, colorClass, minVisible = false }) {
  const c = 2 * Math.PI * r;
  const raw = clampRatio(ratio);
  const effective = minVisible && raw > 0 && raw < 0.04 ? 0.04 : raw;
  const filled = (effective * c).toFixed(2);
  const circ = c.toFixed(2);
  const track = `<circle class="${colorClass || ''}" cx="9" cy="9" r="${r}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" opacity="0.22" />`;
  const arc =
    effective > 0
      ? `<circle class="${colorClass || ''}" cx="9" cy="9" r="${r}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-dasharray="${filled} ${circ}" transform="rotate(-90 9 9)" />`
      : '';
  return `${track}${arc}`;
}

function buildProgressRingSvg(rings) {
  const list = Array.isArray(rings) ? rings.filter(Boolean) : [];
  const inner =
    list.length >= 2
      ? [
          renderRingArcGroup({ r: 6.8, strokeWidth: 2.0, ...list[0] }),
          renderRingArcGroup({ r: 3.7, strokeWidth: 1.9, ...list[1] }),
        ].join('')
      : renderRingArcGroup({ r: 6.2, strokeWidth: 2.1, ...(list[0] || { ratio: 0, colorClass: 'aq-lvl-muted' }) });
  return `<svg class="aq-chip-ring" viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">${inner}</svg>`;
}

function computeComposerChipMode(parts) {
  const footer = parts?.footer;
  if (!footer) return 'pill';
  const footerWidth = footer.clientWidth || footer.getBoundingClientRect?.().width || 0;
  if (footerWidth <= 0) return 'pill';
  let nativeRightWidth = 0;
  const rightGroup = parts.rightGroup;
  if (rightGroup) {
    const children = rightGroup.children || [];
    let nativeCount = 0;
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (ch.id === 'aq-context-chip' || ch.id === 'aq-quota-chip') continue;
      const w = ch.getBoundingClientRect?.().width || 0;
      if (w > 0) {
        nativeRightWidth += w;
        nativeCount += 1;
      }
    }
    if (nativeCount > 1) nativeRightWidth += (nativeCount - 1) * 2;
  }
  return resolveComposerChipMode({
    footerWidth,
    nativeRightWidth,
    hasContextChip: Boolean(extractCascadeId()),
  });
}

function renderContextChipContent(chipMode = 'pill') {
  const ctxChip = document.getElementById('aq-context-chip');
  if (!ctxChip) return;
  const cid = extractCascadeId();
  if (!cid || chipMode === 'single') {
    if (ctxChip.style.display !== 'none') ctxChip.style.display = 'none';
    refreshContextTooltipIfVisible();
    return;
  }
  if (ctxChip.style.display !== 'inline-flex') ctxChip.style.display = 'inline-flex';
  if (ctxChip.getAttribute('data-mode') !== 'ring') {
    ctxChip.setAttribute('data-mode', 'ring');
  }
  const ctx = getActiveContext();
  const nextHtml = buildProgressRingSvg([
    ctx
      ? {
          ratio: ctx.usedTokens / ctx.maxTokens,
          colorClass: contextLevelClass(ctx.usedTokens, ctx.maxTokens),
          minVisible: true,
        }
      : { ratio: 0, colorClass: 'aq-lvl-muted' },
  ]);
  if (ctxChip.__aqLastHtml !== nextHtml) {
    ctxChip.__aqLastHtml = nextHtml;
    ctxChip.innerHTML = nextHtml;
  }
  refreshContextTooltipIfVisible();
}

export function renderQuotaChipContent(partsArg = null) {
  const parts = partsArg || findComposerParts();
  const chipMode = computeComposerChipMode(parts);
  renderContextChipContent(chipMode);
  const chip = document.getElementById('aq-quota-chip');
  if (!chip) return;
  const nextModeAttr = chipMode === 'single' ? 'single' : chipMode === 'rings' ? 'ring' : 'pill';
  if (chip.getAttribute('data-mode') !== nextModeAttr) {
    chip.setAttribute('data-mode', nextModeAttr);
  }
  const loadVal = state.quotaFetching ? '1' : '0';
  if (chip.getAttribute('data-loading') !== loadVal) {
    chip.setAttribute('data-loading', loadVal);
  }

  const modelLabel = detectSelectedModelLabel(parts?.leftGroup);
  if (modelLabel) state.selectedModelLabel = modelLabel;

  const u = state.updateInfo;
  const hasUpdateDot = Boolean(
    u &&
      (u.available === true ||
        (Boolean(u.latestVersion) && ['available', 'downloading', 'ready', 'installing'].includes(u.status)))
  );
  const activeCompatAlert = getActiveCompatAlert();
  const updateDotHtml = activeCompatAlert
    ? `<span class="aq-compat-dot" title="${escapeHtml(activeCompatAlert.summaryTitle)}"></span>`
    : hasUpdateDot
      ? `<span class="aq-update-dot" title="${escapeHtml(`发现新版本 v${u.latestVersion}`)}"></span>`
      : '';

  const groups = filterVisibleQuotaGroups(state.quotaData?.groups || [], { fallbackToAll: true });
  const activeGroup = groups.length > 0 ? matchQuotaGroup(groups, state.selectedModelLabel) : null;
  const { fiveHour, weekly } = activeGroup ? extractQuotaBuckets(activeGroup) : { fiveHour: null, weekly: null };
  const weeklyDepleted = Boolean(weekly && Number(weekly.remainingFraction) < 0.015);
  const ctx = getActiveContext();

  let nextHtml;
  if (nextModeAttr === 'pill') {
    if (groups.length === 0) {
      nextHtml =
        (state.quotaError ? '<span class="aq-lvl-muted">--</span>' : '<span class="aq-lvl-muted">…</span>') +
        updateDotHtml;
    } else {
      const quotaParts = [];
      if (fiveHour && !weeklyDepleted) {
        quotaParts.push(
          `<span class="${quotaLevelClass(fiveHour.remainingFraction)}">${formatRemainingPercent(fiveHour.remainingFraction)}</span>`
        );
      }
      if (weekly) {
        quotaParts.push(
          `<span class="${quotaLevelClass(weekly.remainingFraction)}">${formatRemainingPercent(weekly.remainingFraction)}</span>`
        );
      }
      if (quotaParts.length === 0) {
        quotaParts.push('<span class="aq-lvl-muted">--</span>');
      }
      nextHtml = quotaParts.join('<span class="aq-chip-sep">·</span>') + updateDotHtml;
    }
  } else {
    const toQuotaRing = (b) =>
      b
        ? {
            ratio: b.remainingFraction,
            colorClass: quotaLevelClass(b.remainingFraction),
            minVisible: true,
          }
        : null;
    const primaryRing = toQuotaRing((!weeklyDepleted && fiveHour) || weekly);
    if (nextModeAttr === 'single' && ctx) {
      const ctxRing = {
        ratio: ctx.usedTokens / ctx.maxTokens,
        colorClass: contextLevelClass(ctx.usedTokens, ctx.maxTokens),
        minVisible: true,
      };
      nextHtml = buildProgressRingSvg(primaryRing ? [ctxRing, primaryRing] : [ctxRing]) + updateDotHtml;
    } else {
      nextHtml = buildProgressRingSvg(primaryRing ? [primaryRing] : []) + updateDotHtml;
    }
  }
  if (chip.__aqLastHtml !== nextHtml) {
    chip.__aqLastHtml = nextHtml;
    chip.innerHTML = nextHtml;
  }
}

/**
 * 纯展示层桶列表整理：当周额度已耗尽（未过期且 < 1.5%）时只保留周 0% 行，隐藏残余 5h 桶；不影响唤醒与统计逻辑。
 */
function orderDisplayQuotaBuckets(rawBuckets, { markExpired = false, nowMs = Date.now() } = {}) {
  const ordered = orderQuotaBuckets(rawBuckets);
  const { fiveHour, weekly } = extractQuotaBuckets({ buckets: ordered });
  if (!fiveHour || !weekly) return ordered;
  const wkResetTs = Date.parse(String(weekly.resetTime || '').trim());
  const wkExpired = markExpired && Number.isFinite(wkResetTs) && wkResetTs <= nowMs;
  const wkFrac = Number(weekly.remainingFraction);
  if (!wkExpired && Number.isFinite(wkFrac) && wkFrac < 0.015) {
    return ordered.filter((b) => b !== fiveHour);
  }
  return ordered;
}

function renderQuotaBucketRow(b, { markExpired = false, nowMs = Date.now() } = {}) {
  const pct = formatRemainingPercent(b.remainingFraction);
  const lvl = quotaLevelClass(b.remainingFraction);
  const win = String(b.window || '').toLowerCase();
  const label =
    win === '5h'
      ? '5h'
      : win === 'weekly'
        ? '周'
        : escapeHtml(b.displayName || b.bucketId || '配额');
  const resetTs = Date.parse(b.resetTime || '');
  if (markExpired && Number.isFinite(resetTs) && resetTs <= nowMs) {
    const origNote = Number(b.remainingFraction) < 0.995 ? `原 ${pct}` : '';
    return `
      <div class="aq-qp-bkt-row">
        <span class="aq-qp-bkt-win">${label}</span>
        <span class="aq-qp-bkt-val">
          <span class="aq-qp-bkt-pct is-reset">已重置</span>
          ${origNote ? `<span class="aq-qp-bkt-sep">·</span><span class="aq-qp-bkt-reset">${escapeHtml(origNote)}</span>` : ''}
        </span>
      </div>
    `;
  }
  const toneCls =
    lvl === 'aq-lvl-crit'
      ? ' is-crit'
      : lvl === 'aq-lvl-warn'
        ? ' is-warn'
        : lvl === 'aq-lvl-muted'
          ? ' is-muted'
          : '';
  const reset = formatResetCountdownParts(b.resetTime, nowMs, { includeDate: true });
  const useGrid = Boolean(reset.countdown && reset.targetStr);
  return `
    <div class="aq-qp-bkt-row">
      <span class="aq-qp-bkt-win">${label}</span>
      <span class="aq-qp-bkt-val${useGrid ? ' is-grid' : ''}">
        <span class="aq-qp-bkt-pct${toneCls}">${pct}</span>
        ${
          useGrid
            ? `<span class="aq-qp-bkt-sep">·</span><span class="aq-qp-bkt-dur">${escapeHtml(reset.countdown)}</span><span class="aq-qp-bkt-date">(${escapeHtml(reset.targetStr)})</span>`
            : reset.text
              ? `<span class="aq-qp-bkt-sep">·</span><span class="aq-qp-bkt-reset">${escapeHtml(reset.text)}</span>`
              : ''
        }
      </span>
    </div>
  `;
}

export function showQuotaTooltip(chipEl) {
  if (state.quotaTooltipShowTimer) {
    clearTimeout(state.quotaTooltipShowTimer);
    state.quotaTooltipShowTimer = null;
  }
  if (state.quotaTooltipHideTimer) {
    clearTimeout(state.quotaTooltipHideTimer);
    state.quotaTooltipHideTimer = null;
  }
  state.quotaTooltipAnchor = chipEl;
  const tt = ensureTooltipEl('aq-quota-tooltip');
  const groups = filterVisibleQuotaGroups(state.quotaData?.groups || []);
  const activeGroup = matchQuotaGroup(groups, state.selectedModelLabel);
  const ctx = getActiveContext();
  const ctxSectionHtml = ctx
    ? (() => {
        const pct = Math.min(100, Math.max(0, Math.round((ctx.usedTokens / ctx.maxTokens) * 100)));
        const lvl = contextLevelClass(ctx.usedTokens, ctx.maxTokens);
        return `
          <div class="aq-qp-ctx">
            <span class="aq-qp-ctx-lbl">上下文窗口</span>
            <span class="aq-qp-ctx-val">${formatContextK(ctx.usedTokens)} / ${formatContextK(ctx.maxTokens)} · <span class="aq-qp-ctx-pct ${lvl}">${pct}%</span></span>
          </div>
        `;
      })()
    : '';

  const curEmail = resolveActiveAccountEmail();
  const curPlanName = state.userProfile?.planName || '';
  const accountsSupported = state.accountsSupported !== false;
  const unsupportedReason = state.accountsUnsupportedReason || '当前系统暂不支持账号快照与一键切换';
  const closeSvg =
    '<svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3.2 3.2l5.6 5.6M8.8 3.2l-5.6 5.6"/></svg>';
  const acctList = Array.isArray(state.accounts) ? state.accounts : [];
  const canDragAcct = accountsSupported && acctList.length > 1 && !state.accountsBusy;
  const nowMs = Date.now();
  const agg5h = [];
  const aggWeekly = [];
  const acctRows = accountsSupported
    ? acctList
        .map((acct) => {
          const isCur = Boolean(acct.active || (curEmail && acct.email?.toLowerCase() === curEmail.toLowerCase()));
          const planLabel = (isCur && state.userProfile?.planName) || acct.planName || '';
          const gemQuotaSource = isCur && state.quotaData?.groups?.length ? state.quotaData : acct.quotaSnapshot;
          const gemStatus = resolveGeminiQuotaAvailability(gemQuotaSource, { isCurrent: isCur, nowMs });
          const wkFrac = Number.isFinite(gemStatus.weeklyFrac) ? gemStatus.weeklyFrac : null;
          const wkDepleted = wkFrac !== null && wkFrac < 0.015;
          if (Number.isFinite(gemStatus.fiveHourFrac)) {
            const eff5h = wkDepleted ? 0 : gemStatus.fiveHourFrac;
            agg5h.push({
              email: acct.email || '',
              frac: eff5h,
              clampedByWeekly: wkDepleted && gemStatus.fiveHourFrac >= 0.015,
            });
          }
          if (wkFrac !== null) {
            aggWeekly.push({ email: acct.email || '', frac: wkFrac });
          }
          const confirming = state.pendingSwitchConfirmId === acct.id;
          const switchBtn = isCur
            ? '<span class="aq-q-active-tag">当前</span>'
            : `<button type="button" class="aq-q-btn${confirming ? ' aq-q-btn-warn' : ''}" data-aq-acct-switch="${escapeHtml(acct.id)}" title="${confirming ? '再次点击确认重启并切换账号' : '切换至此账号'}" ${state.accountsBusy ? 'disabled' : ''}>${confirming ? '确认重启' : '切换'}</button>`;
          const authWarn = acct.authWarning?.reason ? acct.authWarning : null;
          const authWarnHtml = authWarn
            ? `<span class="aq-q-acct-auth-pill" title="${escapeHtml(`最近登录校验未通过：${authWarn.reason}（一键唤醒将自动跳过，仍可手动切换重试）`)}">需验证</span>`
            : '';
          const unstartedTitle = '刷新倒计时未开始（需使用一次才会开始计时）';
          const dotTone = gemStatus.dotTone || (gemStatus.state === 'depleted' ? 'crit' : gemStatus.state === 'available' ? 'ok' : 'unknown');
          const badges = Array.isArray(gemStatus.bucketBadges) ? gemStatus.bucketBadges : [];
          let subInnerHtml;
          if (badges.length > 0) {
            const pctHtml = badges
              .map((b) => {
                const toneCls = b.tone === 'crit' ? ' is-crit' : b.tone === 'warn' ? ' is-warn' : '';
                return `<span class="aq-q-acct-pct${toneCls}">${escapeHtml(b.text)}</span>`;
              })
              .join('<span class="aq-q-acct-sep">·</span>');
            const timeHtml = gemStatus.timeText
              ? `<span class="aq-q-acct-sep">·</span><span>${escapeHtml(gemStatus.timeText)}</span>`
              : '';
            const unstartedHtml = gemStatus.unstarted
              ? `<span class="aq-q-acct-unstarted-pill" data-aq-acct-unstarted="1" title="${unstartedTitle}" aria-label="${unstartedTitle}">待激活</span>`
              : '';
            subInnerHtml = `<span class="aq-q-acct-sub-text">${pctHtml}${timeHtml}</span>${unstartedHtml}${authWarnHtml}`;
          } else {
            const subText = gemStatus.countdownText || gemStatus.label;
            subInnerHtml = `<span class="aq-q-acct-sub-text">${escapeHtml(subText)}</span>${authWarnHtml}`;
          }
          return `
            <div class="aq-q-acct-row${isCur ? ' is-current' : ''}${canDragAcct ? ' is-draggable' : ''}" data-aq-acct-id="${escapeHtml(acct.id)}">
              <div class="aq-q-acct-info">
                <span class="aq-q-acct-gem is-${escapeHtml(dotTone)}" data-aq-acct-gem="${escapeHtml(gemStatus.state)}" aria-label="${escapeHtml(gemStatus.label)}"></span>
                <div class="aq-q-acct-meta">
                  <span class="aq-q-acct-email" title="${escapeHtml(acct.email)}">${escapeHtml(acct.email)}</span>
                  <span class="aq-q-acct-sub is-${escapeHtml(gemStatus.state)}">${subInnerHtml}</span>
                </div>
              </div>
              <div class="aq-q-acct-right">
                ${planLabel ? `<span class="aq-q-acct-plan">${escapeHtml(planLabel)}</span>` : ''}
                ${switchBtn}
                <button type="button" class="aq-q-btn-del" data-aq-acct-del="${escapeHtml(acct.id)}" title="删除快照" aria-label="删除快照" ${state.accountsBusy ? 'disabled' : ''}>${closeSvg}</button>
              </div>
            </div>
          `;
        })
        .join('')
    : '';
  const batchFinishNote =
    !state.accountsError &&
    state.batchKeepAlive?.visible &&
    !state.batchKeepAlive?.active &&
    (state.batchKeepAlive.phase === 'done' || state.batchKeepAlive.phase === 'failed')
      ? state.batchKeepAlive.statusText || ''
      : '';
  const statusHtml = !accountsSupported
    ? ''
    : state.accountsError
      ? `<div class="aq-q-acct-err">${escapeHtml(state.accountsError)}</div>`
      : batchFinishNote
        ? `<div class="${state.batchKeepAlive.phase === 'failed' ? 'aq-q-acct-err' : 'aq-q-acct-note is-success'}">${escapeHtml(batchFinishNote)}</div>`
        : state.accountsStatus
          ? `<div class="aq-q-acct-note">${escapeHtml(state.accountsStatus)}</div>`
          : '';
  const accountsBodyHtml = !accountsSupported
    ? `<div class="aq-q-acct-note">${escapeHtml(unsupportedReason)}</div>`
    : acctRows
      ? `<div class="aq-q-acct-list">${acctRows}</div>`
      : '<div class="aq-q-acct-note">暂无已保存快照，登录后会自动保存</div>';
  const addConfirming = state.pendingSwitchConfirmId === '__add__';
  const batchActive = Boolean(state.batchKeepAlive?.active);
  const batchConfirming = Boolean(!batchActive && state.pendingBatchConfirm);
  const batchEligibleCount = Number(state.batchSummary?.eligibleCount || 0);
  const batchBtnDisabled = !accountsSupported || (!batchActive && (state.accountsBusy || batchEligibleCount <= 0));
  const batchBtnLabel = batchActive
    ? '停止唤醒'
    : batchConfirming
      ? `确认唤醒 (${batchEligibleCount})`
      : '一键唤醒';
  const batchBtnTitle = batchActive
    ? '点击立即停止批量切换唤醒，保留在当前账号'
    : batchEligibleCount > 0
      ? String(state.batchSummary?.note || '依次切换全部已订阅账号唤醒已开启开关的模型池')
      : String(state.batchSummary?.note || '暂无可唤醒的已订阅账号');
  let totalQuotaHtml = '';
  if (accountsSupported && (agg5h.length > 0 || aggWeekly.length > 0)) {
    const avg5h = agg5h.length > 0 ? agg5h.reduce((s, x) => s + x.frac, 0) / agg5h.length : null;
    const avgWk = aggWeekly.length > 0 ? aggWeekly.reduce((s, x) => s + x.frac, 0) / aggWeekly.length : null;
    const toneClsOf = (f) => {
      const lvl = quotaLevelClass(f);
      return lvl === 'aq-lvl-crit' ? ' is-crit' : lvl === 'aq-lvl-warn' ? ' is-warn' : '';
    };
    const shortName = (em) => {
      const s = String(em || '').trim();
      const at = s.indexOf('@');
      return at > 0 ? s.slice(0, at) : s || '账号';
    };
    const partsHtml = [];
    const tipLines = [];
    const acctCount = Math.max(agg5h.length, aggWeekly.length);
    tipLines.push(
      `${acctCount} 个账号 Gemini 总体剩余（${avg5h !== null && avgWk !== null ? '5h · 周' : avg5h !== null ? '5h' : '周'}）`
    );
    if (avg5h !== null) {
      partsHtml.push(
        `<span class="aq-q-acct-pct${toneClsOf(avg5h)}">${escapeHtml(formatRemainingPercent(avg5h))}</span>`
      );
      const detail5h = agg5h
        .map((x) => `${shortName(x.email)} ${formatRemainingPercent(x.frac)}${x.clampedByWeekly ? '(周耗尽)' : ''}`)
        .join(' / ');
      tipLines.push(`5h 总体：${formatRemainingPercent(avg5h)}（${detail5h}）`);
    }
    if (avgWk !== null) {
      partsHtml.push(
        `<span class="aq-q-acct-pct${toneClsOf(avgWk)}">${escapeHtml(formatRemainingPercent(avgWk))}</span>`
      );
      const detailWk = aggWeekly
        .map((x) => `${shortName(x.email)} ${formatRemainingPercent(x.frac)}`)
        .join(' / ');
      tipLines.push(`周总体：${formatRemainingPercent(avgWk)}（${detailWk}）`);
    }
    totalQuotaHtml = `<span class="aq-q-acct-hdr-div" aria-hidden="true"></span><span class="aq-q-acct-total" data-aq-acct-total="1" title="${escapeHtml(tipLines.join('\n'))}">${partsHtml.join('<span class="aq-q-acct-sep">·</span>')}</span>`;
  }
  const disabledTipAttr = !accountsSupported ? ` title="${escapeHtml(unsupportedReason)}"` : '';
  const accountsHtml = `
    <div class="aq-q-accounts">
      <div class="aq-q-acct-hdr">
        <span class="aq-q-acct-hdr-left">
          <span>账号切换</span>
          ${totalQuotaHtml}
        </span>
        <div class="aq-q-acct-hdr-actions">
          <button type="button" class="aq-qp-add-btn${batchActive || batchConfirming ? ' is-warn' : ''}" data-aq-batch-wake="1" title="${escapeHtml(batchBtnTitle)}" ${batchBtnDisabled ? 'disabled' : ''}>${batchBtnLabel}</button>
          <button type="button" class="aq-qp-add-btn${addConfirming ? ' is-warn' : ''}" data-aq-acct-add="1" ${!accountsSupported || state.accountsBusy ? 'disabled' : ''}${disabledTipAttr}>${addConfirming ? '确认重启' : '+ 登录新号'}</button>
        </div>
      </div>
      ${accountsBodyHtml}
      ${statusHtml}
    </div>
  `;

  const upd = state.updateInfo || {};
  const curVer = upd.currentVersion
    ? `v${escapeHtml(upd.currentVersion)}${upd.mode === 'dev' ? '.dev' : ''}`
    : '';
  const updAvailable = Boolean(
    upd.available === true ||
      (upd.latestVersion && ['available', 'downloading', 'ready', 'installing'].includes(upd.status))
  );
  const updInstalling = upd.status === 'installing';
  const updDownloading = upd.status === 'downloading';
  const updOpening = Boolean(state.updateOpening || upd.opening);
  const pctText =
    updDownloading && Number(upd.total) > 0
      ? ` ${Math.min(100, Math.round((Number(upd.received || 0) / Number(upd.total)) * 100))}%`
      : '';

  let versionLabel = curVer;
  if (updInstalling) {
    versionLabel = '正在原地替换注入器并重新注入…';
  } else if (updOpening) {
    versionLabel = updDownloading ? `正在下载更新${pctText}…` : '正在检查更新…';
  } else if (updAvailable && upd.latestVersion) {
    versionLabel = `${curVer ? `${curVer} → ` : ''}v${escapeHtml(upd.latestVersion)}`;
  }

  const versionControlHtml =
    upd.enabled !== false
      ? `<button type="button" class="aq-update-open${updAvailable || updInstalling ? '' : ' aq-panel-version-text'}" data-aq-update-open="1" ${updOpening || updInstalling ? 'disabled aria-busy="true"' : ''}>${versionLabel}</button>`
      : `<span class="aq-panel-version-text">${versionLabel}</span>`;

  const settingsBtnHtml = '<button type="button" class="aq-key-settings-btn" data-aq-key-settings-open="1" title="注入器设置" aria-label="注入器设置"><svg class="aq-key-settings-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M13.2 8a5.2 5.2 0 0 0-.08-.88l1.42-1.1-1.35-2.34-1.72.66a5.2 5.2 0 0 0-1.52-.88L9.68 1.6H6.32l-.27 1.86c-.55.21-1.06.51-1.52.88l-1.72-.66L1.46 6.02l1.42 1.1a5.3 5.3 0 0 0 0 1.76l-1.42 1.1 1.35 2.34 1.72-.66c.46.37.97.67 1.52.88l.27 1.86h3.36l.27-1.86c.55-.21 1.06-.51 1.52-.88l1.72.66 1.35-2.34-1.42-1.1c.05-.29.08-.58.08-.88Z"/></svg></button>';
  const usageStatsBtnHtml = '<button type="button" class="aq-key-settings-btn" data-aq-usage-stats-open="1" title="额度统计与历史" aria-label="额度统计与历史"><svg class="aq-key-settings-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13V8.5M8 13V3.5M13 13V6.5"/></svg></button>';
  const curThemeObj = QUOTA_COLOR_THEMES.find((t) => t.id === sanitizeClientQuotaColorTheme(state.quotaColorTheme)) || QUOTA_COLOR_THEMES[0];
  const themeCycleBtnHtml = `<button type="button" class="aq-key-settings-btn aq-theme-cycle-btn" data-aq-quota-theme-cycle="1" title="${escapeHtml(`一键切换配色（当前：${curThemeObj.label}）`)}" aria-label="一键循环切换配色"><span class="aq-theme-cycle-dots" aria-hidden="true"><span class="aq-qt-dot is-ok"></span><span class="aq-qt-dot is-warn"></span><span class="aq-qt-dot is-crit"></span></span></button>`;

  const updateHtml = `
    <div class="aq-q-update">
      <span class="aq-q-foot-left">${settingsBtnHtml}${usageStatsBtnHtml}${themeCycleBtnHtml}</span>
      ${upd.currentVersion ? versionControlHtml : ''}
      ${upd.error ? `<div class="aq-update-error" role="alert">${escapeHtml(upd.error)}</div>` : ''}
    </div>
  `;

  const planBadgeHtml = curPlanName ? `<span class="aq-qp-badge">${escapeHtml(curPlanName)}</span>` : '';
  const compatBannerHtml = renderCompatBannerHtml();

  let nextHtml;
  if (groups.length === 0) {
    nextHtml = `
      ${compatBannerHtml}
      <div class="aq-qp-hdr">
        <span class="aq-qp-title-wrap">
          <span class="aq-qp-title">模型配额</span>
          ${planBadgeHtml}
        </span>
        <span class="aq-qp-status">${state.quotaError ? escapeHtml(state.quotaError) : '加载中…'}</span>
      </div>
      ${ctxSectionHtml}
      ${accountsHtml}
      ${updateHtml}
    `;
  } else {
    const blocks = groups.map((g) => {
      const isMatched = Boolean(activeGroup && g.displayName === activeGroup.displayName);
      const buckets = orderDisplayQuotaBuckets(g.buckets, { nowMs });
      const kaPlan = classifyQuotaGroupKeepAlive(g);
      const poolKey = kaPlan?.poolKey || '';
      const poolCfg = poolKey ? state.keepAliveState?.pools?.[poolKey] || null : null;
      const kaEnabled = Boolean(poolCfg?.enabled);
      const kaRunning = Boolean(poolKey && (state.keepAliveRunningPools.has(poolKey) || poolCfg?.inFlight));
      const bucketHtml = buckets.map((b) => renderQuotaBucketRow(b, { nowMs })).join('');

      const kaTitle = buildKeepAliveToggleTitle(g, kaPlan, poolCfg, kaEnabled, kaRunning);
      const kaToggleHtml = kaPlan
        ? `<button type="button" class="aq-qp-ka-switch ${kaEnabled ? 'is-on' : ''}${kaRunning ? ' is-running' : ''}" data-aq-ka-toggle="${escapeHtml(poolKey)}" aria-pressed="${kaEnabled ? 'true' : 'false'}" title="${escapeHtml(kaTitle)}"><span class="aq-qp-ka-lbl">${escapeHtml(kaPlan.cadenceLabel)}</span><span class="aq-qp-ka-track" aria-hidden="true"><span class="aq-qp-ka-thumb"></span></span></button>`
        : '';

      return `
        <div class="aq-qp-card${isMatched ? ' is-active' : ''}">
          <div class="aq-qp-card-hdr">
            <span class="aq-qp-card-title">
              <span>${escapeHtml(g.displayName || '模型分组')}</span>
              ${isMatched ? '<span class="aq-qp-active-dot" title="当前选中模型分组"></span>' : ''}
            </span>
            ${kaToggleHtml}
          </div>
          <div class="aq-qp-buckets">${bucketHtml || '<div class="aq-qp-status">暂无配额</div>'}</div>
        </div>
      `;
    });

    const headerStatusHtml = state.quotaError
      ? `<span class="aq-qp-status">${escapeHtml(state.quotaError)}</span>`
      : '';
    const capMatrixHtml = renderOfficialQuotaMatrixHtml(groups, curEmail);

    nextHtml = `
      ${compatBannerHtml}
      <div class="aq-qp-hdr">
        <span class="aq-qp-title-wrap">
          <span class="aq-qp-title">模型配额</span>
          ${planBadgeHtml}
        </span>
        ${headerStatusHtml}
      </div>
      ${ctxSectionHtml}
      <div class="aq-qp-groups">${blocks.join('')}</div>
      ${capMatrixHtml}
      ${accountsHtml}
      ${updateHtml}
    `;
  }

  if (tt.__aqLastHtml !== nextHtml) {
    tt.__aqLastHtml = nextHtml;
    tt.innerHTML = nextHtml;
    bindQuotaTooltipActions(tt);
  }
  positionTooltipAbove(tt, chipEl.getBoundingClientRect());
  tt.setAttribute('data-visible', '1');
}

export function buildCurrentQuotaSnapshot() {
  const rawGroups = state.quotaData?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;
  const groups = [];
  for (let i = 0; i < rawGroups.length; i++) {
    const g = rawGroups[i];
    if (!g || typeof g !== 'object') continue;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets = [];
    for (let j = 0; j < rawBuckets.length; j++) {
      const b = rawBuckets[j];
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
    const displayName = String(g.displayName || '').trim();
    if (displayName || buckets.length > 0) {
      groups.push({ displayName: displayName || '模型分组', buckets });
    }
  }
  if (groups.length === 0) return null;
  return {
    updatedAt: new Date(state.quotaFetchedAt || Date.now()).toISOString(),
    groups,
  };
}

export function syncCurrentAccountQuotaSnapshot() {
  const email = String(state.userProfile?.email || '').trim().toLowerCase();
  const snap = buildCurrentQuotaSnapshot();
  if (!snap) return;
  const sig = `${email}|${JSON.stringify(snap.groups)}`;
  if (sig === state.lastSyncedQuotaSnapSig) return;
  state.lastSyncedQuotaSnapSig = sig;
  sendAccountAction({
    type: 'sync-quota',
    quota: snap,
    rawQuota: state.quotaData,
    fetchedAt: state.quotaFetchedAt || Date.now(),
  });
}

export function sendAccountAction(payload) {
  const type = String(payload?.type || '');
  const shouldAttachQuota =
    !payload?.quota &&
    (type === 'save' || type === 'switch' || type === 'add-account' || type === 'prepare-add');
  const quota = shouldAttachQuota ? buildCurrentQuotaSnapshot() : payload?.quota || null;
  callDaemon('accounts', {
    ...payload,
    ...(quota ? { quota } : {}),
    profile: state.userProfile,
  });
}

export function sendKeepAliveAction(payload) {
  callDaemon('keepAlive', {
    ...(payload || {}),
    accountEmail: resolveActiveAccountEmail(),
  });
}

function claimKeepAliveFromDaemon({ poolKey, manual = false, cascadeId = '' }) {
  if (typeof window.__aqRpc !== 'function') {
    return Promise.resolve({ allowed: false, reason: 'unavailable' });
  }
  const requestId = `ka-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.keepAliveClaims.delete(requestId);
      resolve({ allowed: false, reason: 'timeout' });
    }, 5000);
    state.keepAliveClaims.set(requestId, (res) => {
      clearTimeout(timer);
      resolve(res || { allowed: false, reason: 'empty' });
    });
    sendKeepAliveAction({ type: 'claim', requestId, poolKey, manual, cascadeId });
  });
}

function collectEnabledKeepAliveResetTimes(nowMs = Date.now()) {
  const groups = state.quotaData?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const results = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!isClaudeQuotaVisible() && classifyClientPoolKey(g) === 'third_party') continue;
    const plan = classifyQuotaGroupKeepAlive(g);
    if (!plan) continue;
    const poolCfg = state.keepAliveState?.pools?.[plan.poolKey];
    if (!poolCfg?.enabled) continue;
    if (poolCfg.backoffUntil && nowMs < Number(poolCfg.backoffUntil)) continue;
    if (poolCfg.lastTriggeredAt && nowMs - Number(poolCfg.lastTriggeredAt) < KEEP_ALIVE_COOLDOWN_MS) continue;
    if (plan.guardWeeklyBucket && Number(plan.guardWeeklyBucket.remainingFraction) < 0.02) continue;

    const resetTs = Date.parse(String(plan.targetBucket?.resetTime || ''));
    if (Number.isFinite(resetTs)) {
      results.push(resetTs);
    }
  }
  return results;
}

const KEEP_ALIVE_PROMPTS = [
  '你好',
  '在吗',
  '你好，准备开始写代码了',
  '早上好，先打个招呼',
  'HTTP 304 是什么意思？一句话说明',
  'TCP 三次握手和四次挥手的核心区别是什么？一句话概括',
  'git stash 和 git reset 的主要区别是什么？简短说下',
  'JSON 和 YAML 各自最适合什么场景？一句话',
  'UTF-8 和 UTF-16 最核心的差异是什么？一句话回答',
  'REST 和 GraphQL 的主要区别是什么？简短回答',
  'Redis 的持久化方式有哪些？一句话列出来',
  'SQL 里 INNER JOIN 和 LEFT JOIN 区别是什么？一句话',
  'HTTP 和 HTTPS 默认端口分别是多少？',
  'Linux 下 chmod 755 代表什么权限？一句话',
  '进程和线程最核心的区别是什么？一句话概括',
  '幂等性在接口设计里是什么意思？一句话说明',
  '哈希冲突常见的解决办法有哪些？简短说下',
  '什么是死锁？一句话解释',
  'OAuth2 里 Access Token 和 Refresh Token 有啥区别？一句话',
  'Docker 镜像和容器的区别是什么？一句话',
  '什么是正向代理和反向代理？一句话区分',
  'DNS 解析默认用 TCP 还是 UDP？简短回答',
  '数据库的 ACID 分别指什么？一句话',
  '什么是乐观锁和悲观锁？一句话概括',
  'JavaScript 里 == 和 === 的区别是什么？一句话',
  'Python 中 list 和 tuple 的核心区别是什么？一句话',
  'CSS 里 flex 和 grid 各自擅长什么布局？一句话',
  'Hi, just getting started for the day.',
  'Quick question: what does HTTP 429 mean in one sentence?',
  'In one sentence, what is the difference between PUT and PATCH?',
  'Briefly, what does idempotent mean in API design?',
  'In one line, what is the difference between a mutex and a semaphore?',
  'What is the default port for PostgreSQL?',
  'In one sentence, what is CORS?',
  'What does the -f flag do in tail -f?',
  'Briefly, what is a CDN used for?',
];
const KEEP_ALIVE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function randomIntBetween(minVal, maxVal) {
  const lo = Math.ceil(Number(minVal) || 0);
  const hi = Math.floor(Number(maxVal) || lo);
  if (hi <= lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function sleepRandomMs(minMs, maxMs) {
  const delay = randomIntBetween(minMs, maxMs);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function pickKeepAlivePrompt() {
  if (KEEP_ALIVE_PROMPTS.length === 1) return KEEP_ALIVE_PROMPTS[0];
  const recent = Array.isArray(state.recentKeepAlivePrompts) ? state.recentKeepAlivePrompts : [];
  const candidates = KEEP_ALIVE_PROMPTS.filter((p) => !recent.includes(p));
  const pool = candidates.length > 0 ? candidates : KEEP_ALIVE_PROMPTS;
  const chosen = pool[randomIntBetween(0, pool.length - 1)];
  state.lastKeepAlivePrompt = chosen;
  state.recentKeepAlivePrompts = [...recent.slice(-7), chosen];
  return chosen;
}

function getKeepAliveResetJitterMs(resetTs, nowMs = Date.now()) {
  const ts = Number(resetTs);
  if (!Number.isFinite(ts) || ts <= 0) return 60_000;
  const cached = state.keepAliveResetJitterByTs.get(ts);
  if (cached !== undefined) return cached;
  if (state.keepAliveResetJitterByTs.size > 40) {
    for (const keyTs of state.keepAliveResetJitterByTs.keys()) {
      if (keyTs < nowMs - 24 * 3600_000) {
        state.keepAliveResetJitterByTs.delete(keyTs);
      }
    }
  }
  // Wide organic post-reset delay (+45s..+6m) to avoid tight machine-like reset spikes.
  const jitter = randomIntBetween(45_000, 360_000);
  state.keepAliveResetJitterByTs.set(ts, jitter);
  return jitter;
}

export function syncHiddenKeepAliveState() {
  const prevHidden = state.hiddenKeepAliveCids;
  const nextHidden = new Set();
  for (const cid of state.activeKeepAliveCids) {
    const low = String(cid || '').trim().toLowerCase();
    if (KEEP_ALIVE_UUID_RE.test(low)) nextHidden.add(low);
  }
  const globalHidden = Array.isArray(state.keepAliveState?.hiddenCascadeIds)
    ? state.keepAliveState.hiddenCascadeIds
    : [];
  for (let i = 0; i < globalHidden.length; i++) {
    const low = String(globalHidden[i] || '').trim().toLowerCase();
    if (KEEP_ALIVE_UUID_RE.test(low)) nextHidden.add(low);
  }
  let changed = !prevHidden || prevHidden.size !== nextHidden.size;
  if (!changed && prevHidden) {
    for (const cid of nextHidden) {
      if (!prevHidden.has(cid)) {
        changed = true;
        break;
      }
    }
  }
  state.hiddenKeepAliveCids = nextHidden;

  let purgedCached = false;
  for (const cid of nextHidden) {
    if (state.smartStableMap.delete(cid)) purgedCached = true;
    if (state.trajMetaById && Object.prototype.hasOwnProperty.call(state.trajMetaById, cid)) {
      delete state.trajMetaById[cid];
      purgedCached = true;
    }
  }

  if (typeof document !== 'undefined') {
    let styleEl = document.getElementById('aq-hidden-ka-style');
    if (nextHidden.size === 0) {
      if (styleEl) styleEl.remove();
    } else {
      const selectors = [];
      for (const cid of nextHidden) {
        selectors.push(`[data-testid="conversation-row-sidebar"][data-cascade-id="${cid}" i]`);
        selectors.push(`.aq-smart-slot[data-aq-smart-cid="${cid}" i]`);
        selectors.push(`[data-aq-recent-cid="${cid}" i]`);
        selectors.push(`#aq-conv-groups [data-aq-cid="${cid}" i]`);
      }
      const cssText = `${selectors.join(',\n')} {\n  display: none !important;\n}`;
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'aq-hidden-ka-style';
        (document.head || document.documentElement).appendChild(styleEl);
      }
      if (styleEl.textContent !== cssText) {
        styleEl.textContent = cssText;
      }
    }
  }

  if (nextHidden.size > 0 && !state.disposed) {
    purgeHiddenKeepAliveFromRedux(findNativeReduxStore());
  }

  if ((changed || purgedCached) && !state.disposed) {
    scheduleRender({ sidebar: true });
  }
}

export function hasExpiredEnabledKeepAlive(nowMs = Date.now()) {
  const resetTimes = collectEnabledKeepAliveResetTimes(nowMs);
  for (let i = 0; i < resetTimes.length; i++) {
    const resetTs = resetTimes[i];
    if (nowMs >= resetTs + getKeepAliveResetJitterMs(resetTs, nowMs)) return true;
  }
  return false;
}

export function scheduleKeepAliveDeadlineTimer() {
  if (state.keepAliveDeadlineTimer) {
    clearTimeout(state.keepAliveDeadlineTimer);
    state.keepAliveDeadlineTimer = null;
  }
  const nowMs = Date.now();
  const acctId = resolveActiveAccountEmail().toLowerCase();
  const resetTimes = collectEnabledKeepAliveResetTimes(nowMs);
  let earliestTriggerAt = 0;
  for (let i = 0; i < resetTimes.length; i++) {
    const resetTs = resetTimes[i];
    if (resetTs > nowMs) {
      const triggerAt = resetTs + getKeepAliveResetJitterMs(resetTs, nowMs);
      if (!earliestTriggerAt || triggerAt < earliestTriggerAt) {
        earliestTriggerAt = triggerAt;
      }
    }
  }
  if (acctId) {
    const acctPrefix = `${acctId}|`;
    for (const [key, wakeAt] of state.keepAlivePoolWakeAfterByKey.entries()) {
      if (!key.startsWith(acctPrefix)) continue;
      if (wakeAt > nowMs && wakeAt - nowMs <= 420_000) {
        if (!earliestTriggerAt || wakeAt < earliestTriggerAt) {
          earliestTriggerAt = wakeAt;
        }
      }
    }
  }

  if (earliestTriggerAt > nowMs) {
    // Randomized post-reset trigger window (+45s..+6m) avoids rigid wall-clock deadline spikes.
    const delayMs = Math.max(1000, Math.min(earliestTriggerAt - nowMs, 2_147_483_647));
    state.keepAliveDeadlineTimer = setTimeout(() => {
      state.keepAliveDeadlineTimer = null;
      void fetchQuota({ force: true, immediate: true, includeUserStatus: true });
    }, delayMs);
  }
}

async function runKeepAliveForGroup(group, { manual = false, skipPostRefresh = false } = {}) {
  if (!isClaudeQuotaVisible() && classifyClientPoolKey(group) === 'third_party') {
    return { ok: false, error: '' };
  }
  const plan = classifyQuotaGroupKeepAlive(group);
  if (!plan) return { ok: false, error: '' };
  const poolKey = plan.poolKey;
  if (state.keepAliveRunningPools.has(poolKey)) return { ok: false, error: '该分组正在唤醒中' };

  const poolCfg = state.keepAliveState?.pools?.[poolKey] || {};
  if (!manual && !poolCfg.enabled) return { ok: false, error: '' };

  let model = pickKeepAliveModelForGroup(group, state.clientModelConfigs, poolCfg.preferredModel || '');
  if (!model) {
    sendKeepAliveAction({
      type: 'complete',
      poolKey,
      ok: false,
      error: '未匹配到该分组的模型',
    });
    return { ok: false, error: '未匹配到该分组的模型' };
  }

  const cascadeId =
    typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(16)}-0000-4000-8000-${Math.random().toString(16).slice(2).padEnd(12, '0').slice(0, 12)}`;
  const cidLower = cascadeId.toLowerCase();

  const claim = await claimKeepAliveFromDaemon({ poolKey, manual, cascadeId: cidLower });
  if (!claim?.allowed) return { ok: false, error: claim?.reason || '唤醒未获准' };

  const runId = String(claim.runId || '');
  state.keepAliveRunningPools.add(poolKey);
  state.activeKeepAliveCids.add(cidLower);
  syncHiddenKeepAliveState();
  refreshQuotaTooltipIfVisible();

  const csrf = getLsCsrfToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
  };

  let ok = false;
  let errMsg = '';
  let cascadeCreated = false;
  try {
    const startRes = await fetch('/exa.language_server_pb.LanguageServerService/StartCascade', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cascadeId,
        source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
      }),
    });
    if (!startRes.ok) {
      throw new Error(`创建会话失败 (${startRes.status})`);
    }
    cascadeCreated = true;

    const sendRes = await fetch('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cascadeId,
        items: [{ text: pickKeepAlivePrompt() }],
        cascadeConfig: {
          plannerConfig: {
            planModel: model.modelId,
            toolConfig: {
              forceDisableToolCalling: true,
            },
          },
          executorConfig: {
            useCoreDirect: true,
          },
        },
      }),
    });
    if (!sendRes.ok) {
      throw new Error(`发送失败 (${sendRes.status})`);
    }

    let settledStatus = '';
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !state.disposed) {
      await new Promise((r) => setTimeout(r, 1200));
      if (state.disposed) break;
      try {
        const checkRes = await fetch('/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories', {
          method: 'POST',
          headers,
          body: '{}',
        });
        if (checkRes.ok) {
          const checkJson = await checkRes.json().catch(() => null);
          const entry = checkJson?.trajectorySummaries?.[cascadeId];
          const st = String(entry?.status || '');
          if (
            entry &&
            st &&
            st !== 'CASCADE_RUN_STATUS_RUNNING' &&
            st !== 'CASCADE_RUN_STATUS_BUSY' &&
            !entry.notFullyIdle
          ) {
            settledStatus = st;
            break;
          }
        }
      } catch {}
    }
    if (!settledStatus) {
      try {
        await fetch('/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation', {
          method: 'POST',
          headers,
          body: JSON.stringify({ cascadeId }),
        });
      } catch {}
    }
    if (!settledStatus) {
      throw new Error('唤醒响应超时');
    }
    if (/ERROR|FAIL|ABORT|CANCEL/i.test(settledStatus)) {
      throw new Error(`唤醒执行异常 (${settledStatus})`);
    }
    ok = true;
  } catch (err) {
    errMsg = String(err?.message || '唤醒失败');
  } finally {
    state.keepAliveRunningPools.delete(poolKey);
    state.activeKeepAliveCids.delete(cidLower);
    if (cascadeCreated) {
      const curHidden = Array.isArray(state.keepAliveState?.hiddenCascadeIds)
        ? state.keepAliveState.hiddenCascadeIds
        : [];
      if (!curHidden.includes(cidLower)) {
        state.keepAliveState.hiddenCascadeIds = [...curHidden, cidLower];
      }
    }
    syncHiddenKeepAliveState();
    sendKeepAliveAction({
      type: 'complete',
      poolKey,
      runId,
      ok,
      modelLabel: model.label,
      error: errMsg,
      ...(cascadeCreated ? { cascadeId: cidLower } : {}),
    });
    if (!state.disposed) {
      if (!skipPostRefresh) {
        await fetchQuota({ force: true, immediate: true, includeUserStatus: true });
        refreshQuotaTooltipIfVisible();
      }
    }
  }
  return { ok, error: errMsg };
}

function dismissBatchCompletionToast() {
  if (state.batchToastTimer) {
    clearTimeout(state.batchToastTimer);
    state.batchToastTimer = null;
  }
  document.getElementById('aq-batch-toast')?.remove();
}

function maybeShowBatchCompletionToast(b) {
  if (typeof document === 'undefined' || !document.body) return;
  if (!b || !b.visible || b.active || (b.phase !== 'done' && b.phase !== 'failed')) return;
  const runId = String(b.runId || '');
  if (!runId || state.shownBatchToastRunId === runId) return;
  try {
    if (localStorage.getItem('aq_batch_done_toast_run_id_v1') === runId) {
      state.shownBatchToastRunId = runId;
      return;
    }
    localStorage.setItem('aq_batch_done_toast_run_id_v1', runId);
  } catch {}
  state.shownBatchToastRunId = runId;

  dismissBatchCompletionToast();
  const toast = document.createElement('div');
  toast.id = 'aq-batch-toast';
  if (b.phase === 'failed') {
    toast.className = 'is-failed';
  }
  const leadIcon =
    b.phase === 'done'
      ? '<svg class="aq-bw-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9"/></svg>'
      : '<span class="aq-bw-pulse is-failed" aria-hidden="true"></span>';
  const summarySeg = b.summaryText ? `（${b.summaryText}）` : '';
  const originSeg = b.fallbackEmail
    ? `，起始号校验失败已自动切至 ${b.fallbackEmail}`
    : b.originEmail
      ? `，已切回 ${b.originEmail}`
      : b.statusText
        ? ` · ${b.statusText}`
        : '';
  const msg =
    b.phase === 'done'
      ? `${b.allSucceeded !== false ? '一键唤醒全部完成' : '一键唤醒已完成'}${summarySeg}${originSeg}`
      : b.statusText || '一键唤醒结束，切回原账号失败';
  toast.innerHTML = `
    ${leadIcon}
    <span class="aq-bt-text" title="${escapeHtml(msg)}">${escapeHtml(msg)}</span>
    <button type="button" class="aq-bt-close" aria-label="关闭提示" title="关闭提示">
      <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3.2 3.2l5.6 5.6M8.8 3.2l-5.6 5.6"/></svg>
    </button>
  `;
  toast.addEventListener('click', (ev) => {
    if (ev.target?.closest?.('.aq-bt-close')) {
      ev.preventDefault();
      ev.stopPropagation();
      dismissBatchCompletionToast();
    }
  });
  document.body.appendChild(toast);
  state.batchToastTimer = setTimeout(() => {
    state.batchToastTimer = null;
    document.getElementById('aq-batch-toast')?.remove();
  }, 9000);
}

export function renderBatchWakePanel() {
  if (typeof document === 'undefined' || !document.body) return;
  const b = state.batchKeepAlive;
  let panel = document.getElementById('aq-batch-wake-panel');
  if (!b || !b.visible || b.phase === 'idle') {
    panel?.remove();
    return;
  }
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'aq-batch-wake-panel';
    panel.addEventListener('click', (ev) => {
      const stopBtn = ev.target?.closest?.('[data-aq-bw-stop]');
      if (stopBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        sendBatchKeepAliveAction({ type: 'cancel' });
        return;
      }
      const closeBtn = ev.target?.closest?.('[data-aq-bw-close]');
      if (closeBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        dismissBatchCompletionToast();
        sendBatchKeepAliveAction({ type: 'dismiss' });
      }
    });
    document.body.appendChild(panel);
  }

  panel.classList.toggle('is-done', !b.active && b.phase === 'done');
  panel.classList.toggle('is-failed', !b.active && b.phase === 'failed');

  const items = Array.isArray(b.items) ? b.items : [];
  const total = items.length;
  const stepText = b.active
    ? b.phase === 'returning'
      ? '切回起始号'
      : total > 0 && b.currentIndex >= 0
        ? `${Math.min(b.currentIndex + 1, total)}/${total}`
        : ''
    : total > 0
      ? `${total}/${total}`
      : '';
  const titleLabel = b.active
    ? `批量唤醒${stepText ? ` · ${escapeHtml(stepText)}` : ''}`
    : b.phase === 'done'
      ? `${b.allSucceeded !== false ? '一键唤醒已完成' : '一键唤醒已结束'}${stepText ? ` · ${escapeHtml(stepText)}` : ''}`
      : b.phase === 'cancelled'
        ? '一键唤醒已停止'
        : '一键唤醒结束（异常）';
  const leadBadgeHtml =
    !b.active && b.phase === 'done'
      ? '<svg class="aq-bw-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9"/></svg>'
      : `<span class="aq-bw-pulse${
          b.active
            ? ''
            : b.phase === 'cancelled'
              ? ' is-cancelled'
              : ' is-failed'
        }" aria-hidden="true"></span>`;
  const actionBtnHtml = b.active
    ? '<button type="button" class="aq-bw-action is-stop" data-aq-bw-stop="1" title="停止批量唤醒并保留在当前账号">停止</button>'
    : '<button type="button" class="aq-bw-action" data-aq-bw-close="1" title="关闭完成提示面板">关闭</button>';
  const rowsHtml = items
    .map((it) => {
      const dotCls =
        it.status === 'switching' || it.status === 'waiting_ready' || it.status === 'waking'
          ? ' is-running'
          : it.status === 'done'
            ? ' is-done'
            : it.status === 'failed'
              ? ' is-failed'
              : it.status === 'cancelled'
                ? ' is-cancelled'
                : '';
      return `
        <div class="aq-bw-row">
          <span class="aq-bw-row-left">
            <span class="aq-bw-dot${dotCls}"></span>
            <span class="aq-bw-email" title="${escapeHtml(it.email)}">${escapeHtml(it.email)}</span>
          </span>
          <span class="aq-bw-detail" title="${escapeHtml(it.detail || '')}">${escapeHtml(it.detail || '')}</span>
        </div>
      `;
    })
    .join('');
  const subText = b.active
    ? b.statusText
    : [b.statusText, b.summaryText].filter(Boolean).join(' · ');
  const statusCls = [
    'aq-bw-status',
    !b.active ? 'is-finished' : '',
    !b.active && b.phase === 'done' ? 'is-done' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const nextHtml = `
    <div class="aq-bw-hdr">
      <span class="aq-bw-title-wrap">
        ${leadBadgeHtml}
        <span>${titleLabel}</span>
      </span>
      ${actionBtnHtml}
    </div>
    <div class="${statusCls}" title="${escapeHtml(subText || '')}">${escapeHtml(subText || '')}</div>
    ${rowsHtml ? `<div class="aq-bw-list">${rowsHtml}</div>` : ''}
  `;
  if (panel.__aqLastHtml !== nextHtml) {
    panel.__aqLastHtml = nextHtml;
    panel.innerHTML = nextHtml;
  }
  maybeShowBatchCompletionToast(b);
}

function scheduleBatchReadyRetry() {
  if (state.batchReadyRetryTimer || state.disposed) return;
  state.batchReadyRetryTimer = setTimeout(() => {
    state.batchReadyRetryTimer = null;
    void maybeExecuteBatchWakeStep();
  }, 1500);
}

export async function maybeExecuteBatchWakeStep() {
  const b = state.batchKeepAlive;
  if (state.disposed || !b || !b.active || b.cancelRequested) return;

  if (b.phase === 'waiting_ready') {
    const nowMs = Date.now();
    const targetEmail = String(b.currentTargetEmail || '').trim().toLowerCase();
    const curEmail = String(state.userProfile?.email || '').trim().toLowerCase();
    const needFreshQuota =
      state.batchFreshQuotaStepSeq !== b.stepSeq ||
      ((!curEmail || curEmail !== targetEmail || !state.quotaData?.groups?.length || state.clientModelConfigs.length === 0) &&
        !state.quotaFetching &&
        nowMs - state.batchFreshQuotaAttemptAt >= 1500);
    if (needFreshQuota) {
      state.batchFreshQuotaStepSeq = b.stepSeq;
      state.batchFreshQuotaAttemptAt = nowMs;
      await fetchQuota({ force: true, immediate: true, includeUserStatus: true });
    }
    const latest = state.batchKeepAlive;
    if (state.disposed || !latest || !latest.active || latest.phase !== 'waiting_ready' || latest.stepSeq !== b.stepSeq) {
      return;
    }
    const liveEmail = String(state.userProfile?.email || '').trim().toLowerCase();
    const latestTargetEmail = String(latest.currentTargetEmail || '').trim().toLowerCase();
    if (
      !liveEmail ||
      !latestTargetEmail ||
      liveEmail !== latestTargetEmail ||
      !state.accountsMetaLoaded ||
      !state.keepAliveLoaded ||
      !isWorkbenchUiReady()
    ) {
      scheduleBatchReadyRetry();
      return;
    }
    if (String(state.keepAliveState?.accountId || '').trim().toLowerCase() !== latestTargetEmail) {
      sendKeepAliveAction({ type: 'get' });
      scheduleBatchReadyRetry();
      return;
    }
    if (!Array.isArray(state.quotaData?.groups) || state.quotaData.groups.length === 0 || state.clientModelConfigs.length === 0) {
      scheduleBatchReadyRetry();
      return;
    }
    if (state.batchReadyRetryTimer) {
      clearTimeout(state.batchReadyRetryTimer);
      state.batchReadyRetryTimer = null;
    }
    if (state.batchReadySentStepSeq === latest.stepSeq) return;
    state.batchReadySentStepSeq = latest.stepSeq;
    sendBatchKeepAliveAction({
      type: 'step-ready',
      stepSeq: latest.stepSeq,
      email: state.userProfile.email,
    });
    return;
  }

  if (b.phase === 'waking' && b.isAssignedExecutor && b.assignedStepToken) {
    const runToken = b.assignedStepToken;
    if (state.batchWakeRunningToken === runToken) return;
    state.batchWakeRunningToken = runToken;

    // Brief organic pause after window/account switches before firing wakeups.
    await sleepRandomMs(1500, 4000);
    const activeAtStart = state.batchKeepAlive;
    if (
      state.disposed ||
      !activeAtStart?.active ||
      activeAtStart.assignedStepToken !== runToken ||
      activeAtStart.cancelRequested
    ) {
      return;
    }

    const groups = Array.isArray(state.quotaData?.groups) ? state.quotaData.groups : [];
    const enabledGroups = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (!isClaudeQuotaVisible() && classifyClientPoolKey(g) === 'third_party') continue;
      const plan = classifyQuotaGroupKeepAlive(g);
      if (!plan) continue;
      const poolCfg = state.keepAliveState?.pools?.[plan.poolKey];
      if (poolCfg?.enabled) {
        enabledGroups.push({ group: g, plan, poolCfg });
      }
    }

    let wokenCount = 0;
    let wakeAttemptCount = 0;
    const errors = [];
    let skippedReason = '';

    if (enabledGroups.length === 0) {
      skippedReason = '未开启唤醒开关';
    } else {
      let alreadyActiveCount = 0;
      let weeklyDepletedCount = 0;
      for (let i = 0; i < enabledGroups.length; i++) {
        const activeBatch = state.batchKeepAlive;
        if (state.disposed || !activeBatch?.active || activeBatch.assignedStepToken !== runToken || activeBatch.cancelRequested) {
          return;
        }
        const { group, plan, poolCfg } = enabledGroups[i];
        const evalRes = evaluateQuotaPoolKeepAlive({
          group,
          enabled: true,
          poolState: {
            ...poolCfg,
            lastTriggeredAt: 0,
            backoffUntil: 0,
            inFlight: Boolean(state.keepAliveRunningPools.has(plan.poolKey)),
          },
          nowMs: Date.now(),
        });
        if (!evalRes.eligible) {
          if (evalRes.reason === 'weekly_depleted') weeklyDepletedCount += 1;
          else alreadyActiveCount += 1;
          continue;
        }
        if (wakeAttemptCount > 0) {
          await sleepRandomMs(4000, 12000);
          const activeMid = state.batchKeepAlive;
          if (
            state.disposed ||
            !activeMid?.active ||
            activeMid.assignedStepToken !== runToken ||
            activeMid.cancelRequested
          ) {
            return;
          }
        }
        wakeAttemptCount += 1;
        sendBatchKeepAliveAction({
          type: 'step-progress',
          stepSeq: b.stepSeq,
          runToken,
          poolLabel: group.displayName || plan.poolKey,
        });
        const res = await runKeepAliveForGroup(group, { manual: true, skipPostRefresh: true });
        if (res?.ok) {
          wokenCount += 1;
        } else if (res?.error) {
          errors.push(res.error);
        }
      }
      if (wokenCount === 0 && errors.length === 0) {
        skippedReason = weeklyDepletedCount > 0 && alreadyActiveCount === 0 ? '周额度不足' : '已在计时中';
      }
    }

    const activeAfter = state.batchKeepAlive;
    if (state.disposed || !activeAfter?.active || activeAfter.assignedStepToken !== runToken || activeAfter.cancelRequested) {
      return;
    }
    if (wokenCount > 0) {
      await fetchQuota({ force: true, immediate: true, includeUserStatus: true });
      await sleepRandomMs(4000, 10000);
    } else {
      // 罕见未命中缓存预跳过的实时跳过场景，短暂错峰后再切下一账号
      await sleepRandomMs(2000, 3500);
    }
    if (
      state.disposed ||
      !state.batchKeepAlive?.active ||
      state.batchKeepAlive?.assignedStepToken !== runToken ||
      state.batchKeepAlive?.cancelRequested
    ) {
      return;
    }
    sendBatchKeepAliveAction({
      type: 'step-complete',
      stepSeq: b.stepSeq,
      runToken,
      wokenCount,
      skippedReason,
      errors,
      quota: buildCurrentQuotaSnapshot(),
      profile: state.userProfile,
    });
  }
}

export async function maybeRunKeepAlives() {
  if (state.disposed || state.batchKeepAlive?.active) return;
  if (state.keepAliveAutoSweepRunning) {
    state.keepAliveAutoSweepPending = true;
    return;
  }
  const groups = state.quotaData?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    scheduleKeepAliveDeadlineTimer();
    return;
  }
  const acctId = resolveActiveAccountEmail().toLowerCase();
  if (!acctId) return;
  if (String(state.keepAliveState?.accountId || '').toLowerCase() !== acctId) return;
  if (state.clientModelConfigs.length === 0) return;

  state.keepAliveAutoSweepRunning = true;
  state.keepAliveAutoSweepPending = false;
  try {
    let triggeredAny = false;
    for (let i = 0; i < groups.length; i++) {
      if (state.disposed || state.batchKeepAlive?.active) break;
      // 每次迭代实时取时间戳，避免前一个池子串联保活耗时后导致后续池子用过期时间判定冷却/唤醒窗口
      const nowMs = Date.now();
      const g = groups[i];
      if (!isClaudeQuotaVisible() && classifyClientPoolKey(g) === 'third_party') continue;
      const plan = classifyQuotaGroupKeepAlive(g);
      if (!plan) continue;
      const poolCfg = state.keepAliveState?.pools?.[plan.poolKey];
      const wakeKey = `${acctId}|${plan.poolKey}`;
      if (poolCfg?.enabled) {
        const targetFrac = Number(plan.targetBucket?.remainingFraction);
        const resetTs = Date.parse(String(plan.targetBucket?.resetTime || ''));
        if (Number.isFinite(targetFrac) && targetFrac < 0.999999 && Number.isFinite(resetTs)) {
          state.keepAlivePoolWakeAfterByKey.set(wakeKey, resetTs + getKeepAliveResetJitterMs(resetTs, nowMs));
        }
      }
      const evalRes = evaluateQuotaPoolKeepAlive({
        group: g,
        enabled: Boolean(poolCfg?.enabled),
        poolState: {
          ...poolCfg,
          inFlight: Boolean(poolCfg?.inFlight || state.keepAliveRunningPools.has(plan.poolKey)),
        },
        nowMs,
      });
      if (evalRes.eligible) {
        const deferUntil = state.keepAlivePoolWakeAfterByKey.get(wakeKey) || 0;
        if (deferUntil > nowMs && deferUntil - nowMs <= 420_000) {
          continue;
        }
        state.keepAlivePoolWakeAfterByKey.delete(wakeKey);
        if (triggeredAny) {
          await sleepRandomMs(4000, 12000);
          if (state.disposed || state.batchKeepAlive?.active) break;
          if (resolveActiveAccountEmail().toLowerCase() !== acctId) break;
        }
        triggeredAny = true;
        await runKeepAliveForGroup(g, { manual: false });
      }
    }
    scheduleKeepAliveDeadlineTimer();
  } finally {
    state.keepAliveAutoSweepRunning = false;
    if (state.keepAliveAutoSweepPending && !state.disposed && !state.batchKeepAlive?.active) {
      state.keepAliveAutoSweepPending = false;
      void maybeRunKeepAlives();
    }
  }
}

function formatSnapshotTimeLabel(isoStr) {
  const ts = Date.parse(String(isoStr || ''));
  if (!Number.isFinite(ts)) return '本地快照';
  const diffMs = Date.now() - ts;
  if (diffMs < 60_000) return '刚刚记录';
  if (diffMs < 3600_000) return `记录于 ${Math.floor(diffMs / 60_000)}分钟前`;
  if (diffMs < 24 * 3600_000) return `记录于 ${Math.floor(diffMs / 3600_000)}小时前`;
  const d = new Date(ts);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `记录于 ${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function positionAccountQuotaTooltip(subTt, anchorRow) {
  const mainTt = document.getElementById('aq-quota-tooltip');
  const mainRect = mainTt?.getBoundingClientRect?.();
  const rowRect = anchorRow?.getBoundingClientRect?.() || mainRect;
  if (!rowRect) return;
  const subW = subTt.offsetWidth || 288;
  const subH = subTt.offsetHeight || 160;
  const gap = 8;

  let left;
  if (mainRect && mainRect.left - subW - gap >= 8) {
    left = mainRect.left - subW - gap;
  } else if (mainRect && mainRect.right + gap + subW <= window.innerWidth - 8) {
    left = mainRect.right + gap;
  } else {
    left = Math.max(8, Math.min(rowRect.left, window.innerWidth - subW - 8));
  }

  const preferTop = rowRect.top - 8;
  const maxTop = Math.max(8, window.innerHeight - subH - 8);
  const top = Math.max(8, Math.min(preferTop, maxTop));
  subTt.style.left = `${Math.round(left)}px`;
  subTt.style.top = `${Math.round(top)}px`;
}

export function hideAccountQuotaTooltip() {
  if (state.acctQuotaTooltipShowTimer) {
    clearTimeout(state.acctQuotaTooltipShowTimer);
    state.acctQuotaTooltipShowTimer = null;
  }
  if (state.acctQuotaTooltipHideTimer) {
    clearTimeout(state.acctQuotaTooltipHideTimer);
    state.acctQuotaTooltipHideTimer = null;
  }
  state.acctQuotaTooltipId = '';
  const subTt = document.getElementById('aq-acct-quota-tooltip');
  if (subTt) subTt.removeAttribute('data-visible');
  hideQuotaCapTooltip();
}

export function scheduleHideAccountQuotaTooltip() {
  if (state.acctQuotaTooltipShowTimer) {
    clearTimeout(state.acctQuotaTooltipShowTimer);
    state.acctQuotaTooltipShowTimer = null;
  }
  if (state.acctQuotaTooltipHideTimer) clearTimeout(state.acctQuotaTooltipHideTimer);
  state.acctQuotaTooltipHideTimer = setTimeout(() => {
    state.acctQuotaTooltipHideTimer = null;
    state.acctQuotaTooltipId = '';
    const subTt = document.getElementById('aq-acct-quota-tooltip');
    if (subTt) subTt.removeAttribute('data-visible');
    hideQuotaCapTooltip();
  }, 140);
}

function showAccountQuotaTooltip(acctId, anchorRow) {
  if (state.acctQuotaTooltipShowTimer) {
    clearTimeout(state.acctQuotaTooltipShowTimer);
    state.acctQuotaTooltipShowTimer = null;
  }
  if (state.acctQuotaTooltipHideTimer) {
    clearTimeout(state.acctQuotaTooltipHideTimer);
    state.acctQuotaTooltipHideTimer = null;
  }
  const acct = (Array.isArray(state.accounts) ? state.accounts : []).find((a) => a.id === acctId);
  if (!acct) {
    hideAccountQuotaTooltip();
    return;
  }

  state.acctQuotaTooltipId = acct.id;
  const subTt = ensureTooltipEl('aq-acct-quota-tooltip');
  if (!subTt.__aqHoverBound) {
    subTt.__aqHoverBound = true;
    subTt.addEventListener('pointerenter', () => {
      if (state.acctQuotaTooltipHideTimer) {
        clearTimeout(state.acctQuotaTooltipHideTimer);
        state.acctQuotaTooltipHideTimer = null;
      }
      if (state.quotaTooltipHideTimer) {
        clearTimeout(state.quotaTooltipHideTimer);
        state.quotaTooltipHideTimer = null;
      }
    });
    subTt.addEventListener('pointerleave', () => {
      scheduleHideAccountQuotaTooltip();
      if (!state.quotaTooltipPinned) {
        scheduleHideQuotaTooltip();
      }
    });
  }
  const curEmail = String(state.userProfile?.email || '').trim().toLowerCase();
  const isCur = Boolean(acct.active || (curEmail && String(acct.email || '').toLowerCase() === curEmail));
  const planLabel = (isCur && state.userProfile?.planName) || acct.planName || '';
  const liveSnap = isCur ? buildCurrentQuotaSnapshot() : null;
  const snap = liveSnap || acct.quotaSnapshot || null;
  const groups = filterVisibleQuotaGroups(Array.isArray(snap?.groups) ? snap.groups : []);
  const nowMs = Date.now();

  const subLabel = isCur
    ? '当前实时'
    : snap
      ? formatSnapshotTimeLabel(snap.updatedAt)
      : '暂无记录';

  if (groups.length === 0) {
    subTt.innerHTML = `
      <div class="aq-qp-hdr">
        <span class="aq-acct-tt-hdr-left">
          <span class="aq-acct-tt-email" title="${escapeHtml(acct.email)}">${escapeHtml(acct.email)}</span>
          ${planLabel ? `<span class="aq-qp-badge">${escapeHtml(planLabel)}</span>` : ''}
        </span>
        <span class="aq-qp-status">${escapeHtml(subLabel)}</span>
      </div>
      <div class="aq-acct-tt-empty">${
        isCur ? '正在加载当前账号配额…' : '尚未记录该账号的额度快照，切换登录一次后将自动记录。'
      }</div>
    `;
  } else {
    const blocks = groups.map((g) => {
      const buckets = orderDisplayQuotaBuckets(g.buckets, { markExpired: !isCur, nowMs });
      const bucketHtml = buckets
        .map((b) => renderQuotaBucketRow(b, { markExpired: !isCur, nowMs }))
        .join('');

      return `
        <div class="aq-qp-card">
          <div class="aq-qp-card-hdr">
            <span class="aq-qp-card-title"><span>${escapeHtml(g.displayName || '模型分组')}</span></span>
          </div>
          <div class="aq-qp-buckets">${bucketHtml || '<div class="aq-qp-status">暂无配额</div>'}</div>
        </div>
      `;
    });

    const footHtml = isCur
      ? ''
      : '<div class="aq-acct-tt-foot">基于本地记录与重置时间推算 · 若在其他设备消耗过请切换后刷新</div>';
    const capMatrixHtml = renderOfficialQuotaMatrixHtml(groups, acct.email || '');

    subTt.innerHTML = `
      <div class="aq-qp-hdr">
        <span class="aq-acct-tt-hdr-left">
          <span class="aq-acct-tt-email" title="${escapeHtml(acct.email)}">${escapeHtml(acct.email)}</span>
          ${planLabel ? `<span class="aq-qp-badge">${escapeHtml(planLabel)}</span>` : ''}
        </span>
        <span class="aq-qp-status">${escapeHtml(subLabel)}</span>
      </div>
      <div class="aq-qp-groups">${blocks.join('')}</div>
      ${capMatrixHtml}
      ${footHtml}
    `;
    bindOpenHistoryButtons(subTt);
  }

  positionAccountQuotaTooltip(subTt, anchorRow);
  subTt.setAttribute('data-visible', '1');
}

export function cleanupAccountDrag() {
  const d = state.acctDrag;
  if (!d) return;
  state.acctDrag = null;
  if (d.timer) {
    clearTimeout(d.timer);
    d.timer = null;
  }
  if (d.started) {
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  }
  const tt = document.getElementById('aq-quota-tooltip');
  if (tt) {
    tt.querySelector('.aq-q-acct-list')?.classList?.remove('is-reordering');
    tt.querySelectorAll('.aq-q-acct-row').forEach((el) => {
      el.classList.remove('is-dragging');
      el.style.transform = '';
    });
  }
}

function startAccountDragSession(d) {
  const tt = document.getElementById('aq-quota-tooltip');
  const listEl = tt?.querySelector?.('.aq-q-acct-list') || null;
  const rows = listEl ? [...listEl.querySelectorAll('.aq-q-acct-row[data-aq-acct-id]')] : [];
  const fromIdx = rows.findIndex((r) => r.getAttribute('data-aq-acct-id') === d.sourceId);
  if (fromIdx < 0 || rows.length <= 1) return false;
  const rects = rows.map((r) => r.getBoundingClientRect());
  const gap = rows.length > 1 ? Math.max(0, rects[1].top - rects[0].bottom) : 4.5;
  d.started = true;
  d.listEl = listEl;
  d.rows = rows;
  d.rects = rects;
  d.fromIdx = fromIdx;
  d.toIdx = fromIdx;
  d.rowEl = rows[fromIdx];
  d.shiftPx = (rects[fromIdx]?.height || 38) + gap;
  state.quotaTooltipPinned = true;
  hideAccountQuotaTooltip();
  listEl?.classList?.add('is-reordering');
  d.rowEl?.classList?.add('is-dragging');
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'grabbing';
  return true;
}

export function updateAccountDragTarget(clientY) {
  const d = state.acctDrag;
  if (!d || !d.started || !Array.isArray(d.rects) || d.fromIdx < 0) return;
  const dragRect = d.rects[d.fromIdx];
  if (!dragRect) return;
  const firstRect = d.rects[0];
  const lastRect = d.rects[d.rects.length - 1];
  const minDeltaY = firstRect.top - dragRect.top - 6;
  const maxDeltaY = lastRect.bottom - dragRect.bottom + 6;
  const rawDeltaY = clientY - d.startY;
  const clampedDeltaY = Math.max(minDeltaY, Math.min(maxDeltaY, rawDeltaY));

  if (d.rowEl?.isConnected) {
    d.rowEl.style.transform = `translate3d(0, ${Math.round(clampedDeltaY * 10) / 10}px, 0) scale(1.01)`;
  }

  const dragCenterY = dragRect.top + dragRect.height / 2 + clampedDeltaY;
  let toIdx = d.fromIdx;
  if (clampedDeltaY > 0) {
    for (let i = d.fromIdx + 1; i < d.rects.length; i++) {
      const r = d.rects[i];
      if (dragCenterY > r.top + r.height / 2) {
        toIdx = i;
      }
    }
  } else if (clampedDeltaY < 0) {
    for (let i = d.fromIdx - 1; i >= 0; i--) {
      const r = d.rects[i];
      if (dragCenterY < r.top + r.height / 2) {
        toIdx = i;
      }
    }
  }
  d.toIdx = toIdx;

  for (let i = 0; i < d.rows.length; i++) {
    if (i === d.fromIdx) continue;
    let offset = 0;
    if (d.fromIdx < toIdx && i > d.fromIdx && i <= toIdx) {
      offset = -d.shiftPx;
    } else if (d.fromIdx > toIdx && i >= toIdx && i < d.fromIdx) {
      offset = d.shiftPx;
    }
    d.rows[i].style.transform = offset ? `translate3d(0, ${Math.round(offset * 10) / 10}px, 0)` : '';
  }
}

export function commitAccountDrag() {
  const d = state.acctDrag;
  if (!d) return;
  const { started, sourceId, toIdx } = d;
  cleanupAccountDrag();
  if (!started || !sourceId || !Number.isInteger(toIdx) || toIdx < 0) return;
  const list = Array.isArray(state.accounts) ? state.accounts.slice() : [];
  const fromIdx = list.findIndex((a) => a.id === sourceId);
  if (fromIdx < 0 || fromIdx === toIdx) return;
  const [moved] = list.splice(fromIdx, 1);
  const boundedToIdx = Math.max(0, Math.min(list.length, toIdx));
  list.splice(boundedToIdx, 0, moved);
  const orderedIds = list.map((a) => a.id);
  const prevIds = (Array.isArray(state.accounts) ? state.accounts : []).map((a) => a.id);
  if (orderedIds.length === prevIds.length && orderedIds.every((id, idx) => id === prevIds[idx])) {
    return;
  }
  state.accounts = list;
  const tt = document.getElementById('aq-quota-tooltip');
  if (tt) tt.__aqLastHtml = '';
  refreshQuotaTooltipIfVisible();
  sendAccountAction({ type: 'reorder', orderedIds });
}

export function refreshQuotaTooltipIfVisible() {
  if (state.acctDrag) return;
  const tt = document.getElementById('aq-quota-tooltip');
  const anchor = state.quotaTooltipAnchor?.isConnected
    ? state.quotaTooltipAnchor
    : document.getElementById('aq-quota-chip');
  if (tt?.getAttribute('data-visible') === '1' && anchor) {
    showQuotaTooltip(anchor);
    const subTt = document.getElementById('aq-acct-quota-tooltip');
    if (state.acctQuotaTooltipId && subTt?.getAttribute('data-visible') === '1') {
      const row = tt.querySelector(`.aq-q-acct-row[data-aq-acct-id="${CSS.escape(state.acctQuotaTooltipId)}"]`);
      if (row) {
        showAccountQuotaTooltip(state.acctQuotaTooltipId, row);
      } else {
        hideAccountQuotaTooltip();
      }
    }
  }
}

function syncAccountConfirmButtonsInPlace(tt) {
  if (!tt) return;
  tt.__aqLastHtml = '';
  const batchBtn = tt.querySelector('[data-aq-batch-wake]');
  if (batchBtn && !state.batchKeepAlive?.active) {
    const eligibleCount = Number(state.batchSummary?.eligibleCount || 0);
    batchBtn.classList.toggle('is-warn', Boolean(state.pendingBatchConfirm));
    batchBtn.textContent = state.pendingBatchConfirm ? `确认唤醒 (${eligibleCount})` : '一键唤醒';
  }
  const addBtn = tt.querySelector('[data-aq-acct-add]');
  if (addBtn) {
    const addConfirm = state.pendingSwitchConfirmId === '__add__';
    addBtn.classList.toggle('is-warn', addConfirm);
    addBtn.textContent = addConfirm ? '确认重启' : '+ 登录新号';
  }
  const switchBtns = tt.querySelectorAll('[data-aq-acct-switch]');
  for (let i = 0; i < switchBtns.length; i++) {
    const btn = switchBtns[i];
    const id = btn.getAttribute('data-aq-acct-switch') || '';
    const confirming = Boolean(id && state.pendingSwitchConfirmId === id);
    btn.classList.toggle('aq-q-btn-warn', confirming);
    btn.textContent = confirming ? '确认重启' : '切换';
    btn.setAttribute('title', confirming ? '再次点击确认重启并切换账号' : '切换至此账号');
  }
}

function bindQuotaTooltipActions(tt) {
  const batchBtn = tt.querySelector('[data-aq-batch-wake]');
  if (batchBtn) {
    batchBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!state.accountsSupported) return;
      state.quotaTooltipPinned = true;
      if (state.batchKeepAlive?.active) {
        state.pendingBatchConfirm = false;
        if (state.pendingBatchConfirmTimer) {
          clearTimeout(state.pendingBatchConfirmTimer);
          state.pendingBatchConfirmTimer = null;
        }
        sendBatchKeepAliveAction({ type: 'cancel' });
        return;
      }
      const eligibleCount = Number(state.batchSummary?.eligibleCount || 0);
      if (state.accountsBusy || eligibleCount <= 0) return;
      if (!state.pendingBatchConfirm) {
        state.pendingBatchConfirm = true;
        if (state.pendingBatchConfirmTimer) clearTimeout(state.pendingBatchConfirmTimer);
        state.pendingBatchConfirmTimer = setTimeout(() => {
          state.pendingBatchConfirmTimer = null;
          if (state.pendingBatchConfirm) {
            state.pendingBatchConfirm = false;
            syncAccountConfirmButtonsInPlace(document.getElementById('aq-quota-tooltip'));
          }
        }, 3000);
        syncAccountConfirmButtonsInPlace(tt);
        return;
      }
      state.pendingBatchConfirm = false;
      if (state.pendingBatchConfirmTimer) {
        clearTimeout(state.pendingBatchConfirmTimer);
        state.pendingBatchConfirmTimer = null;
      }
      state.accountsError = '';
      sendBatchKeepAliveAction({
        type: 'start',
        profile: state.userProfile,
        quota: buildCurrentQuotaSnapshot(),
      });
    });
  }
  const addBtn = tt.querySelector('[data-aq-acct-add]');
  if (addBtn) {
    addBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!state.accountsSupported || state.accountsBusy) return;
      state.quotaTooltipPinned = true;
      if (state.pendingSwitchConfirmId !== '__add__') {
        state.pendingSwitchConfirmId = '__add__';
        if (state.pendingSwitchTimer) clearTimeout(state.pendingSwitchTimer);
        state.pendingSwitchTimer = setTimeout(() => {
          state.pendingSwitchTimer = null;
          if (state.pendingSwitchConfirmId === '__add__') {
            state.pendingSwitchConfirmId = '';
            syncAccountConfirmButtonsInPlace(document.getElementById('aq-quota-tooltip'));
          }
        }, 3000);
        syncAccountConfirmButtonsInPlace(tt);
        return;
      }
      state.pendingSwitchConfirmId = '';
      if (state.pendingSwitchTimer) {
        clearTimeout(state.pendingSwitchTimer);
        state.pendingSwitchTimer = null;
      }
      state.accountsError = '';
      state.accountsBusy = true;
      state.accountsStatus = '正在保存当前账号并重启 Antigravity 进入登录页…';
      refreshQuotaTooltipIfVisible();
      sendAccountAction({ type: 'add-account' });
    });
  }
  const switchBtns = tt.querySelectorAll('[data-aq-acct-switch]');
  for (let i = 0; i < switchBtns.length; i++) {
    switchBtns[i].addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const id = switchBtns[i].getAttribute('data-aq-acct-switch') || '';
      if (!id || state.accountsBusy) return;
      state.quotaTooltipPinned = true;
      if (state.pendingSwitchConfirmId !== id) {
        state.pendingSwitchConfirmId = id;
        if (state.pendingSwitchTimer) clearTimeout(state.pendingSwitchTimer);
        state.pendingSwitchTimer = setTimeout(() => {
          state.pendingSwitchTimer = null;
          if (state.pendingSwitchConfirmId === id) {
            state.pendingSwitchConfirmId = '';
            syncAccountConfirmButtonsInPlace(document.getElementById('aq-quota-tooltip'));
          }
        }, 3000);
        syncAccountConfirmButtonsInPlace(tt);
        return;
      }
      state.pendingSwitchConfirmId = '';
      if (state.pendingSwitchTimer) {
        clearTimeout(state.pendingSwitchTimer);
        state.pendingSwitchTimer = null;
      }
      state.accountsError = '';
      state.accountsBusy = true;
      state.accountsStatus = '正在切换账号并重启 Antigravity…';
      refreshQuotaTooltipIfVisible();
      sendAccountAction({ type: 'switch', id });
    });
  }
  const acctRows = tt.querySelectorAll('.aq-q-acct-row[data-aq-acct-id]');
  for (let i = 0; i < acctRows.length; i++) {
    const row = acctRows[i];
    const acctId = row.getAttribute('data-aq-acct-id') || '';
    if (!acctId) continue;
    row.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || state.accountsBusy || !row.classList.contains('is-draggable')) return;
      if (ev.target?.closest?.('button, a, input')) return;
      cleanupAccountDrag();
      const d = {
        sourceId: acctId,
        rowEl: row,
        startX: ev.clientX,
        startY: ev.clientY,
        lastY: ev.clientY,
        started: false,
        timer: null,
      };
      d.timer = setTimeout(() => {
        d.timer = null;
        if (state.acctDrag !== d || d.started) return;
        try {
          window.getSelection?.()?.removeAllRanges?.();
        } catch {}
        if (!startAccountDragSession(d)) {
          cleanupAccountDrag();
          return;
        }
        updateAccountDragTarget(d.lastY);
      }, 240);
      state.acctDrag = d;
    });
    row.addEventListener('pointerenter', () => {
      if (state.acctDrag?.started) return;
      if (state.acctQuotaTooltipHideTimer) {
        clearTimeout(state.acctQuotaTooltipHideTimer);
        state.acctQuotaTooltipHideTimer = null;
      }
      const subTt = document.getElementById('aq-acct-quota-tooltip');
      if (subTt?.getAttribute('data-visible') === '1') {
        showAccountQuotaTooltip(acctId, row);
        return;
      }
      if (state.acctQuotaTooltipShowTimer) clearTimeout(state.acctQuotaTooltipShowTimer);
      state.acctQuotaTooltipShowTimer = setTimeout(() => {
        state.acctQuotaTooltipShowTimer = null;
        if (!row.isConnected || state.acctDrag?.started) return;
        showAccountQuotaTooltip(acctId, row);
      }, 100);
    });
    row.addEventListener('pointerleave', () => {
      scheduleHideAccountQuotaTooltip();
    });
  }
  const delBtns = tt.querySelectorAll('[data-aq-acct-del]');
  for (let i = 0; i < delBtns.length; i++) {
    delBtns[i].addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const id = delBtns[i].getAttribute('data-aq-acct-del') || '';
      if (!id || state.accountsBusy) return;
      sendAccountAction({ type: 'delete', id });
    });
  }
  const kaToggleBtns = tt.querySelectorAll('[data-aq-ka-toggle]');
  for (let i = 0; i < kaToggleBtns.length; i++) {
    kaToggleBtns[i].addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const poolKey = kaToggleBtns[i].getAttribute('data-aq-ka-toggle') || '';
      if (!poolKey) return;
      state.quotaTooltipPinned = true;
      const prev = Boolean(state.keepAliveState?.pools?.[poolKey]?.enabled);
      const nextEnabled = !prev;
      if (!state.keepAliveState.pools) state.keepAliveState.pools = {};
      const activeEmail = resolveActiveAccountEmail();
      if (activeEmail) {
        state.keepAliveState.accountId = activeEmail.toLowerCase();
      }
      state.keepAliveState.pools[poolKey] = {
        ...(state.keepAliveState.pools[poolKey] || {}),
        enabled: nextEnabled,
        lastError: nextEnabled ? '' : state.keepAliveState.pools[poolKey]?.lastError || '',
        backoffUntil: nextEnabled ? 0 : state.keepAliveState.pools[poolKey]?.backoffUntil || 0,
      };
      sendKeepAliveAction({ type: 'toggle', poolKey, enabled: nextEnabled });
      syncQuotaTooltipKeepAliveInPlace();
      if (nextEnabled) {
        void maybeRunKeepAlives();
      } else {
        scheduleKeepAliveDeadlineTimer();
      }
    });
  }
  const openSettingsBtn = tt.querySelector('[data-aq-key-settings-open]');
  if (openSettingsBtn) {
    openSettingsBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      closeQuotaTooltip();
      openKeySettingsModal();
    });
  }
  const openUsageStatsBtn = tt.querySelector('[data-aq-usage-stats-open]');
  if (openUsageStatsBtn) {
    openUsageStatsBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      closeQuotaTooltip();
      openUsageStatsModal({ tab: 'history', window: 'all' });
    });
  }
  const cycleThemeBtn = tt.querySelector('[data-aq-quota-theme-cycle]');
  if (cycleThemeBtn) {
    cycleThemeBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      cycleQuotaColorThemePref();
    });
  }
  bindOpenHistoryButtons(tt);
  const compatCopyBtn = tt.querySelector('[data-aq-compat-copy]');
  if (compatCopyBtn) {
    compatCopyBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      state.quotaTooltipPinned = true;
      copyCompatReportToClipboard();
    });
  }
  const compatDismissBtn = tt.querySelector('[data-aq-compat-dismiss]');
  if (compatDismissBtn) {
    compatDismissBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      dismissCurrentCompatAlert();
    });
  }
  const openUpdateBtn = tt.querySelector('[data-aq-update-open]');
  if (openUpdateBtn) {
    openUpdateBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (state.updateOpening || state.updateInfo?.opening || state.updateInfo?.status === 'installing') {
        return;
      }
      state.quotaTooltipPinned = true;
      if (typeof state.updateInfo?.opening !== 'boolean') {
        state.updateInfo = {
          ...(state.updateInfo || {}),
          error: '后台守护进程代码已更新，请重新运行 启动开发版.command 后重试',
        };
        refreshQuotaTooltipIfVisible();
        return;
      }
      const requestId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      state.updateRequestId = requestId;
      state.updateOpening = true;
      refreshQuotaTooltipIfVisible();
      sendUpdateAction({ type: 'open', requestId });
    });
  }
}

export function closeQuotaTooltip() {
  cleanupAccountDrag();
  if (state.quotaTooltipHideTimer) {
    clearTimeout(state.quotaTooltipHideTimer);
    state.quotaTooltipHideTimer = null;
  }
  if (state.pendingSwitchTimer) {
    clearTimeout(state.pendingSwitchTimer);
    state.pendingSwitchTimer = null;
  }
  if (state.pendingBatchConfirmTimer) {
    clearTimeout(state.pendingBatchConfirmTimer);
    state.pendingBatchConfirmTimer = null;
  }
  state.quotaTooltipPinned = false;
  state.pendingSwitchConfirmId = '';
  state.pendingBatchConfirm = false;
  const tt = document.getElementById('aq-quota-tooltip');
  if (tt) tt.removeAttribute('data-visible');
  state.quotaTooltipAnchor = null;
  hideQuotaCapTooltip();
  hideAccountQuotaTooltip();
}

function showContextTooltip(chipEl) {
  if (state.ctxTooltipShowTimer) {
    clearTimeout(state.ctxTooltipShowTimer);
    state.ctxTooltipShowTimer = null;
  }
  if (state.ctxTooltipHideTimer) {
    clearTimeout(state.ctxTooltipHideTimer);
    state.ctxTooltipHideTimer = null;
  }
  state.ctxTooltipAnchor = chipEl;
  const tt = ensureTooltipEl('aq-context-tooltip');
  const ctx = getActiveContext();
  const nextHtml = ctx
    ? (() => {
        const pct = Math.min(100, Math.max(0, Math.round((ctx.usedTokens / ctx.maxTokens) * 100)));
        const lvl = contextLevelClass(ctx.usedTokens, ctx.maxTokens);
        const hasBreakdown =
          Number.isFinite(ctx.instructionTokens) && Number.isFinite(ctx.conversationTokens);
        const instPct = hasBreakdown
          ? Math.min(100, Math.max(0, (ctx.instructionTokens / ctx.maxTokens) * 100))
          : Math.min(100, Math.max(0, (ctx.usedTokens / ctx.maxTokens) * 100));
        const convPct = hasBreakdown
          ? Math.min(Math.max(0, 100 - instPct), Math.max(0, (ctx.conversationTokens / ctx.maxTokens) * 100))
          : 0;
        const barHtml = hasBreakdown
          ? `<div class="aq-ctx-seg aq-ctx-seg-inst" style="width:${instPct.toFixed(2)}%"></div><div class="aq-ctx-seg aq-ctx-seg-conv" style="width:${convPct.toFixed(2)}%"></div>`
          : `<div class="aq-ctx-seg aq-ctx-seg-inst" style="width:${instPct.toFixed(2)}%"></div>`;
        const rowsHtml = hasBreakdown
          ? `<span class="aq-ctx-dot aq-ctx-dot-inst" aria-hidden="true"></span><dt class="aq-ctx-lbl">指令与工具</dt><dd class="aq-ctx-val">${formatContextTokensPrecise(ctx.instructionTokens)}</dd>` +
            `<span class="aq-ctx-dot aq-ctx-dot-conv" aria-hidden="true"></span><dt class="aq-ctx-lbl">对话内容</dt><dd class="aq-ctx-val">${formatContextTokensPrecise(ctx.conversationTokens)}</dd>` +
            `<span class="aq-ctx-dot aq-ctx-dot-free" aria-hidden="true"></span><dt class="aq-ctx-lbl">剩余空间</dt><dd class="aq-ctx-val">${formatContextTokensPrecise(ctx.freeTokens)}</dd>`
          : `<span class="aq-ctx-dot aq-ctx-dot-inst" aria-hidden="true"></span><dt class="aq-ctx-lbl">已使用</dt><dd class="aq-ctx-val">${formatContextTokensPrecise(ctx.usedTokens)}</dd>` +
            `<span class="aq-ctx-dot aq-ctx-dot-free" aria-hidden="true"></span><dt class="aq-ctx-lbl">剩余空间</dt><dd class="aq-ctx-val">${formatContextTokensPrecise(ctx.freeTokens)}</dd>`;
        return (
          `<div class="aq-ctx-panel">` +
          `<div class="aq-ctx-title">上下文窗口</div>` +
          `<div class="aq-ctx-summary">` +
          `<span class="aq-ctx-pct"><span class="aq-ctx-pct-val ${lvl}">${pct}%</span></span>` +
          `<span class="aq-ctx-total">${formatContextTokensPrecise(ctx.usedTokens)} / ${formatContextTokensPrecise(ctx.maxTokens)} tokens</span>` +
          `</div>` +
          `<div class="aq-ctx-bar" role="img" aria-label="上下文窗口已使用 ${pct}%">${barHtml}</div>` +
          `<dl class="aq-ctx-list">${rowsHtml}</dl>` +
          `</div>`
        );
      })()
    : '<div class="aq-ctx-panel"><div class="aq-ctx-title">上下文窗口</div><div class="aq-ctx-empty">暂无数据</div></div>';

  if (tt.__aqLastHtml !== nextHtml) {
    tt.__aqLastHtml = nextHtml;
    tt.innerHTML = nextHtml;
  }
  const rect = chipEl.getBoundingClientRect();
  const ttW = tt.offsetWidth || 224;
  const ttH = tt.offsetHeight || 118;
  const left = Math.max(10, Math.min(rect.left + rect.width / 2 - ttW / 2, window.innerWidth - ttW - 12));
  const preferTop = rect.top - ttH - 8;
  const top = preferTop >= 10 ? preferTop : Math.min(window.innerHeight - ttH - 10, rect.bottom + 8);
  tt.style.left = `${Math.round(left)}px`;
  tt.style.top = `${Math.round(Math.max(8, top))}px`;
  tt.setAttribute('data-visible', '1');
}

export function scheduleHideContextTooltip() {
  if (state.ctxTooltipHideTimer) clearTimeout(state.ctxTooltipHideTimer);
  state.ctxTooltipHideTimer = setTimeout(() => {
    state.ctxTooltipHideTimer = null;
    if (document.querySelector('#aq-context-tooltip:hover')) return;
    const tt = document.getElementById('aq-context-tooltip');
    if (tt) tt.removeAttribute('data-visible');
    state.ctxTooltipAnchor = null;
  }, 140);
}

export function refreshContextTooltipIfVisible() {
  const tt = document.getElementById('aq-context-tooltip');
  if (!tt || tt.getAttribute('data-visible') !== '1') return;
  const anchor = state.ctxTooltipAnchor?.isConnected
    ? state.ctxTooltipAnchor
    : document.getElementById('aq-context-chip');
  if (!anchor || anchor.style.display === 'none') {
    tt.removeAttribute('data-visible');
    state.ctxTooltipAnchor = null;
    return;
  }
  showContextTooltip(anchor);
}

export function scheduleHideQuotaTooltip() {
  if (state.quotaTooltipPinned) return;
  if (state.quotaTooltipHideTimer) clearTimeout(state.quotaTooltipHideTimer);
  state.quotaTooltipHideTimer = setTimeout(() => {
    state.quotaTooltipHideTimer = null;
    if (state.quotaTooltipPinned) return;
    if (document.querySelector('#aq-quota-tooltip:hover, #aq-acct-quota-tooltip:hover')) return;
    const tt = document.getElementById('aq-quota-tooltip');
    if (tt) tt.removeAttribute('data-visible');
    state.quotaTooltipAnchor = null;
    hideAccountQuotaTooltip();
  }, 140);
}

export function ensureQuotaChip() {
  const parts = findComposerParts();
  if (!parts || !parts.rightGroup) return;

  const quotaTriggerOpts = {
    tooltipId: 'aq-quota-tooltip',
    delayMs: QUOTA_TOOLTIP_DELAY_MS,
    showTimerKey: 'quotaTooltipShowTimer',
    hideTimerKey: 'quotaTooltipHideTimer',
    anchorKey: 'quotaTooltipAnchor',
    showFn: showQuotaTooltip,
    hideFn: scheduleHideQuotaTooltip,
  };

  const handleQuotaChipClick = (anchorEl, ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (state.quotaTooltipShowTimer) {
      clearTimeout(state.quotaTooltipShowTimer);
      state.quotaTooltipShowTimer = null;
    }
    if (state.quotaTooltipHideTimer) {
      clearTimeout(state.quotaTooltipHideTimer);
      state.quotaTooltipHideTimer = null;
    }
    state.quotaTooltipPinned = false;
    state.quotaTooltipAnchor = anchorEl;
    sendAccountAction({ type: 'list' });
    if (state.updateInfo && state.updateInfo.enabled !== false) {
      sendUpdateAction({ type: 'check' });
    }
    showQuotaTooltip(anchorEl);
    void fetchQuota({ force: true, immediate: true, includeUserStatus: true });
  };

  let ctxChip = document.getElementById('aq-context-chip');
  if (!ctxChip) {
    ctxChip = document.createElement('div');
    ctxChip.id = 'aq-context-chip';
    ctxChip.setAttribute('role', 'status');
    ctxChip.setAttribute('tabindex', '0');
    ctxChip.setAttribute('aria-label', '当前会话上下文占用');
    bindTooltipTrigger(ctxChip, {
      tooltipId: 'aq-context-tooltip',
      delayMs: QUOTA_TOOLTIP_DELAY_MS,
      showTimerKey: 'ctxTooltipShowTimer',
      hideTimerKey: 'ctxTooltipHideTimer',
      anchorKey: 'ctxTooltipAnchor',
      showFn: showContextTooltip,
      hideFn: scheduleHideContextTooltip,
    });
    ctxChip.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      showContextTooltip(ctxChip);
    });
  }

  let chipCreated = false;
  let chip = document.getElementById('aq-quota-chip');
  if (!chip) {
    chipCreated = true;
    chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'aq-quota-chip';
    chip.setAttribute('aria-label', '查看模型配额，点击立即刷新');
    bindTooltipTrigger(chip, quotaTriggerOpts);
    chip.addEventListener('click', (ev) => handleQuotaChipClick(chip, ev));
  }

  if (parts.turboBtn && parts.turboBtn.parentElement === parts.rightGroup) {
    if (ctxChip.parentElement !== parts.rightGroup || ctxChip.nextElementSibling !== parts.turboBtn) {
      parts.rightGroup.insertBefore(ctxChip, parts.turboBtn);
    }
    if (chip.parentElement !== parts.rightGroup || chip.nextElementSibling !== ctxChip) {
      parts.rightGroup.insertBefore(chip, ctxChip);
    }
  } else {
    if (ctxChip.parentElement !== parts.rightGroup) {
      parts.rightGroup.prepend(ctxChip);
    }
    if (chip.parentElement !== parts.rightGroup || chip.nextElementSibling !== ctxChip) {
      parts.rightGroup.insertBefore(chip, ctxChip);
    }
  }

  if (parts.leftGroup && state.observedFooterBox !== parts.leftGroup) {
    if (state.footerObserver) {
      try {
        state.footerObserver.disconnect();
      } catch {}
    }
    state.observedFooterBox = parts.leftGroup;
    state.footerObserver = new MutationObserver(() => {
      scheduleRender({ chip: true });
    });
    state.footerObserver.observe(parts.leftGroup, { childList: true, subtree: true, characterData: true });
  }

  if (typeof ResizeObserver === 'function' && parts.footer && state.observedResizeFooter !== parts.footer) {
    if (state.footerResizeObserver) {
      try {
        state.footerResizeObserver.disconnect();
      } catch {}
    }
    state.observedResizeFooter = parts.footer;
    state.footerResizeObserver = new ResizeObserver(() => {
      if (state.chipResizeRaf) return;
      state.chipResizeRaf = requestAnimationFrame(() => {
        state.chipResizeRaf = 0;
        if (!state.disposed) renderQuotaChipContent();
      });
    });
    state.footerResizeObserver.observe(parts.footer);
  }

  renderQuotaChipContent(parts);
  if (chipCreated && !state.quotaData && !state.quotaFetching) {
    void fetchQuota(true);
  }
}

export function hasExpiredQuotaBucket(nowMs = Date.now()) {
  const groups = state.quotaData?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return false;
  for (let i = 0; i < groups.length; i++) {
    const buckets = groups[i]?.buckets;
    if (!Array.isArray(buckets)) continue;
    for (let j = 0; j < buckets.length; j++) {
      const ts = Date.parse(buckets[j]?.resetTime || '');
      if (Number.isFinite(ts) && ts <= nowMs) return true;
    }
  }
  return false;
}

export function scheduleQuotaForceRefresh(delayMs = 1500) {
  if (state.quotaDebounceTimer) {
    clearTimeout(state.quotaDebounceTimer);
  }
  state.quotaDebounceTimer = setTimeout(() => {
    state.quotaDebounceTimer = null;
    if (!document.hidden) {
      void fetchQuota({ force: true });
    }
  }, Math.max(0, delayMs));
}

export async function fetchQuota(arg = false) {
  const opts =
    typeof arg === 'boolean'
      ? { force: arg, immediate: arg, includeUserStatus: arg }
      : arg && typeof arg === 'object'
        ? arg
        : {};
  const force = Boolean(opts.force);
  const immediate = Boolean(opts.immediate);
  const includeUserStatus = Boolean(opts.includeUserStatus);

  if (state.quotaFetching) {
    state.quotaPendingRefresh = true;
    if (force) state.quotaPendingForce = true;
    return;
  }

  const now = Date.now();
  if (force && !immediate && state.quotaData) {
    const elapsedForce = now - state.quotaForceFetchedAt;
    if (elapsedForce < QUOTA_FORCE_COOLDOWN_MS) {
      scheduleQuotaForceRefresh(QUOTA_FORCE_COOLDOWN_MS - elapsedForce + 50);
      return;
    }
  } else if (!force && now - state.quotaFetchedAt < 10_000 && state.quotaData) {
    return;
  }

  state.quotaFetching = true;
  renderQuotaChipContent();
  let usedCsrf = '';
  let got401 = false;
  const is401Retry = typeof arg === 'object' && arg !== null && Boolean(arg.retryOn401);
  try {
    const csrf = getLsCsrfToken();
    usedCsrf = csrf;
    const headers = {
      'Content-Type': 'application/json',
      ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
    };
    const needUserStatus =
      !state.userProfile ||
      state.clientModelConfigs.length === 0 ||
      includeUserStatus ||
      now - state.userStatusFetchedAt >= 300_000;
    const quotaPromise = fetch('/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', {
      method: 'POST',
      headers,
      body: JSON.stringify(force ? { forceRefresh: true } : {}),
    });
    const userPromise = needUserStatus
      ? fetch('/exa.language_server_pb.LanguageServerService/GetUserStatus', {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        }).catch(() => null)
      : Promise.resolve(null);

    const [quotaRes, userRes] = await Promise.all([quotaPromise, userPromise]);
    if (userRes && userRes.ok) {
      const uJson = await userRes.json().catch(() => null);
      const us = uJson?.userStatus || uJson?.response?.userStatus || uJson;
      if (Array.isArray(us?.cascadeModelConfigData?.clientModelConfigs)) {
        state.clientModelConfigs = us.cascadeModelConfigData.clientModelConfigs;
      }
      const email = String(us?.email || '').trim();
      if (email) {
        state.userStatusFetchedAt = Date.now();
        const planName = resolveUserPlanLabel(us);
        const profileChanged = !state.userProfile || state.userProfile.email?.toLowerCase() !== email.toLowerCase();
        state.userProfile = {
          email,
          name: String(us?.name || '').trim(),
          planName,
        };
        if (
          profileChanged ||
          String(state.keepAliveState?.accountId || '').toLowerCase() !== email.toLowerCase()
        ) {
          sendKeepAliveAction({ type: 'get' });
        }
        const saveSig = `${email.toLowerCase()}|${planName}`;
        if (state.accountsMetaLoaded && state.accountsSupported && isWorkbenchUiReady() && state.autoSavedSignature !== saveSig) {
          state.autoSavedSignature = saveSig;
          sendAccountAction({ type: 'save', silent: true });
        } else {
          sendAccountAction({ type: 'list' });
        }
      }
    }
    if (!quotaRes.ok) {
      if (quotaRes.status === 401) got401 = true;
      if (quotaRes.status === 404 || quotaRes.status === 405 || quotaRes.status === 501) {
        state.quotaCompatBrokenReason = `RetrieveUserQuotaSummary 接口已变更或移除 (HTTP ${quotaRes.status})`;
      }
      throw new Error(`HTTP ${quotaRes.status}`);
    }
    const json = await quotaRes.json();
    const resp = json?.response || json;
    if (Array.isArray(resp?.groups)) {
      const doneAt = Date.now();
      state.quotaData = resp;
      state.quotaFetchedAt = doneAt;
      if (force) state.quotaForceFetchedAt = doneAt;
      state.quotaError = '';
      state.quotaCompatBrokenReason = '';
      if (state.quota401RetryTimer) {
        clearTimeout(state.quota401RetryTimer);
        state.quota401RetryTimer = null;
      }
      syncCurrentAccountQuotaSnapshot();
      void maybeRunKeepAlives();
    } else {
      state.quotaCompatBrokenReason = 'RetrieveUserQuotaSummary 返回结构缺少 groups 数组';
    }
  } catch (err) {
    state.quotaError = String(err?.message || '获取失败');
  } finally {
    state.quotaFetching = false;
    renderQuotaChipContent();
    refreshQuotaTooltipIfVisible();
    void maybeExecuteBatchWakeStep();
    if (got401 && !is401Retry && isInstanceAlive() && !state.quota401RetryTimer) {
      state.quota401RetryTimer = setTimeout(() => {
        state.quota401RetryTimer = null;
        if (!isInstanceAlive()) return;
        const nextCsrf = getLsCsrfToken();
        if (nextCsrf && nextCsrf !== usedCsrf) {
          void fetchQuota({ force: true, immediate: true, includeUserStatus: true, retryOn401: true });
        }
      }, 900);
    }
    if (state.quotaPendingRefresh) {
      const nextForce = state.quotaPendingForce;
      state.quotaPendingRefresh = false;
      state.quotaPendingForce = false;
      if (!document.hidden) {
        if (nextForce) {
          scheduleQuotaForceRefresh(800);
        } else {
          void fetchQuota({ force: false });
        }
      }
    }
  }
}
