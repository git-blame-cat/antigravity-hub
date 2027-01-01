import {
  computeTurnPairingOffset,
  formatCacheHitRate,
  formatCallDetailTitle,
  formatCny,
  formatContextTier,
  formatDurationMs,
  formatExchangeRate,
  formatPricingSourceNote,
  formatRate,
  formatTokenCount,
  formatTurnResponseModel,
  formatTurnSummary,
  formatUnitPrice,
} from '../formatting.mjs';
import {
  scheduleQuotaForceRefresh,
} from './quota-keepalive.js';
import {
  TURN_TOOLTIP_DELAY_MS,
  bindTooltipTrigger,
  callDaemon,
  escapeHtml,
  scheduleRender,
  state,
} from './runtime.js';
import {
  isActiveComposerBusy,
  refreshTrajectoryMetadata,
} from './sidebar-data.js';
import {
  ensureTooltipEl,
  extractCascadeId,
  getReactFiberFromElement,
  positionTooltipAbove,
  sendUiPrefsAction,
} from './ui-helpers.js';

function showTurnTooltip(lineEl) {
  if (state.turnTooltipShowTimer) {
    clearTimeout(state.turnTooltipShowTimer);
    state.turnTooltipShowTimer = null;
  }
  if (state.turnTooltipHideTimer) {
    clearTimeout(state.turnTooltipHideTimer);
    state.turnTooltipHideTimer = null;
  }
  const turn = lineEl?.__aqTurnData;
  if (!turn) return;
  state.turnTooltipAnchor = lineEl;
  const tt = ensureTooltipEl('aq-turn-tooltip');

  const cost = turn.cost || {};
  const cacheHit = formatCacheHitRate(turn.cachedInputTokens, turn.inputTokens);
  const firstTok = formatDurationMs(turn.firstTokenLatencyMs) || '—';
  const speed = formatRate(turn.outputSpeed) || '—';
  const rm = formatTurnResponseModel(turn);
  // 浮层标题优先展示服务端原始 response_model（避免归一化掩盖 -control / -trial / 切流等真实路由信息）
  const modelLabel =
    rm.text ||
    (cost.normalizedModel && cost.normalizedModel !== 'multiple' ? cost.normalizedModel : '') ||
    turn.modelLabel ||
    turn.model ||
    'Token 费用明细';
  const modelSubParts = [];
  if (turn.modelLabel) modelSubParts.push(`所选 ${turn.modelLabel}`);
  if (rm.text) modelSubParts.push(`返回 ${rm.text}`);
  const modelBadgeHtml = rm.badge
    ? `<span class="aq-tt-model-badge${rm.rerouted ? ' is-rerouted' : ''}">${escapeHtml(rm.badge)}</span>`
    : '';
  const modelSubBarHtml =
    modelSubParts.length > 0 || modelBadgeHtml
      ? `<div class="aq-tt-model-bar"><span class="aq-tt-model-meta">${escapeHtml(modelSubParts.join(' · '))}</span>${modelBadgeHtml}</div>`
      : '';
  const isLiveRunning = lineEl?.getAttribute('data-aq-turn-live') === '1';
  const totalLabel = turn.completed && !isLiveRunning ? cost.label || '本轮费用' : '实时估算';
  const headerRightText = cost.available ? `${totalLabel} ${formatCny(cost.totalCny)}` : '费用暂不可算';

  const rawTiers =
    Array.isArray(cost.tiers) && cost.tiers.length > 0
      ? cost.tiers.map((t) => ({ cost: t, usage: t.tokenUsage || {} }))
      : [
          {
            cost,
            usage: {
              inputTokens: Number(turn.inputTokens || 0),
              uncachedInputTokens: Number(turn.uncachedInputTokens || 0),
              cachedInputTokens: Number(turn.cachedInputTokens || 0),
              outputTokens: Number(turn.outputTokens || 0),
              thinkingTokens: Number(turn.thinkingTokens || 0),
              responseTokens: Number(turn.responseTokens || 0),
            },
          },
        ];
  const tierModels = new Set(rawTiers.map((t) => t.cost?.normalizedModel).filter(Boolean));
  const tierCtxSet = new Set(rawTiers.map((t) => t.cost?.contextTier).filter(Boolean));
  const showTierModel = tierModels.size > 1;
  const isMixedCtx = tierCtxSet.has('short') && tierCtxSet.has('long');
  const isPureLongCtx = tierCtxSet.has('long') && !tierCtxSet.has('short');

  const tiers = rawTiers.map((t) => {
    const ctxName = t.cost?.contextTier;
    const ctxSuffix = isMixedCtx ? formatContextTier(ctxName) : isPureLongCtx && ctxName === 'long' ? '长' : '';
    const suffixParts = [showTierModel ? t.cost?.normalizedModel : '', ctxSuffix].filter(Boolean);
    const u = t.usage || {};
    return {
      cost: t.cost,
      inputTokens: Math.max(0, Number(u.inputTokens || 0)),
      uncachedInputTokens: Math.max(0, Number(u.uncachedInputTokens || 0)),
      cachedInputTokens: Math.max(0, Number(u.cachedInputTokens || 0)),
      outputTokens: Math.max(0, Number(u.outputTokens || 0)),
      thinkingTokens: Math.max(0, Number(u.thinkingTokens || 0)),
      responseTokens: Math.max(0, Number(u.responseTokens || 0)),
      labelSuffix: suffixParts.length > 0 ? `（${suffixParts.join(' · ')}）` : '',
    };
  });

  const inputSummaryCostCny = cost.available
    ? tiers.reduce(
        (sum, t) =>
          sum +
          (Number(t.cost?.componentsCny?.ordinaryInput) || 0) +
          (Number(t.cost?.componentsCny?.cachedInput) || 0),
        0
      )
    : null;

  const renderTierRowHtml = (label, getTokens, component, note = '', unitComponent = component) =>
    tiers
      .map((t) => {
        const unitPrice = t.cost?.available ? formatUnitPrice(t.cost, unitComponent) : '未知';
        const amtText = t.cost?.available
          ? `${formatCny(t.cost.componentsCny?.[component])}${note ? `（${note}）` : ''}`
          : '暂不可算';
        return `<div class="aq-tt-row aq-tt-row-sec"><span class="aq-tt-lbl">${escapeHtml(`${label}${t.labelSuffix}`)} ${formatTokenCount(getTokens(t))} · ${escapeHtml(unitPrice)}</span><span class="aq-tt-val">${escapeHtml(amtText)}</span></div>`;
      })
      .join('');

  const callDetails = Array.isArray(turn.callDetails) ? turn.callDetails : [];
  const callModels = new Set(callDetails.map((c) => c.responseModel || c.model).filter(Boolean));
  const orderedCalls = callDetails.slice().reverse();
  const renderCallRowsHtml = (limit) => {
    const visibleCalls = orderedCalls.slice(0, limit);
    const rows = visibleCalls
      .map((c, idx) => {
        const title = formatCallDetailTitle(c, idx === 0 && Boolean(turn.completed) && !isLiveRunning);
        const cTtft = formatDurationMs(c.ttftMs);
        const cStream = formatDurationMs(c.streamMs);
        const cSpeed = formatRate(c.speed);
        const rawCallModel = c.responseModel || c.model || '';
        const isCallRerouted = Boolean(c.responseModel && rm.reroutedSet.has(c.responseModel));
        const isCallAlert = Boolean(
          isCallRerouted || (c.responseModel && rm.variantSet.has(c.responseModel))
        );
        const showInlineChip = Boolean(rawCallModel && (callModels.size > 1 || isCallAlert));
        const chipHtml = showInlineChip
          ? `<span class="aq-tt-req-model${isCallRerouted ? ' is-rerouted' : isCallAlert ? ' is-alert' : ''}" title="${escapeHtml(`服务端响应模型：${rawCallModel}`)}">${escapeHtml(rawCallModel)}</span>`
          : '';
        const metricParts = [];
        if (cTtft) metricParts.push(`首字 ${cTtft}`);
        if (cSpeed) {
          metricParts.push(`速率 ${cSpeed}`);
        } else if (c.outTok > 0) {
          metricParts.push(cStream ? `流式 ${cStream} · ${c.outTok} tok` : `短调用 · ${c.outTok} tok`);
        }
        const primaryMetrics = metricParts.join(' · ') || '—';
        const headerHtml = `<div class="aq-tt-req-hdr"><span class="aq-tt-req-name" title="${escapeHtml(title)}">${escapeHtml(title)}${chipHtml}</span><span class="aq-tt-req-metrics">${escapeHtml(primaryMetrics)}</span></div>`;

        const toolList = Array.isArray(c.toolCalls) ? c.toolCalls : [];
        const stageParts = [`第 #${c.callIndex} 次`];
        if (rawCallModel) stageParts.push(`响应 ${rawCallModel}`);
        if (cTtft) stageParts.push(`首字 ${cTtft}`);
        if (cStream) stageParts.push(`流式 ${cStream}`);
        if (c.outTok > 0) stageParts.push(`输出 ${formatTokenCount(c.outTok)}`);
        if (cSpeed) stageParts.push(`速率 ${cSpeed}`);
        const stagesHtml = `<div class="aq-tt-req-stages">${stageParts.map((s) => `<span>${escapeHtml(s)}</span>`).join('')}</div>`;
        const toolsHtml = toolList
          .map((tc) => {
            const dur = tc.durationMs != null ? formatDurationMs(tc.durationMs) || '<1ms' : '未记录';
            return `<div class="aq-tt-tool-row"><span title="${escapeHtml(tc.toolName)}">${escapeHtml(tc.toolName)} · 调用耗时</span><span>${escapeHtml(dur)}</span></div>`;
          })
          .join('');

        return `
          <details class="aq-tt-req-details">
            <summary>${headerHtml}</summary>
            <div class="aq-tt-req-sub">${stagesHtml}${toolsHtml}</div>
          </details>
        `;
      })
      .join('');
    const remaining = Math.max(0, orderedCalls.length - limit);
    const moreBtn =
      remaining > 0
        ? `<button type="button" class="aq-tt-more-btn" data-aq-more-calls="${limit + 20}">显示更早 ${Math.min(20, remaining)} 次</button>`
        : '';
    return rows + moreBtn;
  };
  const callsSummaryHtml =
    callDetails.length > 0
      ? `
        <details class="aq-tt-details">
          <summary>请求明细 ${callDetails.length} 次 · 平均首字 ${firstTok} · 平均速率 ${speed}</summary>
          <div class="aq-tt-details-body" data-aq-calls-body>${renderCallRowsHtml(20)}</div>
        </details>
      `
      : '';

  const thinkingTiers = tiers.filter((t) => t.thinkingTokens > 0);
  const thinkingRowsHtml = thinkingTiers
    .map((t) => {
      const unitPrice = t.cost?.available ? formatUnitPrice(t.cost, 'output') : '未知';
      const amtText = t.cost?.available
        ? `${formatCny(t.cost.componentsCny?.reasoningOutput)}（已包含在输出费用中）`
        : '暂不可算';
      return `<div class="aq-tt-row aq-tt-row-sec"><span class="aq-tt-lbl">${escapeHtml(`思考输出${t.labelSuffix}`)} ${formatTokenCount(t.thinkingTokens)} · ${escapeHtml(unitPrice)}</span><span class="aq-tt-val">${escapeHtml(amtText)}</span></div>`;
    })
    .join('');
  const thinkingHtml =
    Number(turn.thinkingTokens) > 0
      ? `
        <details class="aq-tt-details">
          <summary>显示思考输出 ${formatTokenCount(turn.thinkingTokens)}（已计入输出）</summary>
          <div class="aq-tt-details-body">
            ${thinkingRowsHtml}
            <div class="aq-tt-row aq-tt-row-sec"><span class="aq-tt-lbl">正文 / 工具输出</span><span class="aq-tt-val">${formatTokenCount(turn.responseTokens)}</span></div>
          </div>
        </details>
      `
      : '';

  const cumulativeText = cost.cumulativeAvailable
    ? formatCny(cost.cumulativeCny)
    : Number(cost.cumulativeCny) > 0
      ? `已确认 ${formatCny(cost.cumulativeCny)} · 待确认 ${Number(cost.cumulativePendingTurns) || 1} 轮`
      : '待确认';

  const hasAnthropicUncached =
    Number(turn.uncachedInputTokens) > 0 &&
    (cost.provider === 'anthropic' || (Array.isArray(cost.providers) && cost.providers.includes('anthropic')));
  const anthropicCacheNoteHtml = hasAnthropicUncached
    ? '<span>未区分缓存写入与普通输入，未缓存部分按标准输入计价</span>'
    : '';
  const exchangeRateHtml = cost.exchangeRate
    ? `<span>${escapeHtml(`汇率 1 USD = ${formatExchangeRate(cost.exchangeRate.rate)} CNY · ${cost.exchangeRate.date} · ${cost.exchangeRate.source}${cost.exchangeRate.fallback ? '（内置备用值）' : ''}`)}</span>`
    : '';

  tt.innerHTML = `
    <div class="aq-tt-hdr">
      <span>${escapeHtml(modelLabel)}</span>
      <span class="aq-tt-val">${escapeHtml(headerRightText)}</span>
    </div>
    ${modelSubBarHtml}
    <div class="aq-tt-section">
      <div class="aq-tt-row aq-tt-row-strong"><span class="aq-tt-lbl">输入总量 ${formatTokenCount(turn.inputTokens)}</span><span class="aq-tt-val">${escapeHtml(inputSummaryCostCny == null ? '暂不可算' : formatCny(inputSummaryCostCny))}</span></div>
      ${renderTierRowHtml('未缓存输入', (t) => t.uncachedInputTokens, 'ordinaryInput')}
      ${renderTierRowHtml('缓存输入', (t) => t.cachedInputTokens, 'cachedInput')}
      <div class="aq-tt-row aq-tt-row-ter"><span>缓存命中率 ${cacheHit}</span><span class="aq-tt-val">${formatTokenCount(turn.cachedInputTokens)} / ${formatTokenCount(turn.inputTokens)}</span></div>
      ${renderTierRowHtml('输出', (t) => t.outputTokens, 'output')}
      ${callsSummaryHtml}
      ${thinkingHtml}
    </div>
    <div class="aq-tt-cum">
      <span>累计 Token</span>
      <span class="aq-tt-val">${escapeHtml(formatTokenCount(turn.cumulativeTotalTokens))}</span>
    </div>
    <div class="aq-tt-cum">
      <span>累计费用</span>
      <span class="aq-tt-val">${escapeHtml(cumulativeText)}</span>
    </div>
    <div class="aq-tt-meta">
      <span>${escapeHtml(formatPricingSourceNote(cost))}</span>
      ${anthropicCacheNoteHtml}
      ${exchangeRateHtml}
    </div>
  `;
  const bindCallsPagination = () => {
    const btn = tt.querySelector('[data-aq-more-calls]');
    if (!btn) return;
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const nextLimit = Number(btn.getAttribute('data-aq-more-calls')) || 40;
      const body = tt.querySelector('[data-aq-calls-body]');
      if (!body) return;
      body.innerHTML = renderCallRowsHtml(nextLimit);
      bindCallsPagination();
    });
  };
  bindCallsPagination();
  positionTooltipAbove(tt, lineEl.getBoundingClientRect());
  tt.setAttribute('data-visible', '1');
}

export function scheduleHideTurnTooltip() {
  if (state.turnTooltipHideTimer) clearTimeout(state.turnTooltipHideTimer);
  state.turnTooltipHideTimer = setTimeout(() => {
    state.turnTooltipHideTimer = null;
    const tt = document.getElementById('aq-turn-tooltip');
    if (tt) tt.removeAttribute('data-visible');
    state.turnTooltipAnchor = null;
  }, 120);
}

function resolveTurnUsageHost(turnEl) {
  if (!turnEl) return null;
  if (turnEl.matches?.('[data-turn-content]')) return turnEl;
  const turnContent = turnEl.querySelector?.('[data-turn-content]');
  if (turnContent) return turnContent;
  const contentAnchor =
    turnEl.querySelector?.('[data-testid="agent-response"]') ||
    turnEl.querySelector?.('[data-testid="user-message"]') ||
    turnEl.querySelector?.('[data-testid="agent-loading"]');
  if (contentAnchor?.parentElement && contentAnchor.parentElement !== turnEl) {
    return contentAnchor.parentElement;
  }
  const toolbar = turnEl.querySelector?.('[data-testid="cascade-system-message-toolbar"]');
  const toolbarContainer =
    toolbar?.parentElement && toolbar.parentElement !== turnEl ? toolbar.parentElement : toolbar;
  return toolbarContainer?.parentElement || contentAnchor || turnEl;
}

function resolveTurnToolbarChild(host) {
  const toolbar = host?.querySelector?.('[data-testid="cascade-system-message-toolbar"]');
  if (!toolbar) return null;
  let cur = toolbar;
  while (cur && cur.parentElement !== host) {
    cur = cur.parentElement;
  }
  return cur && cur.parentElement === host ? cur : null;
}

function isTurnLineAtExpectedSlot(host, line) {
  if (!host || !line || line.parentElement !== host) return false;
  const toolbarChild = resolveTurnToolbarChild(host);
  if (toolbarChild && toolbarChild === host.lastElementChild) {
    return line.nextElementSibling === toolbarChild;
  }
  return line === host.lastElementChild;
}

const ASYNC_CHILD_TOOL_NAMES = new Set([
  'invoke_subagent',
  'send_message',
  'swarm',
  'schedule',
  'run_workflow',
  'run_command',
]);

function hasTurnAsyncChildCall(turnData) {
  const details = Array.isArray(turnData?.callDetails) ? turnData.callDetails : [];
  for (let i = 0; i < details.length; i++) {
    const calls = Array.isArray(details[i]?.toolCalls) ? details[i].toolCalls : [];
    for (let j = 0; j < calls.length; j++) {
      if (ASYNC_CHILD_TOOL_NAMES.has(String(calls[j]?.toolName || '').trim())) {
        return true;
      }
    }
  }
  return false;
}

export function hasActiveConversationAsyncWork(cidLower) {
  if (!cidLower) return false;
  if (state.nonDaemonBgTaskCids.has(cidLower)) return true;
  const meta = state.trajMetaById[cidLower];
  return Boolean(
    meta &&
      !meta.killed &&
      (meta.subagentRunning || meta.subagentWaiting || meta.waiting || meta.bgTaskRunning)
  );
}

function getTurnConfirmedPeakMs(cidLower, turnIndex) {
  if (!cidLower || !Number.isInteger(turnIndex) || turnIndex < 0) return 0;
  return state.turnConfirmedPeakMsByKey.get(`${cidLower}:${turnIndex}`) || 0;
}

function recordTurnConfirmedPeakMs(cidLower, turnIndex, elapsedMs) {
  if (!cidLower || !Number.isInteger(turnIndex) || turnIndex < 0 || !(elapsedMs > 0)) return 0;
  const key = `${cidLower}:${turnIndex}`;
  const prev = state.turnConfirmedPeakMsByKey.get(key) || 0;
  const next = Math.max(prev, Math.round(elapsedMs));
  if (next !== prev) {
    if (!state.turnConfirmedPeakMsByKey.has(key) && state.turnConfirmedPeakMsByKey.size >= 32) {
      const oldestKey = state.turnConfirmedPeakMsByKey.keys().next().value;
      if (oldestKey) state.turnConfirmedPeakMsByKey.delete(oldestKey);
    }
    state.turnConfirmedPeakMsByKey.set(key, next);
  }
  return next;
}

export function evaluateConversationLiveTurnContext(cid, turnEls, now = Date.now()) {
  const cleanCid = String(cid || '').trim();
  if (!cleanCid) {
    return {
      running: false,
      confirmed: false,
      waitingAsyncOnly: false,
      mountedTurnEl: null,
      lastTurnData: null,
    };
  }
  const cidLower = cleanCid.toLowerCase();
  const payload = state.turnsPayload;
  const hasSyncedTurns = Boolean(
    payload && payload.cascadeId === cleanCid && Array.isArray(payload.turns) && payload.turns.length > 0
  );
  const turns = hasSyncedTurns ? payload.turns : [];
  const lastTurnData = turns.length > 0 ? turns[turns.length - 1] : null;
  const turnKey = lastTurnData ? `${cidLower}:${lastTurnData.turnIndex}` : `${cidLower}:pending`;
  if (state.liveTurnKey !== turnKey) {
    state.liveTurnKey = turnKey;
    state.liveTurnMainIdleSince = 0;
    state.wasTurnLiveRunning = false;
  }

  const composerBusy = isActiveComposerBusy();
  const opt = state.optimisticRunningById.get(cidLower);
  const hasOptimistic = Boolean(opt && !opt.sawBackendRunning && now < opt.until);

  let mountedTurnEl = null;
  let hasLiveTurnDom = false;
  let hasToolbar = false;
  if (Array.isArray(turnEls) && turnEls.length > 0) {
    const candidateEl = turnEls[turnEls.length - 1];
    if (candidateEl) {
      const liveDom = Boolean(
        candidateEl.querySelector(
          '[data-testid="agent-loading"], [data-testid="ephemeral-tool-status"], [data-testid="tool-group-elapsed"]'
        )
      );
      const toolbar = Boolean(
        candidateEl.querySelector('[data-testid="cascade-system-message-toolbar"]')
      );
      const usageNode = candidateEl.querySelector('[data-aq-turn-usage]');
      const renderedIdx = usageNode
        ? Number.parseInt(usageNode.getAttribute('data-aq-turn-usage') || '', 10)
        : -1;
      let isStaleOrOffscreenDom = false;
      if (!liveDom) {
        if (toolbar && (!lastTurnData || Number(lastTurnData.calls || 0) === 0)) {
          isStaleOrOffscreenDom = true;
        } else if (hasSyncedTurns) {
          const offset = computeTurnPairingOffset(turnEls.length, turns.length);
          if (offset + turnEls.length - 1 !== turns.length - 1) {
            isStaleOrOffscreenDom = true;
          } else if (
            Number.isInteger(renderedIdx) &&
            renderedIdx >= 0 &&
            renderedIdx < Number(lastTurnData.turnIndex)
          ) {
            isStaleOrOffscreenDom = true;
          }
        }
      }
      if (!isStaleOrOffscreenDom) {
        mountedTurnEl = candidateEl;
        hasLiveTurnDom = liveDom;
        hasToolbar = toolbar;
      }
    }
  }

  const lastRecordedEndMs =
    lastTurnData && Number(lastTurnData.startTsMs) > 0
      ? Number(lastTurnData.startTsMs) + (Number(lastTurnData.wallDurationMs) || 0)
      : 0;
  const trajMeta = state.trajMetaById[cidLower];
  const trajMainRunning = Boolean(trajMeta && !trajMeta.killed && trajMeta.running);

  if (
    hasLiveTurnDom ||
    (!hasToolbar && (composerBusy || hasOptimistic || trajMainRunning))
  ) {
    state.liveTurnMainIdleSince = 0;
    return {
      running: true,
      confirmed: true,
      waitingAsyncOnly: false,
      mountedTurnEl,
      lastTurnData,
    };
  }

  if (hasActiveConversationAsyncWork(cidLower)) {
    return {
      running: true,
      confirmed: true,
      waitingAsyncOnly: true,
      mountedTurnEl,
      lastTurnData,
    };
  }

  if (lastTurnData && hasTurnAsyncChildCall(lastTurnData)) {
    if (!state.liveTurnMainIdleSince) {
      if (state.wasTurnLiveRunning || (lastRecordedEndMs > 0 && now - lastRecordedEndMs < 5_000)) {
        state.liveTurnMainIdleSince = now;
        if (!document.hidden) {
          void refreshTrajectoryMetadata(false, 150);
        }
      }
    }
    if (
      state.liveTurnMainIdleSince > 0 &&
      state.trajFetchedAt < state.liveTurnMainIdleSince &&
      now - state.liveTurnMainIdleSince < 2_500
    ) {
      return {
        running: true,
        confirmed: false,
        waitingAsyncOnly: true,
        mountedTurnEl,
        lastTurnData,
      };
    }
  }

  return {
    running: false,
    confirmed: false,
    waitingAsyncOnly: false,
    mountedTurnEl,
    lastTurnData,
  };
}

export function stopLiveTurnTimer() {
  if (state.liveTurnTimer) {
    clearInterval(state.liveTurnTimer);
    state.liveTurnTimer = null;
  }
}

function tickLiveTurnUsageLine() {
  const cid = extractCascadeId();
  const payload = state.turnsPayload;
  const turns = Array.isArray(payload?.turns) ? payload.turns : [];
  if (!cid || !payload || payload.cascadeId !== cid || turns.length === 0) {
    stopLiveTurnTimer();
    return;
  }
  const turnEls = findTurnRows();
  const now = Date.now();
  const liveCtx = evaluateConversationLiveTurnContext(cid, turnEls, now);
  if (liveCtx.waitingAsyncOnly && !document.hidden && now - state.trajFetchedAt >= 4_000) {
    void refreshTrajectoryMetadata(false, 3_500);
  }
  if (!liveCtx.running) {
    stopLiveTurnTimer();
    scheduleRender({ turns: true });
    return;
  }
  const cidLower = cid.toLowerCase();
  const lastTurnData = liveCtx.lastTurnData;
  let peakMs = lastTurnData ? getTurnConfirmedPeakMs(cidLower, lastTurnData.turnIndex) : 0;
  if (
    liveCtx.confirmed &&
    lastTurnData &&
    Number(lastTurnData.startTsMs) > 0 &&
    now > Number(lastTurnData.startTsMs)
  ) {
    peakMs = recordTurnConfirmedPeakMs(
      cidLower,
      lastTurnData.turnIndex,
      now - Number(lastTurnData.startTsMs)
    );
  }
  if (!liveCtx.mountedTurnEl || !lastTurnData) {
    stopLiveTurnTimer();
    return;
  }
  const line = liveCtx.mountedTurnEl.querySelector('[data-aq-turn-usage]');
  if (!line) {
    scheduleRender({ turns: true });
    return;
  }
  if (line.getAttribute('data-aq-turn-live') !== '1') {
    line.setAttribute('data-aq-turn-live', '1');
  }
  const hasModelAlert = formatTurnResponseModel(lastTurnData).alert;
  if (hasModelAlert) {
    if (line.getAttribute('data-aq-model-alert') !== '1') line.setAttribute('data-aq-model-alert', '1');
  } else if (line.hasAttribute('data-aq-model-alert')) {
    line.removeAttribute('data-aq-model-alert');
  }
  const summary = formatTurnSummary(lastTurnData, {
    liveRunning: true,
    nowMs: now,
    minWallDurationMs: peakMs,
  });
  if (line.textContent !== summary) {
    line.textContent = summary;
  }
}

function syncLiveTurnTimer(shouldRun) {
  if (!shouldRun || document.hidden || state.disposed) {
    stopLiveTurnTimer();
    return;
  }
  if (state.liveTurnTimer) return;
  state.liveTurnTimer = setInterval(() => {
    if (state.disposed || document.hidden) {
      stopLiveTurnTimer();
      return;
    }
    tickLiveTurnUsageLine();
  }, 1000);
}

function mountTurnLine(
  turnEl,
  turnData,
  { liveRunning = false, nowMs = 0, minWallDurationMs = 0 } = {}
) {
  const host = resolveTurnUsageHost(turnEl);
  if (!host) return null;

  // Deduplicate across the whole turn container so streaming->completed host transitions never leave a second line behind
  const existingLines = [...turnEl.querySelectorAll('[data-aq-turn-usage]')];
  let line = existingLines[0] || null;
  for (let i = 1; i < existingLines.length; i++) {
    existingLines[i].remove();
  }

  if (!line) {
    line = document.createElement('div');
    line.setAttribute('role', 'status');
    line.setAttribute('tabindex', '0');
    bindTooltipTrigger(line, {
      tooltipId: 'aq-turn-tooltip',
      delayMs: TURN_TOOLTIP_DELAY_MS,
      showTimerKey: 'turnTooltipShowTimer',
      hideTimerKey: 'turnTooltipHideTimer',
      anchorKey: 'turnTooltipAnchor',
      showFn: showTurnTooltip,
      hideFn: scheduleHideTurnTooltip,
    });
  }

  const idxAttr = String(turnData.turnIndex);
  if (line.getAttribute('data-aq-turn-usage') !== idxAttr) {
    line.setAttribute('data-aq-turn-usage', idxAttr);
  }
  const wasLive = line.getAttribute('data-aq-turn-live') === '1';
  if (liveRunning) {
    if (!wasLive) line.setAttribute('data-aq-turn-live', '1');
  } else if (wasLive) {
    line.removeAttribute('data-aq-turn-live');
  }

  const toolbarChild = resolveTurnToolbarChild(host);
  if (toolbarChild && toolbarChild === host.lastElementChild) {
    if (line.parentElement !== host || line.nextElementSibling !== toolbarChild) {
      host.insertBefore(line, toolbarChild);
    }
  } else if (line.parentElement !== host || line !== host.lastElementChild) {
    // Keep the live metrics row at the bottom below any active Working indicator until the toolbar mounts last
    host.appendChild(line);
  }

  line.__aqTurnData = turnData;
  line.__aqRenderedTurnRef = turnData;
  const hasModelAlert = formatTurnResponseModel(turnData).alert;
  if (hasModelAlert) {
    if (line.getAttribute('data-aq-model-alert') !== '1') line.setAttribute('data-aq-model-alert', '1');
  } else if (line.hasAttribute('data-aq-model-alert')) {
    line.removeAttribute('data-aq-model-alert');
  }
  const summary = formatTurnSummary(turnData, {
    liveRunning,
    nowMs,
    minWallDurationMs,
  });
  if (line.textContent !== summary) {
    line.textContent = summary;
  }
  if (
    wasLive !== liveRunning &&
    state.turnTooltipAnchor === line &&
    document.getElementById('aq-turn-tooltip')?.getAttribute('data-visible') === '1'
  ) {
    showTurnTooltip(line);
  }
  return line;
}

function isTurnRowElement(ch) {
  return (
    ch?.tagName === 'DIV' &&
    Boolean(
      ch.querySelector('[data-turn-content]') ||
        ch.querySelector('[data-testid="agent-response"]') ||
        ch.querySelector('[data-testid="user-message"]') ||
        ch.querySelector('[data-testid="cascade-system-message-toolbar"]')
    )
  );
}

export function findTurnRows() {
  const quotableRoot = document.querySelector('[data-quotable-root]');
  if (quotableRoot) {
    for (const child of quotableRoot.children) {
      if (child.tagName === 'DIV') {
        const rows = [...child.children].filter(isTurnRowElement);
        if (rows.length > 0) return rows;
      }
    }
  }
  const anchor =
    document.querySelector('[data-turn-content]') ||
    document.querySelector('[data-testid="agent-response"]') ||
    document.querySelector('[data-testid="cascade-system-message-toolbar"]');
  const row = anchor?.closest?.('.flex.items-start');
  const listParent = row?.parentElement;
  if (listParent) {
    return [...listParent.children].filter(isTurnRowElement);
  }
  return [...document.querySelectorAll('[data-turn-content]')];
}

export function renderTurnUsageLines(sharedCid, sharedTurnEls, sharedLiveCtx) {
  const payload = state.turnsPayload;
  const currentId = sharedCid !== undefined ? sharedCid : extractCascadeId();
  const turns = Array.isArray(payload?.turns) ? payload.turns : [];
  if (!currentId || !payload || payload.cascadeId !== currentId || turns.length === 0) {
    stopLiveTurnTimer();
    document.querySelectorAll('[data-aq-turn-usage]').forEach((el) => el.remove());
    return;
  }

  const turnEls = Array.isArray(sharedTurnEls) ? sharedTurnEls : findTurnRows();
  if (turnEls.length === 0) {
    stopLiveTurnTimer();
    return;
  }

  const now = Date.now();
  const cidLower = currentId.toLowerCase();
  const liveCtx = sharedLiveCtx || evaluateConversationLiveTurnContext(currentId, turnEls, now);
  if (
    liveCtx.running &&
    liveCtx.confirmed &&
    liveCtx.lastTurnData &&
    Number(liveCtx.lastTurnData.startTsMs) > 0 &&
    now > Number(liveCtx.lastTurnData.startTsMs)
  ) {
    recordTurnConfirmedPeakMs(
      cidLower,
      liveCtx.lastTurnData.turnIndex,
      now - Number(liveCtx.lastTurnData.startTsMs)
    );
  }
  if (state.wasTurnLiveRunning && !liveCtx.running && !document.hidden) {
    scheduleQuotaForceRefresh(1500);
  }
  state.wasTurnLiveRunning = liveCtx.running;

  const offset = computeTurnPairingOffset(turnEls.length, turns.length);
  const activeLines = new Set();
  let mountedLatestLive = false;

  for (let i = 0; i < turnEls.length; i++) {
    const turnEl = turnEls[i];
    const turnData = turns[offset + i] || null;
    const isLatestTurn =
      i === turnEls.length - 1 &&
      offset + i === turns.length - 1 &&
      turnEl === liveCtx.mountedTurnEl;
    const liveRunning = Boolean(isLatestTurn && turnData && liveCtx.running);
    if (liveRunning) mountedLatestLive = true;
    const minWallDurationMs = turnData ? getTurnConfirmedPeakMs(cidLower, turnData.turnIndex) : 0;

    const effectiveCompleted = liveRunning ? false : Boolean(turnData?.completed);
    if (turnData && (turnData.totalTokens > 0 || !effectiveCompleted || payload.hasData)) {
      if (!payload.hasData && effectiveCompleted && turnData.totalTokens <= 0) {
        turnEl.querySelectorAll('[data-aq-turn-usage]').forEach((el) => el.remove());
        continue;
      }
      const fastExisting = turnEl.querySelector('[data-aq-turn-usage]');
      const fastHost = resolveTurnUsageHost(turnEl);
      if (
        effectiveCompleted &&
        minWallDurationMs <= (Number(turnData.wallDurationMs) || 0) &&
        fastExisting &&
        fastExisting.getAttribute('data-aq-turn-live') !== '1' &&
        fastExisting.__aqRenderedTurnRef === turnData &&
        fastExisting.getAttribute('data-aq-turn-usage') === String(turnData.turnIndex) &&
        fastHost &&
        isTurnLineAtExpectedSlot(fastHost, fastExisting)
      ) {
        activeLines.add(fastExisting);
        continue;
      }
      activeLines.add(
        mountTurnLine(turnEl, turnData, {
          liveRunning,
          nowMs: now,
          minWallDurationMs,
        })
      );
    } else {
      turnEl.querySelectorAll('[data-aq-turn-usage]').forEach((el) => el.remove());
    }
  }
  document.querySelectorAll('[data-aq-turn-usage]').forEach((el) => {
    if (!activeLines.has(el)) el.remove();
  });
  syncLiveTurnTimer(mountedLatestLive);
}

const THINKING_SOURCE_OPTIONS = [
  { id: 'auto', label: 'auto' },
  { id: 'ai-brief', label: 'AI 简述' },
  { id: 'ai-translate', label: 'AI 翻译' },
  { id: 'google', label: 'Google 翻译' },
  { id: 'deepl', label: 'DeepL 翻译' },
  { id: 'bing', label: 'Bing 翻译' },
  { id: 'youdao', label: '有道翻译' },
];
const LEGACY_CLIENT_THINKING_SOURCES = {
  'easydict-ai-brief': 'ai-brief',
  'easydict-builtin-ai': 'ai-translate',
  'easydict-google': 'google',
  'web-google': 'google',
  'easydict-deepl': 'deepl',
  'easydict-bing': 'bing',
  'easydict-youdao': 'youdao',
};
const THINKING_SOURCE_IDS = new Set(THINKING_SOURCE_OPTIONS.map((o) => o.id));

export function sanitizeClientThinkingSource(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  const mapped = LEGACY_CLIENT_THINKING_SOURCES[clean] || clean;
  return THINKING_SOURCE_IDS.has(mapped) ? mapped : 'auto';
}

// ---- Running Turn Native Thinking Translate Button & Card ----

const THINKING_AUTO_POLL_MS = 2200;

function fastTextSig(str) {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = (Math.imul(h2, 33) ^ c) | 0;
  }
  return `${str.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function saveClientThinkingSourcePref(nextSource, { notifyDaemon = true } = {}) {
  const clean = sanitizeClientThinkingSource(nextSource);
  state.thinkingSourcePref = clean;
  try {
    if (clean === 'auto') {
      localStorage.removeItem('aq_thinking_source_v1');
    } else {
      localStorage.setItem('aq_thinking_source_v1', clean);
    }
  } catch {}
  if (notifyDaemon) {
    sendUiPrefsAction({ type: 'set-thinking-source', source: clean });
  }
  return clean;
}

function stopThinkingAutoTimers() {
  if (state.thinkingAutoTimer) {
    clearInterval(state.thinkingAutoTimer);
    state.thinkingAutoTimer = null;
  }
}

function clearHostMarkOnElement(el) {
  if (!el) return;
  el.removeAttribute('data-aq-thinking-host');
  el.removeAttribute('data-aq-thinking-inline');
}

function closeThinkingTranslateCard({ notifyDaemon = true } = {}) {
  const ts = state.thinkingTranslate;
  stopThinkingAutoTimers();
  ts.open = false;
  ts.loading = false;
  ts.switchingSource = false;
  ts.showOriginal = false;
  ts.requestId = '';
  ts.lastUploadedClientSig = '';
  ts.hasOriginal = false;
  ts.sourceText = '';
  ts.translatedText = '';
  ts.translatedSourceText = '';
  ts.activeSourcePref = '';
  ts.providerLabel = '';
  ts.error = '';
  ts.errorRetryAfter = 0;
  ts.empty = false;
  if (ts.cardEl) {
    ts.cardEl.remove();
    ts.cardEl = null;
  }
  ts.cardParts = null;
  if (notifyDaemon) {
    callDaemon('thinking', { type: 'close' });
  }
  syncThinkingHelperDomContent();
}

function detachThinkingHelperDom() {
  const ts = state.thinkingTranslate;
  if (ts.btnEl) ts.btnEl.remove();
  if (ts.cardEl) ts.cardEl.remove();
  clearHostMarkOnElement(ts.hostEl);
  ts.hostEl = null;
}

export function resetThinkingTranslateState() {
  const ts = state.thinkingTranslate;
  const wasOpen = ts.open;
  stopThinkingAutoTimers();
  if (ts.btnEl) {
    ts.btnEl.remove();
    ts.btnEl = null;
  }
  if (ts.cardEl) {
    ts.cardEl.remove();
    ts.cardEl = null;
  }
  clearHostMarkOnElement(ts.hostEl);
  ts.cardParts = null;
  ts.hostEl = null;
  ts.cascadeId = '';
  ts.turnKey = '';
  ts.requestId = '';
  ts.open = false;
  ts.loading = false;
  ts.switchingSource = false;
  ts.showOriginal = false;
  ts.stepIdx = -1;
  ts.thinkingCount = 0;
  ts.lastUploadedClientSig = '';
  ts.hasOriginal = false;
  ts.sourceText = '';
  ts.translatedText = '';
  ts.translatedSourceText = '';
  ts.activeSourcePref = '';
  ts.providerLabel = '';
  ts.error = '';
  ts.errorRetryAfter = 0;
  ts.empty = false;
  if (wasOpen) {
    callDaemon('thinking', { type: 'close' });
  }
  document.querySelectorAll('[data-aq-thinking-btn], [data-aq-thinking-card]').forEach((el) => el.remove());
  document
    .querySelectorAll('[data-aq-thinking-host], [data-aq-thinking-inline]')
    .forEach((el) => clearHostMarkOnElement(el));
}

function isCompactThinkingDiv(el) {
  if (!el || el.tagName !== 'DIV' || el.hasAttribute('data-testid') || el.hasAttribute('data-step-index')) {
    return false;
  }
  if (el.parentElement && !el.parentElement.hasAttribute('data-step-rows')) return false;
  if (el.querySelector('button:not([data-aq-thinking-btn]):not(.aq-think-card-act)')) return false;
  const cls = String(el.className || '');
  if (!cls.includes('tabular-nums') || !cls.includes('select-none')) return false;
  const firstChild = el.firstElementChild;
  const text = String((firstChild && !firstChild.hasAttribute('data-aq-thinking-btn') ? firstChild.textContent : el.textContent) || '').trim();
  return /^(?:Thinking|思考)/i.test(text);
}

function resolveButtonAnchor(btn) {
  const parent = btn?.parentElement;
  if (!parent) return null;
  const pCls = String(parent.className || '');
  if (pCls.includes('flex') && !pCls.includes('flex-col')) {
    return { mode: 'inline', host: parent, triggerBtn: null };
  }
  return { mode: 'collapsible', host: parent, triggerBtn: btn };
}

function findRunningThinkingAnchor(turnEl) {
  if (!turnEl) return null;
  const candidates = turnEl.querySelectorAll(
    'button[data-testid="thinking-collapsible-trigger"], button[data-testid="tool-group-collapsible"], [data-testid="ephemeral-tool-status"], [data-step-rows] > div'
  );
  let picked = null;
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (el.tagName === 'BUTTON') {
      if (el.classList.contains('hidden')) continue;
      const resolved = resolveButtonAnchor(el);
      if (resolved) picked = resolved;
    } else if (el.getAttribute('data-testid') === 'ephemeral-tool-status' || isCompactThinkingDiv(el)) {
      picked = { mode: 'inline', host: el, triggerBtn: null };
    }
  }
  if (picked) return picked;

  const workedBtns = turnEl.querySelectorAll('button[data-testid="worked-for-collapsible"]');
  for (let i = workedBtns.length - 1; i >= 0; i--) {
    const btn = workedBtns[i];
    if (!btn.classList.contains('hidden')) {
      const resolved = resolveButtonAnchor(btn);
      if (resolved) return resolved;
    }
  }

  const loadingEl = turnEl.querySelector('[data-testid="agent-loading"]');
  if (loadingEl) {
    return { mode: 'inline', host: loadingEl, triggerBtn: null };
  }
  return null;
}

function extractLiveTurnThinkingFromPage(turnEl) {
  if (!turnEl) return null;
  let latestText = '';
  let latestStepIdx = -1;
  const seenSteps = new Set();
  const stepTexts = new Set();
  const seenStepArrays = new Set();
  const standaloneFibers = new Set();

  const inspectStep = (s) => {
    if (s?.step?.case !== 'plannerResponse') return;
    const val = s.step.value;
    const txt = String(val?.rawThinking || val?.thinking || '').trim();
    if (!txt) return;
    stepTexts.add(txt);
    const rawIdx = Number(s?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
    const hasIdx = Number.isInteger(rawIdx) && rawIdx >= 0;
    seenSteps.add(hasIdx ? `i:${rawIdx}` : s);
    if (hasIdx) {
      if (rawIdx >= latestStepIdx) {
        latestStepIdx = rawIdx;
        latestText = txt;
      }
    } else {
      latestText = txt;
      latestStepIdx = -1;
    }
  };

  try {
    const probeNodes = turnEl.querySelectorAll(
      '[data-step-rows], [data-testid="thinking-collapsible-trigger"], [data-testid="tool-group-collapsible"], [data-testid="worked-for-collapsible"], [data-testid="ephemeral-tool-status"]'
    );

    for (let i = 0; i < probeNodes.length; i++) {
      let cur = getReactFiberFromElement(probeNodes[i]);
      let guard = 0;
      let belongsToStepArray = false;
      let standaloneMatch = null;

      while (cur && guard++ < 28) {
        if (cur.stateNode === turnEl) break;
        const props = cur.memoizedProps;
        if (props && typeof props === 'object') {
          const stepArr = Array.isArray(props.segment?.steps)
            ? props.segment.steps
            : Array.isArray(props.steps)
              ? props.steps
              : null;
          if (stepArr) {
            belongsToStepArray = true;
            if (!seenStepArrays.has(stepArr)) {
              seenStepArrays.add(stepArr);
              for (let j = 0; j < stepArr.length; j++) inspectStep(stepArr[j]);
            }
          } else if (!standaloneMatch && typeof props.thinking === 'string' && props.thinking.trim()) {
            const rawIdx = Number(props.metadata?.sourceTrajectoryStepInfo?.stepIndex);
            standaloneMatch = {
              fiber: cur,
              text: props.thinking.trim(),
              stepIdx: Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : -1,
            };
          }
        }
        cur = cur.return;
      }

      if (standaloneMatch && (!belongsToStepArray || !stepTexts.has(standaloneMatch.text))) {
        if (standaloneMatch.stepIdx >= 0) {
          seenSteps.add(`i:${standaloneMatch.stepIdx}`);
          if (standaloneMatch.stepIdx >= latestStepIdx) {
            latestStepIdx = standaloneMatch.stepIdx;
            latestText = standaloneMatch.text;
          }
        } else {
          standaloneFibers.add(standaloneMatch.fiber);
          latestText = standaloneMatch.text;
          latestStepIdx = -1;
        }
      }
    }
  } catch {}

  let totalCount = seenSteps.size + standaloneFibers.size;
  if (!latestText) {
    const domEditors = turnEl.querySelectorAll(
      '[data-testid="thinking-collapsible-trigger"] ~ div .cursor-edit'
    );
    if (domEditors.length > 0) {
      const txt = String(domEditors[domEditors.length - 1].textContent || '').trim();
      if (txt) {
        latestText = txt;
        latestStepIdx = -1;
        totalCount = Math.max(totalCount, domEditors.length);
      }
    }
  }

  if (!latestText) return null;
  return {
    text: latestText,
    thinkingCount: Math.max(1, totalCount),
    stepIdx: latestStepIdx,
  };
}

function formatThinkingDisplayHtml(raw) {
  const paragraphs = String(raw || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return '';
  return paragraphs
    .map((para) => {
      const escaped = escapeHtml(para).replace(
        /`([^`\n]{1,120})`/g,
        '<code class="aq-think-code">$1</code>'
      );
      return `<div class="aq-think-para">${escaped}</div>`;
    })
    .join('');
}

function ensureThinkingCardParts() {
  const ts = state.thinkingTranslate;
  if (ts.cardEl && ts.cardParts) return ts.cardParts;

  const card = document.createElement('div');
  card.setAttribute('data-aq-thinking-card', '1');

  const hdr = document.createElement('div');
  hdr.className = 'aq-think-card-hdr';

  const metaWrap = document.createElement('span');
  metaWrap.className = 'aq-think-card-meta-wrap';
  const liveDot = document.createElement('span');
  liveDot.className = 'aq-think-live-dot';
  liveDot.title = '展开期间自动同步最新思维链';
  const hdrSpinner = document.createElement('span');
  hdrSpinner.className = 'aq-think-hdr-spinner';
  hdrSpinner.setAttribute('aria-hidden', 'true');
  hdrSpinner.hidden = true;
  const metaText = document.createElement('span');
  metaText.className = 'aq-think-card-meta';
  metaWrap.append(liveDot, hdrSpinner, metaText);

  const actions = document.createElement('span');
  actions.className = 'aq-think-card-actions';

  const selectEl = document.createElement('select');
  selectEl.className = 'aq-think-src-select';
  selectEl.setAttribute('data-aq-think-src', '1');
  selectEl.title = '选择翻译来源';
  selectEl.setAttribute('aria-label', '选择翻译来源');
  for (let i = 0; i < THINKING_SOURCE_OPTIONS.length; i++) {
    const opt = document.createElement('option');
    opt.value = THINKING_SOURCE_OPTIONS[i].id;
    opt.textContent = THINKING_SOURCE_OPTIONS[i].label;
    selectEl.appendChild(opt);
  }
  selectEl.addEventListener('click', (ev) => ev.stopPropagation());
  selectEl.addEventListener('change', (ev) => {
    ev.stopPropagation();
    const nextSrc = saveClientThinkingSourcePref(selectEl.value, { notifyDaemon: true });
    ts.showOriginal = false;
    ts.translatedSourceText = '';
    ts.switchingSource = true;
    triggerLatestThinkingTranslate({ force: true, explicitSource: nextSrc });
  });

  const origBtn = document.createElement('button');
  origBtn.type = 'button';
  origBtn.className = 'aq-think-card-act';
  origBtn.setAttribute('data-aq-think-act', 'toggle-orig');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'aq-think-card-act';
  closeBtn.setAttribute('data-aq-think-act', 'close');
  closeBtn.title = '收起';
  closeBtn.setAttribute('aria-label', '收起');
  closeBtn.textContent = '×';

  actions.append(selectEl, origBtn, closeBtn);
  hdr.append(metaWrap, actions);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'aq-think-card-body';

  card.append(hdr, bodyEl);
  card.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const actBtn = ev.target?.closest?.('[data-aq-think-act]');
    if (!actBtn) return;
    ev.preventDefault();
    const act = actBtn.getAttribute('data-aq-think-act');
    if (act === 'close') {
      closeThinkingTranslateCard();
    } else if (act === 'toggle-orig') {
      ts.showOriginal = !ts.showOriginal;
      if (ts.showOriginal) {
        if (!ts.sourceText) {
          triggerLatestThinkingTranslate({ force: true });
        } else {
          syncThinkingHelperDomContent();
        }
      } else {
        const curPref = sanitizeClientThinkingSource(state.thinkingSourcePref);
        const needsRetranslate =
          !ts.translatedText ||
          ts.translatedSourceText !== ts.sourceText ||
          ts.activeSourcePref !== curPref;
        if (needsRetranslate) {
          if (ts.translatedText) ts.switchingSource = true;
          triggerLatestThinkingTranslate({ force: true });
        } else {
          syncThinkingHelperDomContent();
        }
      }
    }
  });

  ts.cardEl = card;
  ts.cardParts = { card, liveDot, hdrSpinner, metaText, selectEl, origBtn, bodyEl };
  return ts.cardParts;
}

export function syncThinkingHelperDomContent() {
  const ts = state.thinkingTranslate;
  const btn = ts.btnEl;
  const showPrimarySpinner =
    ts.loading && (ts.showOriginal ? !ts.sourceText : !ts.translatedText || ts.switchingSource);
  if (btn) {
    if (showPrimarySpinner) {
      btn.setAttribute('data-loading', '1');
    } else {
      btn.removeAttribute('data-loading');
    }
    if (ts.open) {
      btn.setAttribute('data-active', '1');
    } else {
      btn.removeAttribute('data-active');
    }
    const tipLabel = ts.open ? '收起实时思维链' : '查看实时思维链';
    btn.title = tipLabel;
    btn.setAttribute('aria-label', tipLabel);
    const nextBtnHtml = showPrimarySpinner
      ? '<span class="aq-think-spinner" aria-hidden="true"></span>'
      : '<svg class="aq-think-btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.1 3.8l1.15 3.35 3.35 1.15-3.35 1.15L7.1 12.8 5.95 9.45 2.6 8.3l3.35-1.15L7.1 3.8Z"/><path d="M12.5 2.9l.45 1.35 1.35.45-1.35.45-.45 1.35-.45-1.35-1.35-.45 1.35-.45.45-1.35Z"/></svg>';
    if (btn.__aqHtml !== nextBtnHtml) {
      btn.innerHTML = nextBtnHtml;
      btn.__aqHtml = nextBtnHtml;
    }
  }

  if (!ts.open) {
    if (ts.cardEl) {
      ts.cardEl.remove();
    }
    return;
  }

  const parts = ensureThinkingCardParts();
  const curSource = sanitizeClientThinkingSource(state.thinkingSourcePref);
  if (document.activeElement !== parts.selectEl && parts.selectEl.value !== curSource) {
    parts.selectEl.value = curSource;
  }

  const showHdrSpinner = showPrimarySpinner;
  parts.liveDot.hidden = showHdrSpinner;
  parts.hdrSpinner.hidden = !showHdrSpinner;
  if (ts.loading && !showHdrSpinner) {
    parts.liveDot.setAttribute('data-syncing', '1');
  } else {
    parts.liveDot.removeAttribute('data-syncing');
  }

  const metaParts = ['实时思维链'];
  if (ts.thinkingCount > 0) metaParts.push(`第 ${ts.thinkingCount} 条`);
  if (ts.switchingSource && ts.loading) {
    metaParts.push('切换翻译中…');
  } else if (ts.showOriginal) {
    metaParts.push('原文');
  } else if (ts.error && !ts.empty) {
    metaParts.push('请求异常');
  } else if (ts.providerLabel) {
    metaParts.push(ts.providerLabel);
  } else if (ts.loading) {
    metaParts.push('同步中…');
  }
  const nextMeta = metaParts.join(' · ');
  if (parts.metaText.textContent !== nextMeta) {
    parts.metaText.textContent = nextMeta;
  }

  const canToggleOrig = Boolean(
    ts.hasOriginal ||
      (ts.sourceText && ts.sourceText !== ts.translatedText) ||
      (ts.showOriginal && ts.sourceText)
  );
  parts.origBtn.hidden = !canToggleOrig;
  if (canToggleOrig) {
    const isBrief =
      String(ts.providerLabel || '').startsWith('AI 简述') || curSource === 'ai-brief';
    const nextOrigLabel = ts.showOriginal ? (isBrief ? '看简述' : '看译文') : '看原文';
    if (parts.origBtn.textContent !== nextOrigLabel) {
      parts.origBtn.textContent = nextOrigLabel;
    }
  }

  let bodyText = '';
  let isMuted = false;
  let isError = false;
  if (ts.showOriginal) {
    bodyText = ts.sourceText || '正在获取实时思考原文…';
    isMuted = !ts.sourceText;
  } else if (ts.error && !ts.empty) {
    bodyText = ts.error;
    isError = true;
  } else if (ts.translatedText) {
    bodyText = ts.translatedText;
  } else if (ts.empty) {
    bodyText = ts.error || '当前轮次暂未生成思考内容，生成后将自动刷新显示';
    isMuted = true;
  } else {
    bodyText = '正在获取实时思维链…';
    isMuted = true;
  }

  if (isMuted) parts.bodyEl.setAttribute('data-muted', '1');
  else parts.bodyEl.removeAttribute('data-muted');
  if (isError) parts.bodyEl.setAttribute('data-error', '1');
  else parts.bodyEl.removeAttribute('data-error');
  if (ts.switchingSource && ts.loading) parts.bodyEl.setAttribute('data-switching', '1');
  else parts.bodyEl.removeAttribute('data-switching');

  const rawBodyKey = `${isMuted ? 1 : 0}|${isError ? 1 : 0}|${bodyText}`;
  if (parts.bodyEl.__aqRawKey !== rawBodyKey) {
    parts.bodyEl.__aqRawKey = rawBodyKey;
    parts.bodyEl.innerHTML = formatThinkingDisplayHtml(bodyText);
  }
}

function ensureThinkingAutoRefreshTimer() {
  if (state.thinkingAutoTimer || state.disposed) return;
  state.thinkingAutoTimer = setInterval(() => {
    if (state.disposed || !state.thinkingTranslate.open) {
      stopThinkingAutoTimers();
      return;
    }
    if (!document.hidden) {
      triggerLatestThinkingTranslate({ force: false });
    }
  }, THINKING_AUTO_POLL_MS);
}

function resolveActiveRunningTurnKey(cid) {
  const payload = state.turnsPayload;
  if (payload && payload.cascadeId === cid && Array.isArray(payload.turns) && payload.turns.length > 0) {
    const last = payload.turns[payload.turns.length - 1];
    return `${cid}:t${Number(last?.turnIndex ?? payload.turns.length - 1)}`;
  }
  return '';
}

export function triggerLatestThinkingTranslate({ force = false, explicitSource = '' } = {}) {
  const cid = extractCascadeId();
  const turnEls = findTurnRows();
  const liveCtx = evaluateConversationLiveTurnContext(cid, turnEls);
  const mountedTurnEl = liveCtx.mountedTurnEl;
  const ts = state.thinkingTranslate;
  if (!liveCtx.running || (ts.cascadeId && ts.cascadeId !== cid)) {
    if (ts.cascadeId && ts.cascadeId !== cid) {
      resetThinkingTranslateState();
    }
    if (!liveCtx.running) {
      resetThinkingTranslateState();
      return;
    }
  }
  if (!mountedTurnEl && !ts.open && !force) return;
  if (typeof window.__aqRpc !== 'function') return;
  if (ts.loading && !force) return;
  const onlyOriginal = Boolean(ts.showOriginal && !explicitSource);
  if (!force && !onlyOriginal && ts.error && !ts.empty && Date.now() < ts.errorRetryAfter) return;

  const sourcePref = sanitizeClientThinkingSource(explicitSource || state.thinkingSourcePref);
  ts.cascadeId = cid;
  ts.open = true;
  ensureThinkingAutoRefreshTimer();

  let clientPayload = null;
  if (mountedTurnEl) {
    const liveThinking = extractLiveTurnThinkingFromPage(mountedTurnEl);
    if (liveThinking && liveThinking.text) {
      const sig = fastTextSig(liveThinking.text);
      if (sig === ts.lastUploadedClientSig) {
        clientPayload = {
          sameSig: sig,
          stepIdx: liveThinking.stepIdx,
          thinkingCount: liveThinking.thinkingCount,
        };
      } else {
        ts.lastUploadedClientSig = sig;
        clientPayload = {
          sig,
          text: liveThinking.text,
          stepIdx: liveThinking.stepIdx,
          thinkingCount: liveThinking.thinkingCount,
        };
      }
    }
  }

  state.thinkingReqSeq += 1;
  const reqId = `th-${Date.now()}-${state.thinkingReqSeq}`;
  ts.requestId = reqId;
  ts.loading = true;
  if (force) {
    ts.error = '';
  }

  renderRunningThinkingHelper(cid, turnEls, liveCtx);

  try {
    callDaemon('thinking', {
      type: 'translate',
      requestId: reqId,
      cascadeId: cid,
      source: sourcePref,
      force: Boolean(force),
      onlyOriginal,
      clientThinking: clientPayload,
    });
  } catch (err) {
    ts.loading = false;
    ts.switchingSource = false;
    ts.error = String(err?.message || '发送翻译请求失败');
    syncThinkingHelperDomContent();
  }
}

export function renderRunningThinkingHelper(sharedCid, sharedTurnEls, sharedLiveCtx) {
  const ts = state.thinkingTranslate;
  const cid = sharedCid !== undefined ? sharedCid : extractCascadeId();
  if (!cid) {
    if (ts.btnEl || ts.cardEl || ts.open || ts.hostEl) {
      resetThinkingTranslateState();
    }
    return;
  }

  if (ts.cascadeId && ts.cascadeId !== cid) {
    resetThinkingTranslateState();
  }

  const turnEls = Array.isArray(sharedTurnEls) ? sharedTurnEls : findTurnRows();
  const liveCtx = sharedLiveCtx || evaluateConversationLiveTurnContext(cid, turnEls);
  const mountedTurnEl = liveCtx.mountedTurnEl;
  if (!liveCtx.running) {
    if (ts.btnEl || ts.cardEl || ts.open || ts.hostEl) {
      resetThinkingTranslateState();
    }
    return;
  }

  const nextTurnKey = resolveActiveRunningTurnKey(cid);
  if (ts.turnKey && nextTurnKey && ts.turnKey !== nextTurnKey) {
    resetThinkingTranslateState();
  }
  ts.cascadeId = cid;
  if (nextTurnKey) ts.turnKey = nextTurnKey;

  if (!mountedTurnEl) {
    if (ts.hostEl || ts.btnEl?.parentElement || ts.cardEl?.parentElement) {
      detachThinkingHelperDom();
    }
    return;
  }

  const anchor = findRunningThinkingAnchor(mountedTurnEl);
  if (!anchor || !anchor.host) {
    if (ts.hostEl || ts.btnEl?.parentElement || ts.cardEl?.parentElement) {
      detachThinkingHelperDom();
    }
    return;
  }

  const { mode, host, triggerBtn } = anchor;
  const wasCardDetached = Boolean(ts.open && (!ts.cardEl || !ts.cardEl.parentElement));
  if (ts.hostEl && ts.hostEl !== host) {
    clearHostMarkOnElement(ts.hostEl);
  }
  if (mode === 'collapsible') {
    host.removeAttribute('data-aq-thinking-inline');
    if (host.getAttribute('data-aq-thinking-host') !== '1') {
      host.setAttribute('data-aq-thinking-host', '1');
    }
  } else {
    host.removeAttribute('data-aq-thinking-host');
    if (host.getAttribute('data-aq-thinking-inline') !== '1') {
      host.setAttribute('data-aq-thinking-inline', '1');
    }
  }
  ts.hostEl = host;

  let btn = ts.btnEl;
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-aq-thinking-btn', '1');
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (state.thinkingTranslate.open) {
        closeThinkingTranslateCard();
      } else {
        triggerLatestThinkingTranslate({ force: true });
      }
    });
    ts.btnEl = btn;
  }

  syncThinkingHelperDomContent();

  if (mode === 'collapsible' && triggerBtn && triggerBtn.parentElement === host) {
    if (btn.parentElement !== host || triggerBtn.nextSibling !== btn) {
      host.insertBefore(btn, triggerBtn.nextSibling);
    }
    if (ts.open && ts.cardEl) {
      if (ts.cardEl.parentElement !== host || btn.nextSibling !== ts.cardEl) {
        host.insertBefore(ts.cardEl, btn.nextSibling);
      }
    }
  } else {
    const targetAfterBtn = ts.open && ts.cardEl ? ts.cardEl : null;
    if (btn.parentElement !== host || (targetAfterBtn ? btn.nextSibling !== targetAfterBtn : btn !== host.lastElementChild)) {
      host.appendChild(btn);
    }
    if (ts.open && ts.cardEl) {
      if (ts.cardEl.parentElement !== host || ts.cardEl !== host.lastElementChild) {
        host.appendChild(ts.cardEl);
      }
    }
  }

  if (wasCardDetached && !ts.loading && ts.translatedText) {
    triggerLatestThinkingTranslate({ force: false });
  }
}
