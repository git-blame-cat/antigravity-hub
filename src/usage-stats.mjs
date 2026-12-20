import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { readJsonSyncSafe } from './json-store.mjs';
import { getDbSignature, parseConversationUsageRecords } from './proto-metrics.mjs';
import { normalizePricingModel } from './token-pricing.mjs';

const UUID_DB_RE = /^[0-9a-f-]{36}\.db$/i;
const RESET_MATCH_TOLERANCE_MS = 10 * 60 * 1000;
const FULL_START_THRESHOLD = 0.995;
const DEPLETED_THRESHOLD = 0.015;
const MIN_EST_DELTA_FRAC_5H = 0.1;
const MIN_EST_DELTA_FRAC_WEEKLY = 0.05;
const SEGMENT_IDLE_GAP_MS = 10 * 60 * 1000;
const BAD_DROP_THRESH_5H = 0.03;
const BAD_DROP_THRESH_WEEKLY = 0.015;
const MIN_BYPASS_LOCAL_TOKENS = 50_000;
const MIN_BAD_RATE_RATIO = 0.35;
const FLUSH_GRACE_MS = 30_000;
const SPAN_MERGE_GAP_MS = 5 * 60 * 1000;
const SPAN_EDGE_TOLERANCE_MS = 15_000;
const EVENT_HEARTBEAT_MS = 30 * 60 * 1000;
const EVENT_RETENTION_MS = 95 * 24 * 3600 * 1000;
const FREEZE_EXPIRED_AFTER_MS = 14 * 24 * 3600 * 1000;
const DELETED_DB_RETENTION_MS = 30 * 24 * 3600 * 1000;
const DRIFT_MIN_DELTA_FRAC = 0.15;
const DRIFT_COST_RATIO_THRESHOLD = 0.25;
const MAX_HISTORY_PER_ACCOUNT = 240;
const FILE_CACHE_VERSION = 3;
const STORE_VERSION = 2;

function minEstDeltaForWindow(win) {
  return win === 'weekly' ? MIN_EST_DELTA_FRAC_WEEKLY : MIN_EST_DELTA_FRAC_5H;
}

function computeEffectiveCycleEst(cycle, win) {
  if (!cycle) return null;
  const minDeltaFrac = minEstDeltaForWindow(win);
  if (!cycle.incomplete) {
    const deltaFrac = Math.max(0, (Number(cycle.startFrac) || 0) - (Number(cycle.minFrac) || 0));
    const usedUsd = Number(cycle.usedUsd) || 0;
    const usedTokens = Number(cycle.usedTokens) || 0;
    if (deltaFrac < minDeltaFrac || usedUsd <= 0 || usedTokens <= 0) return null;
    return {
      usd: usedUsd / deltaFrac,
      tokens: Math.round(usedTokens / deltaFrac),
      deltaFrac,
      partial: false,
      badDeltaFrac: 0,
      segments: [],
    };
  }
  const cleanDeltaFrac = Number(cycle.cleanDeltaFrac) || 0;
  const cleanUsd = Number(cycle.cleanUsd) || 0;
  const cleanTokens = Number(cycle.cleanTokens) || 0;
  if (!cycle.partialEst || cleanDeltaFrac < minDeltaFrac || cleanUsd <= 0 || cleanTokens <= 0) {
    return null;
  }
  return {
    usd: cleanUsd / cleanDeltaFrac,
    tokens: Math.round(cleanTokens / cleanDeltaFrac),
    deltaFrac: cleanDeltaFrac,
    partial: true,
    badDeltaFrac: Number(cycle.badDeltaFrac) || 0,
    segments: Array.isArray(cycle.segments) ? cycle.segments : [],
  };
}

function windowDurationMs(win) {
  return win === 'weekly' ? 7 * 24 * 3600 * 1000 : 5 * 3600 * 1000;
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeWindow(bucket) {
  const win = String(bucket?.window || '').trim().toLowerCase();
  const id = String(bucket?.bucketId || '').trim().toLowerCase();
  const name = String(bucket?.displayName || '').trim().toLowerCase();
  if (win === '5h' || id.endsWith('-5h') || /5\s*h|five\s*hour/.test(name)) return '5h';
  if (win === 'weekly' || id.endsWith('-weekly') || /weekly|周/.test(name)) return 'weekly';
  return '';
}

function sameResetTs(a, b) {
  const ta = Number(a) || 0;
  const tb = Number(b) || 0;
  return ta > 0 && tb > 0 && Math.abs(ta - tb) <= RESET_MATCH_TOLERANCE_MS;
}

function plansCompatible(a, b) {
  const pa = String(a || '').trim();
  const pb = String(b || '').trim();
  return !pa || !pb || pa === pb;
}

export function classifyPoolKeyFromGroup(group) {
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

export function classifyPoolKeyFromModel(model = '', modelLabel = '', knownPools = null) {
  const norm = normalizePricingModel(model, modelLabel);
  const hay = `${norm} ${model || ''} ${modelLabel || ''}`.toLowerCase();
  if (/claude|gpt|opus|sonnet|haiku/.test(hay)) return 'third_party';
  if (/argon/.test(hay) && knownPools?.has?.('argon')) return 'argon';
  return 'gemini';
}

export function shortPoolDisplayName(poolKey, groupName = '') {
  if (poolKey === 'third_party') return 'Claude / 第三方';
  if (poolKey === 'argon') return 'Gemini Argon';
  if (poolKey === 'gemini') return 'Gemini';
  return String(groupName || poolKey || '模型组').trim();
}

function formatModelDisplayName(canonical, rawModel = '', rawLabel = '') {
  const map = {
    'gemini-4-neon': 'Gemini 4 Neon',
    'gemini-4-carbon': 'Gemini 4 Carbon',
    'gemini-4-argon': 'Gemini 4 Argon',
    'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
    'gemini-4-helium': 'Gemini Helium',
    'gemini-3.8-flash': 'Gemini 3.8 Flash',
    'gemini-3.7-flash': 'Gemini 3.7 Flash',
    'gemini-3.6-flash': 'Gemini 3.6 Flash',
    'gemini-3.5-flash': 'Gemini 3.5 Flash',
    'gemini-3.1-pro': 'Gemini 3.1 Pro',
    'gemini-2.5-pro': 'Gemini 2.5 Pro',
    'gemini-2.5-flash': 'Gemini 2.5 Flash',
    'claude-opus-5.5': 'Claude Opus 5.5',
    'claude-sonnet-5.5': 'Claude Sonnet 5.5',
    'claude-opus-4.6': 'Claude Opus 4.6',
    'claude-sonnet-4.6': 'Claude Sonnet 4.6',
    'claude-opus-4.5': 'Claude Opus 4.5',
    'claude-sonnet-4.5': 'Claude Sonnet 4.5',
    'gpt-oss-120b': 'GPT-OSS 120B',
  };
  if (canonical && map[canonical]) return map[canonical];
  if (rawLabel) return rawLabel;
  if (rawModel) return rawModel;
  return '未知模型';
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function startOfLocalDay(tsMs) {
  const d = new Date(tsMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfLocalHour(tsMs) {
  const d = new Date(tsMs);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

function startOfLocalMonth(tsMs) {
  const d = new Date(tsMs);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addLocalMonths(tsMs, count) {
  const d = new Date(tsMs);
  d.setMonth(d.getMonth() + count);
  return d.getTime();
}

function buildTimeBuckets(startMs, endMs, preset) {
  const spanMs = Math.max(1, endMs - startMs);
  const buckets = [];

  if (preset === '5h') {
    const step = 30 * 60 * 1000;
    const alignedStart = Math.floor(startMs / step) * step;
    for (let t = alignedStart; t < endMs; t += step) {
      const d = new Date(t);
      buckets.push({
        key: String(t),
        label: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
        startMs: t,
        endMs: t + step,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
    }
    return buckets;
  }

  if (preset === 'today' || spanMs <= 48 * 3600 * 1000) {
    const step = 3600 * 1000;
    const alignedStart = startOfLocalHour(startMs);
    for (let t = alignedStart; t <= endMs; t += step) {
      const d = new Date(t);
      const label =
        spanMs > 24 * 3600 * 1000
          ? `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}h`
          : `${pad2(d.getHours())}:00`;
      buckets.push({
        key: String(t),
        label,
        startMs: t,
        endMs: t + step,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
    }
    return buckets;
  }

  if (spanMs <= 45 * 24 * 3600 * 1000) {
    let t = startOfLocalDay(startMs);
    while (t <= endMs) {
      const d = new Date(t);
      const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      buckets.push({
        key: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        startMs: t,
        endMs: next,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
      t = next;
      if (buckets.length > 60) break;
    }
    return buckets;
  }

  if (spanMs <= 180 * 24 * 3600 * 1000) {
    const step = 7 * 24 * 3600 * 1000;
    let t = startOfLocalDay(startMs);
    while (t <= endMs) {
      const d = new Date(t);
      const next = t + step;
      buckets.push({
        key: String(t),
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        startMs: t,
        endMs: next,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
      t = next;
      if (buckets.length > 40) break;
    }
    return buckets;
  }

  let t = startOfLocalMonth(startMs);
  while (t <= endMs) {
    const d = new Date(t);
    const next = addLocalMonths(t, 1);
    buckets.push({
      key: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`,
      label: `${d.getFullYear()}/${pad2(d.getMonth() + 1)}`,
      startMs: t,
      endMs: next,
      usd: 0,
      cny: 0,
      totalTokens: 0,
      calls: 0,
    });
    t = next;
    if (buckets.length > 48) break;
  }
  return buckets;
}

/**
 * Check whether timestamp `tsMs` falls inside any span belonging to `normEmail`
 * (using binary search on chronologically sorted accountSpans).
 */
function timestampOwnedByAccount(tsMs, normEmail, accountSpans) {
  if (!(tsMs > 0) || !normEmail || !Array.isArray(accountSpans) || accountSpans.length === 0) {
    return false;
  }
  // Binary search for the last span with startTs - tolerance <= tsMs
  let lo = 0;
  let hi = accountSpans.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((Number(accountSpans[mid].startTs) || 0) - SPAN_EDGE_TOLERANCE_MS <= tsMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  for (let i = candidate; i >= 0 && i >= candidate - 2; i--) {
    const sp = accountSpans[i];
    if (!sp) continue;
    if (
      tsMs >= (Number(sp.startTs) || 0) - SPAN_EDGE_TOLERANCE_MS &&
      tsMs <= (Number(sp.endTs) || 0) + SPAN_EDGE_TOLERANCE_MS
    ) {
      if (sp.email === normEmail) return true;
    }
  }
  return false;
}

/**
 * Sum local pool records inside [startMs, endMs] using binary search on ts-sorted records.
 */
function sumRecordsInRange(sortedRecs, startMs, endMs) {
  const out = {
    usd: 0,
    tokens: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    calls: 0,
    turns: 0,
  };
  if (!Array.isArray(sortedRecs) || sortedRecs.length === 0 || endMs < startMs) return out;

  // Lower bound for tsMs >= startMs
  let lo = 0;
  let hi = sortedRecs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedRecs[mid].tsMs < startMs) lo = mid + 1;
    else hi = mid;
  }

  let turnKeys = null;
  for (let i = lo; i < sortedRecs.length; i++) {
    const r = sortedRecs[i];
    if (r.tsMs > endMs) break;
    out.usd += r.usd;
    out.tokens += r.tokens;
    out.inputTokens += r.inputTokens;
    out.uncachedInputTokens += r.uncachedInputTokens;
    out.cachedInputTokens += r.cachedInputTokens;
    out.outputTokens += r.outputTokens;
    out.thinkingTokens += r.thinkingTokens;
    out.calls += r.calls;
    if (r.turnKey) {
      if (!turnKeys) turnKeys = new Set();
      turnKeys.add(r.turnKey);
    }
  }
  if (turnKeys) out.turns = turnKeys.size;
  return out;
}

/**
 * Pure, deterministic projection of quota cycles for one account from immutable facts:
 *   (acct.events, accountSpans, localDbRecords, priceRecordFn, legacyHistory) -> { activeByKey, history }
 *
 * Zero mutable state machine, zero timers, zero split-cycle drift.
 */
export function projectAccountCycles({
  acct,
  normEmail,
  accountSpans = [],
  allRecords = [],
  priceRecordFn,
  nowMs = Date.now(),
}) {
  const activeByKey = {};
  const projectedHistory = [];
  if (!acct || typeof acct !== 'object') {
    return { activeByKey, history: projectedHistory };
  }

  const deletedSet = new Set(Array.isArray(acct.deletedIds) ? acct.deletedIds : []);
  const legacyList = (Array.isArray(acct.legacyHistory) ? acct.legacyHistory : []).filter(
    (h) => h && !deletedSet.has(h.id)
  );
  const events = Array.isArray(acct.events) ? acct.events : [];
  if (events.length === 0) {
    return {
      activeByKey,
      history: [...legacyList].sort((a, b) => (Number(b.endTs) || 0) - (Number(a.endTs) || 0)),
    };
  }

  // 1. Pre-index local DB records belonging to this account by poolKey (sorted by tsMs ASC)
  const knownPoolsSet = new Set(Array.isArray(acct.knownPools) ? acct.knownPools : []);
  const poolRecsMap = new Map();
  for (let i = 0; i < allRecords.length; i++) {
    const item = allRecords[i];
    const tsMs = Number(item.tsMs) || 0;
    if (!(tsMs > 0)) continue;
    if (!timestampOwnedByAccount(tsMs, normEmail, accountSpans)) continue;
    const poolKey = classifyPoolKeyFromModel(item.model, item.modelLabel, knownPoolsSet);
    const uncached = Number(item.uncachedIn) || 0;
    const cached = Number(item.cachedIn) || 0;
    const out = Number(item.out) || 0;
    const think = Number(item.think) || 0;
    const inputTokens = uncached + cached;
    const tokens = inputTokens + out;
    if (tokens <= 0) continue;
    const cost = priceRecordFn ? priceRecordFn(item) : { usd: 0 };
    let list = poolRecsMap.get(poolKey);
    if (!list) {
      list = [];
      poolRecsMap.set(poolKey, list);
    }
    list.push({
      tsMs,
      usd: Number(cost?.usd) || 0,
      tokens,
      inputTokens,
      uncachedInputTokens: uncached,
      cachedInputTokens: cached,
      outputTokens: out,
      thinkingTokens: think,
      calls: Number(item.calls) || 0,
      turnKey: item.turnIdx >= 0 && item.fileName ? `${item.fileName}#${item.turnIdx}` : '',
    });
  }
  for (const list of poolRecsMap.values()) {
    list.sort((a, b) => a.tsMs - b.tsMs);
  }

  // 2. Group events by (poolKey, window)
  const eventsByKey = new Map();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (!e || !e.poolKey || !e.window) continue;
    const k = `${e.poolKey}::${e.window}`;
    let list = eventsByKey.get(k);
    if (!list) {
      list = [];
      eventsByKey.set(k, list);
    }
    list.push(e);
  }

  // 按时间顺序跟踪最近一次有效基准满额，避免旧高额基准永久锁死
  const baselineFullUsdByKey = new Map();
  const recordBaseline = (poolKey, win, planName, fullUsd) => {
    if (!(fullUsd > 0)) return;
    const k = `${poolKey}::${win}::${String(planName || '').trim()}`;
    baselineFullUsdByKey.set(k, fullUsd);
  };
  const legacyChronological = [...legacyList].sort(
    (a, b) => (Number(a.endTs) || 0) - (Number(b.endTs) || 0)
  );
  for (let i = 0; i < legacyChronological.length; i++) {
    const h = legacyChronological[i];
    if (
      !h.incomplete &&
      Number(h.fullUsd) > 0 &&
      (h.mode === 'actual' || Number(h.deltaFrac) >= minEstDeltaForWindow(h.window))
    ) {
      recordBaseline(h.poolKey, h.window, h.planName, Number(h.fullUsd));
    }
  }

  for (const [cycleKey, rawEvents] of eventsByKey.entries()) {
    const [poolKey, win] = cycleKey.split('::');
    const sortedEvents = [...rawEvents].sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
    const poolRecs = poolRecsMap.get(poolKey) || [];
    const winDurMs = windowDurationMs(win);

    // 2a. Cluster events with resetTs > 0 by resetTs (±10 min) and compatible planName
    const clusters = [];
    for (let i = 0; i < sortedEvents.length; i++) {
      const e = sortedEvents[i];
      const rTs = Number(e.resetTs) || 0;
      if (!(rTs > 0)) continue;
      let match = null;
      for (let j = clusters.length - 1; j >= 0; j--) {
        const c = clusters[j];
        if (sameResetTs(c.resetTs, rTs) && plansCompatible(c.planName, e.planName)) {
          match = c;
          break;
        }
      }
      if (!match) {
        match = {
          resetTs: rTs,
          planName: String(e.planName || '').trim(),
          groupName: e.groupName || shortPoolDisplayName(poolKey),
          events: [],
        };
        clusters.push(match);
      }
      if (!match.planName && e.planName) match.planName = String(e.planName).trim();
      if (e.groupName) match.groupName = e.groupName;
      match.events.push(e);
    }

    // Separate real clusters (observed < 99.5%) from waiting-full / glitch-only clusters.
    // Order strictly by actual first observation time rather than server-promised resetTs so
    // early/global resets or window-duration changes can never invert chronological order.
    clusters.sort(
      (a, b) => (Number(a.events[0]?.ts) || 0) - (Number(b.events[0]?.ts) || 0) || a.resetTs - b.resetTs
    );

    const realClusters = [];
    let latestWaitingCluster = null;
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      let minF = 1;
      for (let j = 0; j < c.events.length; j++) {
        if (c.events[j].frac < minF) minF = c.events[j].frac;
      }
      c.minObservedFrac = minF;
      if (minF < FULL_START_THRESHOLD) {
        realClusters.push(c);
      } else if (c.resetTs > nowMs - 60_000) {
        latestWaitingCluster = c;
      }
    }

    // Build projected cycle for each real cluster using observed physical time bounds
    // (`prevEndBound` is always the previous cycle's actual end, never a future nominal resetTs).
    const waitingFirstTs = latestWaitingCluster ? Number(latestWaitingCluster.events[0]?.ts) || 0 : 0;
    let prevEndBound = 0;
    let latestActiveCandidate = null;

    for (let ci = 0; ci < realClusters.length; ci++) {
      const c = realClusters[ci];
      const evs = c.events;
      const firstEvt = evs[0];
      const lastEvt = evs[evs.length - 1];
      const firstTs = Number(firstEvt.ts) || 0;
      const lastTs = Number(lastEvt.ts) || firstTs;
      const nextClusterFirstTs =
        ci < realClusters.length - 1 ? Number(realClusters[ci + 1].events[0]?.ts) || 0 : 0;
      const windowBornTs = c.resetTs - winDurMs;
      const effPlan = c.planName || String(acct.planName || '').trim();

      // 按物理观测时间判定满额起点与满额见证，不依赖可能提前重置或拉长的名义 resetTs/windowBornTs
      const firstIsFull = firstEvt.frac >= FULL_START_THRESHOLD;
      let witnessTs = 0;
      let hasFullWitness = firstIsFull;
      if (!hasFullWitness) {
        const witnessMinTs = Math.max(prevEndBound, Math.min(firstTs, windowBornTs) - 35 * 60_000);
        for (let k = sortedEvents.length - 1; k >= 0; k--) {
          const we = sortedEvents[k];
          if (we.ts >= firstTs) continue;
          if (we.ts < witnessMinTs) break;
          if (we.frac >= FULL_START_THRESHOLD) {
            hasFullWitness = true;
            witnessTs = Number(we.ts) || 0;
            break;
          }
          // 遇到任何中间非满额事件即停止，避免跨过中间消耗误认更早的 100%
          break;
        }
      }

      const startFrac = hasFullWitness ? Math.max(firstEvt.frac, 1.0) : firstEvt.frac;
      const startedFromFull = startFrac >= FULL_START_THRESHOLD;
      const observedStartTs = firstIsFull ? firstTs : witnessTs || firstTs;
      // Invariant: startBound is always <= firstTs <= endBound and >= prevEndBound (when non-overlapping)
      const startBound = Math.min(firstTs, Math.max(prevEndBound, observedStartTs - FLUSH_GRACE_MS));
      const displayStartTs = Math.min(firstTs, Math.max(prevEndBound, observedStartTs));

      // Walk events to find minFrac and depletedEndTs (keep advancing as long as remaining frac continues dropping)
      let minFrac = startFrac;
      let depletedEndTs = 0;
      for (let j = 0; j < evs.length; j++) {
        const f = Number(evs[j].frac);
        const eTs = Number(evs[j].ts) || 0;
        if (f < minFrac - 1e-6) {
          minFrac = f;
          if (f < DEPLETED_THRESHOLD && eTs > depletedEndTs) {
            depletedEndTs = eTs;
          }
        } else if (!depletedEndTs && f < DEPLETED_THRESHOLD) {
          depletedEndTs = eTs;
        }
      }

      const supersededByWaiting = Boolean(latestWaitingCluster && waitingFirstTs > lastTs);
      const nextBoundaryTs =
        nextClusterFirstTs > 0 ? nextClusterFirstTs : supersededByWaiting ? waitingFirstTs : 0;
      let endBound =
        depletedEndTs > 0
          ? Math.min(depletedEndTs + FLUSH_GRACE_MS, c.resetTs)
          : Math.min((lastTs || nowMs) + FLUSH_GRACE_MS, c.resetTs);
      if (nextBoundaryTs > 0 && endBound > nextBoundaryTs) {
        endBound = Math.max(lastTs, nextBoundaryTs);
      }

      // Sum local DB records strictly inside [startBound, endBound]
      const totals = sumRecordsInRange(poolRecs, startBound, endBound);
      const deltaFrac = Math.max(0, startFrac - minFrac);

      // 按停顿 > 10 分钟将单调下降事件切成自然使用段（及跨停顿跳变段），
      // 隔离跨机/离线欠记区间为 bad，同时保留干净段用于准确推算。
      const badDropThresh = win === 'weekly' ? BAD_DROP_THRESH_WEEKLY : BAD_DROP_THRESH_5H;
      const baselineKey = `${poolKey}::${win}::${effPlan}`;
      const baselineFullUsd = baselineFullUsdByKey.get(baselineKey) || 0;

      let cleanDeltaFrac = 0;
      let cleanTokens = 0;
      let cleanUsd = 0;
      let badDeltaFrac = 0;
      // 合并连续同性质（clean/bad）区间，供前端在残缺推算时直观展示具体断层位置
      const segments = [];
      const pushSegment = (kind, fromFrac, toFrac) => {
        const prev = segments.length > 0 ? segments[segments.length - 1] : null;
        if (prev && prev.kind === kind && Math.abs(prev.to - fromFrac) <= 0.001) {
          prev.to = toFrac;
        } else {
          segments.push({ kind, from: fromFrac, to: toFrac });
        }
      };
      const frontierEndTs = depletedEndTs || Number(lastEvt.ts) || nowMs;

      // 提取单调下降前沿点，并按 > 10 分钟停顿切分成自然段
      const dropPts = [];
      let minFrontier = startFrac;
      for (let j = 0; j < evs.length; j++) {
        const eTs = Number(evs[j].ts) || 0;
        if (eTs > frontierEndTs) break;
        const f = Number(evs[j].frac);
        if (f < minFrontier - 0.0005) {
          dropPts.push({ ts: eTs, frac: f });
          minFrontier = f;
        }
      }

      const rawSegs = [];
      let segFromFrac = startFrac;
      for (let j = 0; j < dropPts.length; j++) {
        const pt = dropPts[j];
        if (j > 0 && pt.ts - dropPts[j - 1].ts > SEGMENT_IDLE_GAP_MS) {
          const prevPt = dropPts[j - 1];
          if (segFromFrac - prevPt.frac > 0.0005) {
            rawSegs.push({ fromFrac: segFromFrac, toFrac: prevPt.frac, toTs: prevPt.ts, isGapJump: false });
            segFromFrac = prevPt.frac;
          }
          rawSegs.push({ fromFrac: segFromFrac, toFrac: pt.frac, toTs: pt.ts, isGapJump: true });
          segFromFrac = pt.frac;
        }
      }
      if (dropPts.length > 0) {
        const tailPt = dropPts[dropPts.length - 1];
        if (segFromFrac - tailPt.frac > 0.0005) {
          rawSegs.push({ fromFrac: segFromFrac, toFrac: tailPt.frac, toTs: tailPt.ts, isGapJump: false });
        }
      }

      let consumedTokens = 0;
      let consumedUsd = 0;
      for (let j = 0; j < rawSegs.length; j++) {
        const seg = rawSegs[j];
        const drop = seg.fromFrac - seg.toFrac;
        const isLast = j === rawSegs.length - 1;
        const nextTs = isLast ? Infinity : rawSegs[j + 1].toTs;
        // 活跃段尾承接 +30s 落盘尾账；跨停顿跳变段绝不向切回之后借 +30s，避免新对话洗白离线空洞
        const segEndTs = seg.isGapJump
          ? Math.min(seg.toTs, endBound)
          : Math.min(seg.toTs + FLUSH_GRACE_MS, endBound, nextTs - 1);
        const cum = sumRecordsInRange(poolRecs, startBound, segEndTs);
        const segTokens = Math.max(0, cum.tokens - consumedTokens);
        const segUsd = Math.max(0, cum.usd - consumedUsd);
        consumedTokens = cum.tokens;
        consumedUsd = cum.usd;

        const settled = !isLast || nowMs - seg.toTs >= FLUSH_GRACE_MS;
        const isBad = Boolean(
          settled &&
            drop >= badDropThresh &&
            (segTokens < MIN_BYPASS_LOCAL_TOKENS ||
              (baselineFullUsd > 0 && segUsd / drop < baselineFullUsd * MIN_BAD_RATE_RATIO))
        );
        if (isBad) {
          badDeltaFrac += drop;
          pushSegment('bad', seg.fromFrac, seg.toFrac);
        } else {
          cleanDeltaFrac += drop;
          cleanTokens += segTokens;
          cleanUsd += segUsd;
          pushSegment('clean', seg.fromFrac, seg.toFrac);
        }
      }

      const incomplete = badDeltaFrac > 0;
      const id = `v2:${poolKey}:${win}:${Math.round(c.resetTs / 600_000)}`;
      const isActual = Boolean(
        startedFromFull &&
          !incomplete &&
          minFrac < DEPLETED_THRESHOLD &&
          totals.tokens > 0 &&
          totals.usd > 0
      );
      const hasCleanPartialEst = Boolean(
        !isActual &&
          incomplete &&
          cleanDeltaFrac >= minEstDeltaForWindow(win) &&
          cleanTokens > 0 &&
          cleanUsd > 0
      );
      const fullUsd = isActual
        ? totals.usd
        : hasCleanPartialEst
          ? cleanUsd / cleanDeltaFrac
          : deltaFrac > 0
            ? totals.usd / deltaFrac
            : 0;
      const fullTokens = isActual
        ? totals.tokens
        : hasCleanPartialEst
          ? Math.round(cleanTokens / cleanDeltaFrac)
          : deltaFrac > 0
            ? Math.round(totals.tokens / deltaFrac)
            : 0;

      const baselineMinClean = win === 'weekly' ? 0.15 : 0.3;
      if (
        fullUsd > 0 &&
        ((!incomplete && (isActual || deltaFrac >= minEstDeltaForWindow(win))) ||
          (hasCleanPartialEst && cleanDeltaFrac >= baselineMinClean))
      ) {
        recordBaseline(poolKey, win, effPlan, fullUsd);
      }

      // 若官方提前重置并观测到更晚的 100% 等待簇，旧周期视为已被取代，及时归档并让位给新周期
      const isSuperseded = ci < realClusters.length - 1 || supersededByWaiting;
      const isUnexpired = !isSuperseded && c.resetTs > nowMs - 60_000;
      const cycleObj = {
        id,
        email: acct.email || normEmail,
        poolKey,
        groupName: c.groupName || shortPoolDisplayName(poolKey),
        window: win,
        planName: effPlan,
        resetTs: c.resetTs,
        firstSeenAt: displayStartTs || nowMs,
        lastSeenAt: lastTs || nowMs,
        startTs: displayStartTs || nowMs,
        endTs: depletedEndTs || lastTs || nowMs,
        startFrac,
        lastFrac: Number(lastEvt.frac),
        minFrac,
        endFrac: minFrac,
        deltaFrac,
        startedFromFull,
        completedFull: isActual,
        completedAt: isActual ? depletedEndTs || Number(lastEvt.ts) || nowMs : 0,
        mode: isActual ? 'actual' : 'est',
        incomplete,
        ...(hasCleanPartialEst
          ? {
              partialEst: true,
              cleanDeltaFrac,
              badDeltaFrac,
              cleanTokens,
              cleanUsd,
              segments,
            }
          : {}),
        usedUsd: totals.usd,
        fullUsd: Number.isFinite(fullUsd) ? fullUsd : 0,
        usedTokens: totals.tokens,
        fullTokens: Number.isFinite(fullTokens) ? fullTokens : 0,
        inputTokens: totals.inputTokens,
        uncachedInputTokens: totals.uncachedInputTokens,
        cachedInputTokens: totals.cachedInputTokens,
        outputTokens: totals.outputTokens,
        thinkingTokens: totals.thinkingTokens,
        turns: totals.turns,
        calls: totals.calls,
      };

      if (isUnexpired) {
        latestActiveCandidate = cycleObj;
      }

      // Skip emitting into history if user deleted it OR if legacyHistory already holds an actual record for this exact resetTs
      const hasLegacySameReset = legacyList.some(
        (h) => h.poolKey === poolKey && h.window === win && sameResetTs(h.resetTs, c.resetTs)
      );
      if (
        !deletedSet.has(id) &&
        !hasLegacySameReset &&
        (isActual ||
          (!isUnexpired &&
            (!incomplete || hasCleanPartialEst) &&
            (hasCleanPartialEst ? cleanDeltaFrac : deltaFrac) >= minEstDeltaForWindow(win) &&
            fullTokens > 0 &&
            fullUsd > 0))
      ) {
        projectedHistory.push(cycleObj);
      }

      prevEndBound = Math.min(endBound, (depletedEndTs || lastTs) + FLUSH_GRACE_MS);
    }

    if (latestActiveCandidate) {
      activeByKey[cycleKey] = latestActiveCandidate;
    } else if (latestWaitingCluster) {
      const lastEvt = latestWaitingCluster.events[latestWaitingCluster.events.length - 1];
      activeByKey[cycleKey] = {
        id: `v2:${poolKey}:${win}:${Math.round(latestWaitingCluster.resetTs / 600_000)}`,
        email: acct.email || normEmail,
        poolKey,
        groupName: latestWaitingCluster.groupName || shortPoolDisplayName(poolKey),
        window: win,
        planName: latestWaitingCluster.planName || String(acct.planName || '').trim(),
        resetTs: latestWaitingCluster.resetTs,
        firstSeenAt: Number(latestWaitingCluster.events[0]?.ts) || nowMs,
        lastSeenAt: Number(lastEvt?.ts) || nowMs,
        startFrac: 1,
        lastFrac: Number(lastEvt?.frac ?? 1),
        minFrac: 1,
        deltaFrac: 0,
        startedFromFull: true,
        completedFull: false,
        completedAt: 0,
        incomplete: false,
        usedUsd: 0,
        usedTokens: 0,
        inputTokens: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        turns: 0,
        calls: 0,
      };
    }
  }

  // Merge projected history with read-only legacyHistory (deduplicated by id)
  const seenIds = new Set(projectedHistory.map((h) => h.id));
  const combinedHistory = [...projectedHistory];
  for (let i = 0; i < legacyList.length; i++) {
    const h = legacyList[i];
    if (!h || seenIds.has(h.id)) continue;
    seenIds.add(h.id);
    combinedHistory.push(h);
  }
  combinedHistory.sort((a, b) => (Number(b.endTs) || 0) - (Number(a.endTs) || 0));

  return { activeByKey, history: combinedHistory };
}

/**
 * Migrate legacy v1 quota-history.json into clean v2 event-sourced store without losing any history.
 */
function migrateV1ToV2Store(raw, nowMs = Date.now()) {
  const accounts = {};
  for (const [normKey, oldAcct] of Object.entries(raw?.accounts || {})) {
    if (!oldAcct || typeof oldAcct !== 'object') continue;
    const norm = normalizeEmail(oldAcct.email || normKey);
    const legacyHistory = Array.isArray(oldAcct.history) ? [...oldAcct.history] : [];
    const seenIds = new Set(legacyHistory.map((h) => h?.id).filter(Boolean));

    // Preserve any qualifying non-incomplete active v1 cycles as legacy snapshots so nothing vanishes on upgrade
    for (const cycle of Object.values(oldAcct.activeCycles || {})) {
      if (!cycle || seenIds.has(cycle.id)) continue;
      if (cycle.incomplete) continue;
      const deltaFrac = Math.max(0, (Number(cycle.startFrac) || 0) - (Number(cycle.minFrac) || 0));
      const usedTokens = Number(cycle.usedTokens) || 0;
      const usedUsd = Number(cycle.usedUsd) || 0;
      const isActual = Boolean(
        cycle.completedFull && cycle.startedFromFull && !cycle.incomplete && usedTokens > 0 && usedUsd > 0
      );
      if (!isActual && (usedTokens <= 0 || usedUsd <= 0 || deltaFrac < minEstDeltaForWindow(cycle.window))) {
        continue;
      }
      const fullUsd = isActual ? usedUsd : usedUsd / deltaFrac;
      const fullTokens = isActual ? usedTokens : Math.round(usedTokens / deltaFrac);
      if (!Number.isFinite(fullUsd) || fullUsd <= 0 || !Number.isFinite(fullTokens) || fullTokens <= 0) continue;
      legacyHistory.unshift({
        id: cycle.id,
        email: oldAcct.email || norm,
        poolKey: cycle.poolKey,
        groupName: cycle.groupName || shortPoolDisplayName(cycle.poolKey),
        window: cycle.window,
        planName: cycle.planName || oldAcct.planName || '',
        startTs: cycle.firstSeenAt || nowMs,
        endTs: cycle.completedAt || cycle.lastSeenAt || nowMs,
        resetTs: cycle.resetTs || 0,
        startFrac: Number(cycle.startFrac) || 0,
        endFrac: Number(cycle.minFrac) || 0,
        deltaFrac,
        mode: isActual ? 'actual' : 'est',
        incomplete: false,
        usedUsd,
        fullUsd,
        usedTokens,
        fullTokens,
        inputTokens: Number(cycle.inputTokens) || 0,
        uncachedInputTokens: Number(cycle.uncachedInputTokens) || 0,
        cachedInputTokens: Number(cycle.cachedInputTokens) || 0,
        outputTokens: Number(cycle.outputTokens) || 0,
        thinkingTokens: Number(cycle.thinkingTokens) || 0,
        turns: Number(cycle.turns) || 0,
        calls: Number(cycle.calls) || 0,
      });
      seenIds.add(cycle.id);
    }

    legacyHistory.sort((a, b) => (Number(b?.endTs) || 0) - (Number(a?.endTs) || 0));
    if (legacyHistory.length > MAX_HISTORY_PER_ACCOUNT) {
      legacyHistory.length = MAX_HISTORY_PER_ACCOUNT;
    }

    accounts[norm] = {
      email: String(oldAcct.email || norm).trim(),
      planName: String(oldAcct.planName || '').trim(),
      knownPools: Array.isArray(oldAcct.knownPools) ? [...oldAcct.knownPools] : [],
      events: [],
      legacyHistory,
      deletedIds: [],
    };
  }

  return {
    version: STORE_VERSION,
    updatedAt: nowMs,
    accountSpans: [],
    accounts,
  };
}

export function createUsageStatsManager({
  stateDir,
  conversationsDir,
  pricingManager,
  log = () => {},
} = {}) {
  const legacyCachePath = stateDir ? path.join(stateDir, 'usage-stats-cache.json') : '';
  const legacyHistoryPath = stateDir ? path.join(stateDir, 'quota-history.json') : '';
  const dbPath = stateDir ? path.join(stateDir, 'usage-stats.db') : '';

  const fileCache = new Map();
  let historyStore = {
    version: STORE_VERSION,
    updatedAt: Date.now(),
    accountSpans: [],
    accounts: {},
  };
  const spanDbIds = new WeakMap(); // spanObj -> sqlite row id

  // 增量持久化到单库 usage-stats.db（WAL + synchronous=NORMAL），彻底避免整文件重写大 JSON
  let db = null;
  let stmts = null;
  if (dbPath) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      db = new DatabaseSync(dbPath);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(dbPath, 0o600);
        } catch {}
      }
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS usage_file_cache (
          filename TEXT PRIMARY KEY,
          sig TEXT NOT NULL,
          deleted_at INTEGER NOT NULL DEFAULT 0,
          records_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quota_accounts (
          norm_email TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          plan_name TEXT NOT NULL,
          known_pools_json TEXT NOT NULL,
          legacy_history_json TEXT NOT NULL,
          deleted_ids_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quota_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          norm_email TEXT NOT NULL,
          ts INTEGER NOT NULL,
          pool_key TEXT NOT NULL,
          group_name TEXT NOT NULL,
          window TEXT NOT NULL,
          plan_name TEXT NOT NULL,
          frac REAL NOT NULL,
          reset_ts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quota_events_acct_ts ON quota_events(norm_email, ts);
        CREATE TABLE IF NOT EXISTS account_spans (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT NOT NULL,
          start_ts INTEGER NOT NULL,
          end_ts INTEGER NOT NULL
        );
      `);
      stmts = {
        getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
        setMeta: db.prepare(
          'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ),
        upsertCache: db.prepare(
          'INSERT INTO usage_file_cache (filename, sig, deleted_at, records_json) VALUES (?, ?, ?, ?) ON CONFLICT(filename) DO UPDATE SET sig = excluded.sig, deleted_at = excluded.deleted_at, records_json = excluded.records_json'
        ),
        deleteCache: db.prepare('DELETE FROM usage_file_cache WHERE filename = ?'),
        upsertAccount: db.prepare(
          'INSERT INTO quota_accounts (norm_email, email, plan_name, known_pools_json, legacy_history_json, deleted_ids_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(norm_email) DO UPDATE SET email = excluded.email, plan_name = excluded.plan_name, known_pools_json = excluded.known_pools_json, legacy_history_json = excluded.legacy_history_json, deleted_ids_json = excluded.deleted_ids_json'
        ),
        insertEvent: db.prepare(
          'INSERT INTO quota_events (norm_email, ts, pool_key, group_name, window, plan_name, frac, reset_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ),
        pruneEvents: db.prepare('DELETE FROM quota_events WHERE norm_email = ? AND ts < ?'),
        insertSpan: db.prepare('INSERT INTO account_spans (email, start_ts, end_ts) VALUES (?, ?, ?)'),
        updateSpan: db.prepare('UPDATE account_spans SET end_ts = ? WHERE id = ?'),
        pruneSpans: db.prepare('DELETE FROM account_spans WHERE end_ts < ?'),
      };

      const migratedFlag = stmts.getMeta.get('migrated_json_v1')?.value;
      if (migratedFlag !== '1') {
        // 首次迁入 SQLite：自动导入旧版 usage-stats-cache.json 与 quota-history.json，原 JSON 保留作备份
        const savedCache = readJsonSyncSafe(legacyCachePath);
        if (savedCache && savedCache.files && typeof savedCache.files === 'object') {
          const sameVersion = savedCache.version === FILE_CACHE_VERSION;
          for (const [name, entry] of Object.entries(savedCache.files)) {
            if (!entry || typeof entry.sig !== 'string' || !Array.isArray(entry.records)) continue;
            if (sameVersion || Number(entry.deletedAt) > 0) {
              fileCache.set(name, entry);
            }
          }
        }
        const savedHistory = readJsonSyncSafe(legacyHistoryPath);
        if (
          savedHistory &&
          savedHistory.version === STORE_VERSION &&
          savedHistory.accounts &&
          typeof savedHistory.accounts === 'object'
        ) {
          historyStore = savedHistory;
          if (!Array.isArray(historyStore.accountSpans)) historyStore.accountSpans = [];
        } else if (
          savedHistory &&
          savedHistory.version === 1 &&
          savedHistory.accounts &&
          typeof savedHistory.accounts === 'object'
        ) {
          historyStore = migrateV1ToV2Store(savedHistory, Date.now());
        }

        let importedEvents = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const [name, entry] of fileCache.entries()) {
            stmts.upsertCache.run(
              name,
              String(entry.sig || ''),
              Number(entry.deletedAt) > 0 ? Math.round(Number(entry.deletedAt)) : 0,
              JSON.stringify(Array.isArray(entry.records) ? entry.records : [])
            );
          }
          for (const [normKey, rawAcct] of Object.entries(historyStore.accounts || {})) {
            const norm = normalizeEmail(normKey);
            if (!norm || !rawAcct || typeof rawAcct !== 'object') continue;
            const knownPools = Array.isArray(rawAcct.knownPools) ? rawAcct.knownPools : [];
            const legacyHistory = Array.isArray(rawAcct.legacyHistory) ? rawAcct.legacyHistory : [];
            const deletedIds = Array.isArray(rawAcct.deletedIds) ? rawAcct.deletedIds : [];
            stmts.upsertAccount.run(
              norm,
              String(rawAcct.email || norm).trim(),
              String(rawAcct.planName || '').trim(),
              JSON.stringify(knownPools),
              JSON.stringify(legacyHistory),
              JSON.stringify(deletedIds)
            );
            const evs = Array.isArray(rawAcct.events) ? rawAcct.events : [];
            for (let i = 0; i < evs.length; i++) {
              const ev = evs[i];
              if (!ev) continue;
              stmts.insertEvent.run(
                norm,
                Number(ev.ts) || 0,
                String(ev.poolKey || ''),
                String(ev.groupName || ''),
                String(ev.window || ''),
                String(ev.planName || ''),
                Number(ev.frac) || 0,
                Number(ev.resetTs) || 0
              );
              importedEvents += 1;
            }
          }
          const spans = Array.isArray(historyStore.accountSpans) ? historyStore.accountSpans : [];
          const migratedSpanIds = [];
          for (let i = 0; i < spans.length; i++) {
            const sp = spans[i];
            if (!sp || !sp.email) continue;
            const info = stmts.insertSpan.run(
              String(sp.email),
              Number(sp.startTs) || 0,
              Number(sp.endTs) || 0
            );
            migratedSpanIds.push([sp, Number(info.lastInsertRowid)]);
          }
          stmts.setMeta.run('file_cache_version', String(FILE_CACHE_VERSION));
          stmts.setMeta.run('store_version', String(STORE_VERSION));
          stmts.setMeta.run('migrated_json_v1', '1');
          db.exec('COMMIT');
          for (let i = 0; i < migratedSpanIds.length; i++) {
            spanDbIds.set(migratedSpanIds[i][0], migratedSpanIds[i][1]);
          }
          if (fileCache.size > 0 || importedEvents > 0 || spans.length > 0) {
            log(
              `[usage-stats] migrated JSON store to usage-stats.db (${fileCache.size} files, ${importedEvents} events, ${spans.length} spans)`
            );
          }
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {}
          throw err;
        }
      } else {
        const savedFileCacheVer = Number(stmts.getMeta.get('file_cache_version')?.value || 0);
        const sameVersion = savedFileCacheVer === FILE_CACHE_VERSION;
        const cacheRows = db.prepare('SELECT filename, sig, deleted_at, records_json FROM usage_file_cache').all();
        for (let i = 0; i < cacheRows.length; i++) {
          const row = cacheRows[i];
          const deletedAt = Number(row.deleted_at) || 0;
          if (!sameVersion && deletedAt <= 0) continue;
          const records = parseJsonSafe(row.records_json, null);
          if (!Array.isArray(records)) continue;
          const entry = { sig: String(row.sig || ''), records };
          if (deletedAt > 0) entry.deletedAt = deletedAt;
          fileCache.set(String(row.filename), entry);
        }
        if (!sameVersion) {
          db.exec('BEGIN IMMEDIATE');
          try {
            db.exec('DELETE FROM usage_file_cache WHERE deleted_at = 0');
            stmts.setMeta.run('file_cache_version', String(FILE_CACHE_VERSION));
            db.exec('COMMIT');
          } catch (err) {
            try {
              db.exec('ROLLBACK');
            } catch {}
            log(`[usage-stats] failed to upgrade file_cache_version: ${err?.message || err}`);
          }
        }

        const acctRows = db
          .prepare(
            'SELECT norm_email, email, plan_name, known_pools_json, legacy_history_json, deleted_ids_json FROM quota_accounts'
          )
          .all();
        for (let i = 0; i < acctRows.length; i++) {
          const row = acctRows[i];
          const norm = normalizeEmail(row.norm_email);
          if (!norm) continue;
          historyStore.accounts[norm] = {
            email: String(row.email || norm).trim(),
            planName: String(row.plan_name || '').trim(),
            knownPools: parseJsonSafe(row.known_pools_json, []),
            events: [],
            legacyHistory: parseJsonSafe(row.legacy_history_json, []),
            deletedIds: parseJsonSafe(row.deleted_ids_json, []),
          };
        }

        const evtRows = db
          .prepare(
            'SELECT norm_email, ts, pool_key, group_name, window, plan_name, frac, reset_ts FROM quota_events ORDER BY id ASC'
          )
          .all();
        for (let i = 0; i < evtRows.length; i++) {
          const row = evtRows[i];
          const norm = normalizeEmail(row.norm_email);
          if (!norm) continue;
          let acct = historyStore.accounts[norm];
          if (!acct) {
            acct = {
              email: norm,
              planName: String(row.plan_name || '').trim(),
              knownPools: [],
              events: [],
              legacyHistory: [],
              deletedIds: [],
            };
            historyStore.accounts[norm] = acct;
          }
          acct.events.push({
            ts: Number(row.ts) || 0,
            poolKey: String(row.pool_key || ''),
            groupName: String(row.group_name || ''),
            window: String(row.window || ''),
            planName: String(row.plan_name || ''),
            frac: Number(row.frac) || 0,
            resetTs: Number(row.reset_ts) || 0,
          });
        }

        const spanRows = db
          .prepare('SELECT id, email, start_ts, end_ts FROM account_spans ORDER BY id ASC')
          .all();
        for (let i = 0; i < spanRows.length; i++) {
          const row = spanRows[i];
          const sp = {
            email: String(row.email || ''),
            startTs: Number(row.start_ts) || 0,
            endTs: Number(row.end_ts) || 0,
          };
          historyStore.accountSpans.push(sp);
          spanDbIds.set(sp, Number(row.id));
        }
      }
    } catch (err) {
      log(`[usage-stats] SQLite store init failed (fallback to in-memory): ${err?.message || err}`);
      try {
        db?.close?.();
      } catch {}
      db = null;
      stmts = null;
    }
  }

  let activeScanPromise = null;

  // 增量脏队列：快队列（配额新事件/账号变更/新区间，2s 落盘）与慢队列（会话缓存/活跃区间尾时顺延，30s 落盘）
  const dirtyCacheFiles = new Set();
  const dirtyAccounts = new Set();
  const pendingEvents = [];
  const pendingEventPrunes = new Map(); // normEmail -> cutoffTs
  const pendingNewSpans = [];
  const dirtyUpdatedSpans = new Set();
  let pendingSpanPruneCutoff = 0;
  let fastTimer = null;
  let slowTimer = null;

  function hasFastPending() {
    return (
      dirtyAccounts.size > 0 ||
      pendingEvents.length > 0 ||
      pendingEventPrunes.size > 0 ||
      pendingNewSpans.length > 0 ||
      pendingSpanPruneCutoff > 0
    );
  }

  function hasSlowPending() {
    return dirtyCacheFiles.size > 0 || dirtyUpdatedSpans.size > 0;
  }

  function flushPendingWrites({ includeFast = true, includeSlow = true } = {}) {
    if (!db || !stmts) {
      if (includeFast) {
        dirtyAccounts.clear();
        pendingEvents.length = 0;
        pendingEventPrunes.clear();
        pendingNewSpans.length = 0;
        pendingSpanPruneCutoff = 0;
      }
      if (includeSlow) {
        dirtyCacheFiles.clear();
        dirtyUpdatedSpans.clear();
      }
      return;
    }
    const runFast = includeFast && hasFastPending();
    const runSlow = includeSlow && hasSlowPending();
    if (!runFast && !runSlow) return;

    db.exec('BEGIN IMMEDIATE');
    try {
      const insertedSpanIds = [];
      if (runFast) {
        for (const [norm, cutoff] of pendingEventPrunes.entries()) {
          stmts.pruneEvents.run(norm, cutoff);
        }
        for (let i = 0; i < pendingEvents.length; i++) {
          const { normEmail, ev } = pendingEvents[i];
          stmts.insertEvent.run(
            normEmail,
            Number(ev.ts) || 0,
            String(ev.poolKey || ''),
            String(ev.groupName || ''),
            String(ev.window || ''),
            String(ev.planName || ''),
            Number(ev.frac) || 0,
            Number(ev.resetTs) || 0
          );
        }
        for (const norm of dirtyAccounts) {
          const acct = historyStore.accounts[norm];
          if (!acct) continue;
          stmts.upsertAccount.run(
            norm,
            String(acct.email || norm).trim(),
            String(acct.planName || '').trim(),
            JSON.stringify(Array.isArray(acct.knownPools) ? acct.knownPools : []),
            JSON.stringify(Array.isArray(acct.legacyHistory) ? acct.legacyHistory : []),
            JSON.stringify(Array.isArray(acct.deletedIds) ? acct.deletedIds : [])
          );
        }
        if (pendingSpanPruneCutoff > 0) {
          stmts.pruneSpans.run(pendingSpanPruneCutoff);
        }
        for (let i = 0; i < pendingNewSpans.length; i++) {
          const sp = pendingNewSpans[i];
          if (pendingSpanPruneCutoff > 0 && (Number(sp.endTs) || 0) < pendingSpanPruneCutoff) continue;
          const info = stmts.insertSpan.run(
            String(sp.email || ''),
            Number(sp.startTs) || 0,
            Number(sp.endTs) || 0
          );
          insertedSpanIds.push([sp, Number(info.lastInsertRowid)]);
        }
      }
      if (runSlow) {
        for (const sp of dirtyUpdatedSpans) {
          const rowId = spanDbIds.get(sp);
          if (rowId > 0) {
            stmts.updateSpan.run(Number(sp.endTs) || 0, rowId);
          }
        }
        for (const name of dirtyCacheFiles) {
          const entry = fileCache.get(name);
          if (entry) {
            stmts.upsertCache.run(
              name,
              String(entry.sig || ''),
              Number(entry.deletedAt) > 0 ? Math.round(Number(entry.deletedAt)) : 0,
              JSON.stringify(Array.isArray(entry.records) ? entry.records : [])
            );
          } else {
            stmts.deleteCache.run(name);
          }
        }
      }
      db.exec('COMMIT');
      if (runFast) {
        for (let i = 0; i < insertedSpanIds.length; i++) {
          spanDbIds.set(insertedSpanIds[i][0], insertedSpanIds[i][1]);
        }
        dirtyAccounts.clear();
        pendingEvents.length = 0;
        pendingEventPrunes.clear();
        pendingNewSpans.length = 0;
        pendingSpanPruneCutoff = 0;
      }
      if (runSlow) {
        dirtyCacheFiles.clear();
        dirtyUpdatedSpans.clear();
      }
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      log(`[usage-stats] SQLite flush failed: ${err?.message || err}`);
    }
  }

  function scheduleFastFlush() {
    if (!db || fastTimer) return;
    fastTimer = setTimeout(() => {
      fastTimer = null;
      flushPendingWrites({ includeFast: true, includeSlow: false });
    }, 2_000);
    fastTimer.unref?.();
  }

  function scheduleSlowFlush() {
    if (!db || slowTimer) return;
    slowTimer = setTimeout(() => {
      slowTimer = null;
      flushPendingWrites({ includeFast: true, includeSlow: true });
    }, 30_000);
    slowTimer.unref?.();
  }

  // Monotonic sequence counters for zero-cost memoization of pure projections
  let ledgerSeq = 1;
  let cacheSeq = 1;
  let flatRecordsCacheSeq = -1;
  let flatRecordsCache = [];
  const projectionCache = new Map(); // normEmail -> { key, result }

  let cachedDirMtimeMs = -1;
  let cachedDbEntries = [];
  let lastDirReadAt = 0;
  let lastFlushScanAt = 0;

  function getExchangeRate() {
    const rate = Number(pricingManager?.exchangeRate?.rate);
    return Number.isFinite(rate) && rate > 0 ? rate : 6.7118;
  }

  function getPricingSig() {
    const rate = getExchangeRate();
    const updatedAt = pricingManager?.updatedAt || pricingManager?.exchangeRate?.date || '';
    return `${rate}|${updatedAt}`;
  }

  function computeRecordCostUsd(rec) {
    if (!pricingManager || typeof pricingManager.calculate !== 'function') {
      return {
        available: false,
        usd: 0,
        normalizedModel: normalizePricingModel(rec.model, rec.modelLabel) || '',
        provider: '',
      };
    }
    const inputTokens = (Number(rec.uncachedIn) || 0) + (Number(rec.cachedIn) || 0);
    const outTokens = Number(rec.out) || 0;
    const cost = pricingManager.calculate(
      rec.model,
      {
        inputTokens,
        uncachedInputTokens: Number(rec.uncachedIn) || 0,
        cachedInputTokens: Number(rec.cachedIn) || 0,
        outputTokens: outTokens,
        thinkingTokens: Number(rec.think) || 0,
      },
      { modelLabel: rec.modelLabel, contextTier: rec.tier }
    );
    return {
      available: Boolean(cost?.available),
      usd: cost?.available ? Number(cost.total || 0) : 0,
      normalizedModel: cost?.normalizedModel || normalizePricingModel(rec.model, rec.modelLabel) || '',
      provider: cost?.provider || '',
    };
  }

  function getFlatRecords() {
    if (flatRecordsCacheSeq === cacheSeq) return flatRecordsCache;
    // 跨库按 executionId 去重：分支会话会拷贝母会话全部历史 gen_metadata，同一 execId 仅保留调用最完整的单一来源
    const execStatsByFile = new Map(); // execId -> Map<fileName, { calls, tokens }>
    for (const [fileName, entry] of fileCache.entries()) {
      const recs = entry?.records || [];
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        const execId = typeof r?.execId === 'string' ? r.execId : '';
        if (!execId || !(Number(r.tsMs) > 0)) continue;
        let fm = execStatsByFile.get(execId);
        if (!fm) {
          fm = new Map();
          execStatsByFile.set(execId, fm);
        }
        let st = fm.get(fileName);
        if (!st) {
          st = { calls: 0, tokens: 0 };
          fm.set(fileName, st);
        }
        st.calls += Number(r.calls) || 0;
        st.tokens += (Number(r.uncachedIn) || 0) + (Number(r.cachedIn) || 0) + (Number(r.out) || 0);
      }
    }
    const execOwnerFile = new Map();
    for (const [execId, fm] of execStatsByFile.entries()) {
      if (fm.size <= 1) continue;
      let bestFile = '';
      let bestCalls = -1;
      let bestTokens = -1;
      for (const [fn, st] of fm.entries()) {
        if (
          st.calls > bestCalls ||
          (st.calls === bestCalls && st.tokens > bestTokens) ||
          (st.calls === bestCalls && st.tokens === bestTokens && (!bestFile || fn < bestFile))
        ) {
          bestFile = fn;
          bestCalls = st.calls;
          bestTokens = st.tokens;
        }
      }
      execOwnerFile.set(execId, bestFile);
    }

    const out = [];
    for (const [fileName, entry] of fileCache.entries()) {
      const recs = entry?.records || [];
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        if (!r || !(Number(r.tsMs) > 0)) continue;
        const execId = typeof r.execId === 'string' ? r.execId : '';
        if (execId) {
          const owner = execOwnerFile.get(execId);
          if (owner && owner !== fileName) continue;
        }
        out.push({ ...r, fileName });
      }
    }
    flatRecordsCache = out;
    flatRecordsCacheSeq = cacheSeq;
    return out;
  }

  function flushSync({ close = false } = {}) {
    if (fastTimer) {
      clearTimeout(fastTimer);
      fastTimer = null;
    }
    if (slowTimer) {
      clearTimeout(slowTimer);
      slowTimer = null;
    }
    flushPendingWrites({ includeFast: true, includeSlow: true });
    if (close && db) {
      try {
        db.close();
      } catch {}
      db = null;
      stmts = null;
    }
  }

  function close() {
    flushSync({ close: true });
  }

  function ensureAccountBucket(email, planName = '') {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    let acct = historyStore.accounts[norm];
    let acctDirty = false;
    if (!acct || typeof acct !== 'object') {
      acct = {
        email: String(email || norm).trim(),
        planName: String(planName || '').trim(),
        knownPools: [],
        events: [],
        legacyHistory: [],
        deletedIds: [],
      };
      historyStore.accounts[norm] = acct;
      acctDirty = true;
    } else {
      const nextEmail = email ? String(email).trim() : '';
      if (nextEmail && nextEmail !== acct.email) {
        acct.email = nextEmail;
        acctDirty = true;
      }
      const nextPlan = planName ? String(planName).trim() : '';
      if (nextPlan && nextPlan !== acct.planName) {
        acct.planName = nextPlan;
        acctDirty = true;
      }
      if (!Array.isArray(acct.knownPools)) acct.knownPools = [];
      if (!Array.isArray(acct.events)) acct.events = [];
      if (!Array.isArray(acct.legacyHistory)) acct.legacyHistory = [];
      if (!Array.isArray(acct.deletedIds)) acct.deletedIds = [];
    }
    if (acctDirty) {
      dirtyAccounts.add(norm);
      scheduleFastFlush();
    }
    return acct;
  }

  function touchAccountSpan(normEmail, nowMs = Date.now()) {
    if (!normEmail) return false;
    const spans = historyStore.accountSpans;
    const last = spans.length > 0 ? spans[spans.length - 1] : null;
    if (
      last &&
      last.email === normEmail &&
      nowMs >= (Number(last.startTs) || 0) &&
      nowMs - (Number(last.endTs) || 0) <= SPAN_MERGE_GAP_MS
    ) {
      if (nowMs > last.endTs) {
        last.endTs = nowMs;
        ledgerSeq += 1;
        // 纯尾时顺延走 30s 慢队列按行 UPDATE，避免高频聊天时每 1.5s 刷盘
        if (spanDbIds.has(last)) {
          dirtyUpdatedSpans.add(last);
        }
        scheduleSlowFlush();
        return true;
      }
      return false;
    }
    const created = { email: normEmail, startTs: nowMs, endTs: nowMs };
    spans.push(created);
    pendingNewSpans.push(created);
    // Prune old spans beyond retention window
    const cutoff = nowMs - EVENT_RETENTION_MS;
    let pruned = false;
    while (spans.length > 0 && (Number(spans[0].endTs) || 0) < cutoff) {
      const removed = spans.shift();
      dirtyUpdatedSpans.delete(removed);
      pruned = true;
    }
    if (pruned && cutoff > pendingSpanPruneCutoff) {
      pendingSpanPruneCutoff = cutoff;
    }
    ledgerSeq += 1;
    scheduleFastFlush();
    return true;
  }

  function listConversationDbEntries(nowMs = Date.now(), { force = false } = {}) {
    if (!conversationsDir) return [];
    let dirMtime = -1;
    try {
      const st = fs.statSync(conversationsDir, { throwIfNoEntry: false });
      if (!st) return [];
      dirMtime = Number(st.mtimeMs || 0);
    } catch {
      return [];
    }
    if (!force && cachedDbEntries.length > 0 && dirMtime === cachedDirMtimeMs && nowMs - lastDirReadAt < 30_000) {
      return cachedDbEntries;
    }
    try {
      const entries = fs.readdirSync(conversationsDir);
      cachedDbEntries = entries.filter((name) => UUID_DB_RE.test(name));
      cachedDirMtimeMs = dirMtime;
      lastDirReadAt = nowMs;
      return cachedDbEntries;
    } catch {
      return cachedDbEntries;
    }
  }

  function refreshSingleDbFile(filename, fullPath) {
    const sig = getDbSignature(fullPath);
    if (!sig) return false;
    const prev = fileCache.get(filename);
    if (prev && prev.sig === sig && !prev.deletedAt) return false;
    const parsed = parseConversationUsageRecords(fullPath);
    if (!parsed.ok) return false;
    fileCache.set(filename, { sig, records: parsed.records });
    cacheSeq += 1;
    dirtyCacheFiles.add(filename);
    scheduleSlowFlush();
    return true;
  }

  function refreshRecentlyModifiedDbs(nowMs = Date.now(), { force = false } = {}) {
    if (!conversationsDir) return false;
    if (!force && nowMs - lastFlushScanAt < 8_000) return false;
    lastFlushScanAt = nowMs;
    const names = listConversationDbEntries(nowMs, { force });
    let anyChanged = false;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const fullPath = path.join(conversationsDir, name);
      if (refreshSingleDbFile(name, fullPath)) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  function pruneAndFreezeAccountEvents(acct, normEmail, nowMs) {
    if (!acct || !Array.isArray(acct.events) || acct.events.length === 0) return false;
    const cutoff = nowMs - EVENT_RETENTION_MS;
    if ((Number(acct.events[0]?.ts) || nowMs) >= cutoff) return false;

    // Freeze any expired cycles older than FREEZE_EXPIRED_AFTER_MS before pruning old events
    const proj = getProjectedForAccount(normEmail, acct, nowMs);
    const seenLegacyIds = new Set(acct.legacyHistory.map((h) => h?.id).filter(Boolean));
    const deletedSet = new Set(acct.deletedIds || []);
    let changed = false;
    for (let i = 0; i < proj.history.length; i++) {
      const h = proj.history[i];
      if (!h || seenLegacyIds.has(h.id) || deletedSet.has(h.id)) continue;
      if (h.resetTs > 0 && nowMs - h.resetTs > FREEZE_EXPIRED_AFTER_MS) {
        acct.legacyHistory.unshift({ ...h });
        seenLegacyIds.add(h.id);
        changed = true;
      }
    }
    if (acct.legacyHistory.length > MAX_HISTORY_PER_ACCOUNT) {
      acct.legacyHistory.sort((a, b) => (Number(b?.endTs) || 0) - (Number(a?.endTs) || 0));
      acct.legacyHistory.length = MAX_HISTORY_PER_ACCOUNT;
    }

    const beforeLen = acct.events.length;
    acct.events = acct.events.filter((e) => (Number(e?.ts) || 0) >= cutoff);
    const pruned = acct.events.length !== beforeLen;
    if (pruned) {
      changed = true;
      ledgerSeq += 1;
      const prevCutoff = pendingEventPrunes.get(normEmail) || 0;
      if (cutoff > prevCutoff) {
        pendingEventPrunes.set(normEmail, cutoff);
      }
    }
    if (changed) {
      dirtyAccounts.add(normEmail);
      scheduleFastFlush();
    }
    return changed;
  }

  function getProjectedForAccount(normEmail, acct, nowMs = Date.now()) {
    // Quantize nowMs to 15s buckets for cache hits while still settling 30s flush-grace promptly
    const timeBucket = Math.floor(nowMs / 15_000);
    const key = `${ledgerSeq}|${cacheSeq}|${getPricingSig()}|${timeBucket}`;
    const cached = projectionCache.get(normEmail);
    if (cached && cached.key === key) return cached.result;

    const result = projectAccountCycles({
      acct,
      normEmail,
      accountSpans: historyStore.accountSpans,
      allRecords: getFlatRecords(),
      priceRecordFn: computeRecordCostUsd,
      nowMs,
    });
    projectionCache.set(normEmail, { key, result });
    return result;
  }

  function recordQuotaSnapshot({ email, planName = '', quota, nowMs = Date.now() } = {}) {
    const norm = normalizeEmail(email);
    const groups = Array.isArray(quota?.groups) ? quota.groups : [];
    if (!norm || groups.length === 0) return false;

    const acct = ensureAccountBucket(email, planName);
    if (!acct) return false;

    let changed = touchAccountSpan(norm, nowMs);

    const poolSet = new Set(acct.knownPools);
    for (const g of groups) {
      poolSet.add(classifyPoolKeyFromGroup(g));
    }
    const nextPools = [...poolSet];
    if (nextPools.length !== acct.knownPools.length) {
      acct.knownPools = nextPools;
      dirtyAccounts.add(norm);
      scheduleFastFlush();
      changed = true;
    }

    const effPlan = String(planName || acct.planName || '').trim();
    let hadDrop = false;

    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const poolKey = classifyPoolKeyFromGroup(g);
      const groupName = String(g?.displayName || '').trim() || shortPoolDisplayName(poolKey);
      const buckets = Array.isArray(g?.buckets) ? g.buckets : [];

      for (let j = 0; j < buckets.length; j++) {
        const b = buckets[j];
        if (!b || b.disabled) continue;
        const win = normalizeWindow(b);
        if (!win) continue;
        const frac = Number(b.remainingFraction);
        if (!Number.isFinite(frac)) continue;
        const clampedFrac = Math.max(0, Math.min(1, frac));
        const resetTsRaw = Date.parse(String(b.resetTime || '').trim());
        const resetTs = Number.isFinite(resetTsRaw) && resetTsRaw > 0 ? resetTsRaw : 0;

        // Find last event for this (poolKey, win) for lossless deduplication
        let lastEvt = null;
        for (let k = acct.events.length - 1; k >= 0; k--) {
          const ev = acct.events[k];
          if (ev.poolKey === poolKey && ev.window === win) {
            lastEvt = ev;
            break;
          }
        }

        const bothIdleFull =
          Boolean(lastEvt) &&
          clampedFrac >= FULL_START_THRESHOLD &&
          Number(lastEvt.frac) >= FULL_START_THRESHOLD;
        const resetChanged =
          !lastEvt ||
          (!bothIdleFull &&
            ((lastEvt.resetTs === 0) !== (resetTs === 0) ||
              (resetTs > 0 && lastEvt.resetTs > 0 && !sameResetTs(lastEvt.resetTs, resetTs))));
        const fracChanged = !lastEvt || Math.abs(clampedFrac - Number(lastEvt.frac)) >= 0.001;
        const planChanged = !lastEvt || String(lastEvt.planName || '') !== effPlan;
        const heartbeatDue = !lastEvt || nowMs - (Number(lastEvt.ts) || 0) >= EVENT_HEARTBEAT_MS;

        if (lastEvt && clampedFrac < Number(lastEvt.frac) - 0.0005) {
          hadDrop = true;
        }

        if (resetChanged || fracChanged || planChanged || heartbeatDue) {
          const ev = {
            ts: nowMs,
            poolKey,
            groupName,
            window: win,
            planName: effPlan,
            frac: clampedFrac,
            resetTs,
          };
          acct.events.push(ev);
          pendingEvents.push({ normEmail: norm, ev });
          scheduleFastFlush();
          ledgerSeq += 1;
          changed = true;
        }
      }
    }

    if (refreshRecentlyModifiedDbs(nowMs, { force: hadDrop })) {
      changed = true;
    }
    if (pruneAndFreezeAccountEvents(acct, norm, nowMs)) {
      changed = true;
    }

    if (changed) historyStore.updatedAt = nowMs;
    return changed;
  }

  function onConversationUpdated({ email, dbPath, nowMs = Date.now() } = {}) {
    const norm = normalizeEmail(email);
    if (!norm || !dbPath) return false;
    const filename = path.basename(dbPath);
    if (!UUID_DB_RE.test(filename)) return false;
    const spanChanged = touchAccountSpan(norm, nowMs);
    const dbChanged = refreshSingleDbFile(filename, dbPath);
    return spanChanged || dbChanged;
  }

  /**
   * 最新周期优先规则解析官方参考满额：
   * 1. 本周期已完成 100% -> 0% 完整消耗：显示本周期实测；
   * 2. 本周期已达到推算门槛（含干净样本达标的残缺推算）：直接显示本周期推算（偏差超 25% 标为疑似调额），同时附带同套餐上次实测供对照；
   * 3. 本周期尚未达门槛：回退到同套餐最新一条有效历史记录（不区分实测/推算，按时间最新），避免陈旧实测永久锁死显示。
   */
  function resolveBucketCapacity(normEmail, acct, poolKey, win, currentPlanName = '', nowMs = Date.now()) {
    const rate = getExchangeRate();
    const minDeltaFrac = minEstDeltaForWindow(win);
    const effPlan = String(currentPlanName || acct?.planName || '').trim();
    const cycleKey = `${poolKey}::${win}`;
    const proj = getProjectedForAccount(normEmail, acct, nowMs);
    const rawCur = proj.activeByKey[cycleKey] || null;
    const cur = rawCur && (!rawCur.resetTs || rawCur.resetTs > nowMs - 60_000) ? rawCur : null;

    const curDelta = cur ? Math.max(0, (Number(cur.startFrac) || 0) - (Number(cur.minFrac) || 0)) : 0;
    const curUsedUsd = cur ? Number(cur.usedUsd) || 0 : 0;
    const curUsedTokens = cur ? Number(cur.usedTokens) || 0 : 0;
    const curInput = cur ? Number(cur.inputTokens) || 0 : 0;
    const curCached = cur ? Number(cur.cachedInputTokens) || 0 : 0;
    const curCacheHitRate = curInput > 0 ? curCached / curInput : 0;

    const currentUsed = cur
      ? {
          usd: curUsedUsd,
          cny: curUsedUsd * rate,
          tokens: curUsedTokens,
          deltaFrac: curDelta,
          startFrac: Number(cur.startFrac) || 0,
          minFrac: Number(cur.minFrac) || 0,
          cacheHitRate: curCacheHitRate,
          incomplete: Boolean(cur.incomplete),
          turns: Number(cur.turns) || 0,
          calls: Number(cur.calls) || 0,
        }
      : null;

    const estCalc = computeEffectiveCycleEst(cur, win);
    const curLiveEst = estCalc
      ? {
          usd: estCalc.usd,
          cny: estCalc.usd * rate,
          tokens: estCalc.tokens,
          deltaFrac: estCalc.deltaFrac,
          cacheHitRate: curCacheHitRate,
          partial: estCalc.partial,
          badDeltaFrac: estCalc.badDeltaFrac,
          segments: estCalc.segments,
        }
      : null;

    const singleCleanSeg = (cycle) => {
      const from = Number(cycle?.startFrac);
      const to = Number(cycle?.minFrac ?? cycle?.endFrac);
      return Number.isFinite(from) && Number.isFinite(to) && from > to
        ? [{ kind: 'clean', from, to }]
        : [];
    };

    // 1. 当前周期完整 100% -> 0% 实测
    if (cur && cur.completedFull && cur.startedFromFull && !cur.incomplete && curUsedTokens > 0 && curUsedUsd > 0) {
      return {
        status: 'actual',
        source: 'current-actual',
        segments: singleCleanSeg(cur),
        fullUsd: curUsedUsd,
        fullCny: curUsedUsd * rate,
        fullTokens: curUsedTokens,
        measuredAt: cur.completedAt || cur.lastSeenAt || nowMs,
        cacheHitRate: curCacheHitRate,
        deltaFrac: curDelta,
        planName: cur.planName || effPlan,
        currentUsed,
        currentLiveEst: null,
        lastActual: null,
        driftFromActual: null,
      };
    }

    const histList = proj.history;
    const planMatches = (h) => !effPlan || !h.planName || h.planName === effPlan;
    const latestActual =
      histList.find(
        (h) =>
          h.poolKey === poolKey &&
          h.window === win &&
          h.mode === 'actual' &&
          !h.incomplete &&
          h.fullUsd > 0 &&
          h.fullTokens > 0 &&
          planMatches(h)
      ) || null;
    const lastActualRef = latestActual
      ? {
          usd: latestActual.fullUsd,
          cny: latestActual.fullUsd * rate,
          tokens: latestActual.fullTokens,
          measuredAt: latestActual.endTs,
        }
      : null;

    // 2. 当前周期已有有效推算（完整或干净样本达标的残缺推算）：直接展示最新推算，并保留上次实测对照与调额偏差提醒
    if (curLiveEst) {
      const exceededActual = Boolean(
        latestActual &&
          cur &&
          !cur.incomplete &&
          latestActual.fullUsd > 0 &&
          curUsedUsd > latestActual.fullUsd * 1.15 &&
          cur.lastFrac > 0.05
      );
      const costDiverged = Boolean(
        latestActual &&
          curLiveEst.deltaFrac >= DRIFT_MIN_DELTA_FRAC &&
          latestActual.fullUsd > 0 &&
          Math.abs(curLiveEst.usd - latestActual.fullUsd) / latestActual.fullUsd > DRIFT_COST_RATIO_THRESHOLD
      );
      const isDrift = exceededActual || costDiverged;
      const pctChange =
        isDrift && latestActual.fullUsd > 0 ? (curLiveEst.usd - latestActual.fullUsd) / latestActual.fullUsd : 0;

      return {
        status: 'est',
        source: isDrift ? 'drift-est' : curLiveEst.partial ? 'current-partial-est' : 'current-est',
        partialEst: Boolean(curLiveEst.partial),
        cleanDeltaFrac: curLiveEst.deltaFrac,
        badDeltaFrac: curLiveEst.badDeltaFrac || 0,
        segments: curLiveEst.partial ? curLiveEst.segments || [] : singleCleanSeg(cur),
        fullUsd: curLiveEst.usd,
        fullCny: curLiveEst.cny,
        fullTokens: curLiveEst.tokens,
        measuredAt: cur.lastSeenAt || nowMs,
        cacheHitRate: curCacheHitRate,
        deltaFrac: curLiveEst.deltaFrac,
        planName: effPlan,
        currentUsed,
        currentLiveEst: curLiveEst,
        lastActual: lastActualRef,
        driftFromActual: isDrift
          ? {
              prevUsd: latestActual.fullUsd,
              prevCny: latestActual.fullUsd * rate,
              prevTokens: latestActual.fullTokens,
              prevMeasuredAt: latestActual.endTs,
              pctChange,
            }
          : null,
      };
    }

    // 3. 当前周期未达推算门槛：按时间最新取同套餐最近一条有效历史记录（实测或达标推算）
    const latestHist =
      histList.find(
        (h) =>
          h.poolKey === poolKey &&
          h.window === win &&
          h.fullUsd > 0 &&
          h.fullTokens > 0 &&
          planMatches(h) &&
          ((h.mode === 'actual' && !h.incomplete) ||
            (h.mode === 'est' &&
              (!h.incomplete || h.partialEst) &&
              Number(h.cleanDeltaFrac || h.deltaFrac) >= minDeltaFrac))
      ) || null;

    if (latestHist) {
      const histCacheHit =
        Number(latestHist.inputTokens) > 0
          ? Number(latestHist.cachedInputTokens || 0) / Number(latestHist.inputTokens)
          : 0;
      if (latestHist.mode === 'actual' && !latestHist.incomplete) {
        return {
          status: 'actual',
          source: 'last-actual',
          segments: singleCleanSeg(latestHist),
          fullUsd: latestHist.fullUsd,
          fullCny: latestHist.fullUsd * rate,
          fullTokens: latestHist.fullTokens,
          measuredAt: latestHist.endTs,
          cacheHitRate: histCacheHit,
          deltaFrac: latestHist.deltaFrac,
          planName: latestHist.planName || effPlan,
          currentUsed,
          currentLiveEst: null,
          lastActual: null,
          driftFromActual: null,
        };
      }
      return {
        status: 'est',
        source: latestHist.partialEst ? 'last-partial-est' : 'last-est',
        partialEst: Boolean(latestHist.partialEst),
        cleanDeltaFrac: Number(latestHist.cleanDeltaFrac || latestHist.deltaFrac) || 0,
        badDeltaFrac: Number(latestHist.badDeltaFrac) || 0,
        segments:
          latestHist.partialEst && Array.isArray(latestHist.segments)
            ? latestHist.segments
            : singleCleanSeg(latestHist),
        fullUsd: latestHist.fullUsd,
        fullCny: latestHist.fullUsd * rate,
        fullTokens: latestHist.fullTokens,
        measuredAt: latestHist.endTs,
        cacheHitRate: histCacheHit,
        deltaFrac: latestHist.deltaFrac,
        planName: latestHist.planName || effPlan,
        currentUsed,
        currentLiveEst: null,
        lastActual: lastActualRef,
        driftFromActual: null,
      };
    }

    return {
      status: 'none',
      source: 'none',
      fullUsd: 0,
      fullCny: 0,
      fullTokens: 0,
      measuredAt: 0,
      cacheHitRate: 0,
      deltaFrac: curDelta,
      planName: effPlan,
      currentUsed,
      currentLiveEst: null,
      lastActual: lastActualRef,
      driftFromActual: null,
    };
  }

  function getQuotaSummaryPayload(nowMs = Date.now()) {
    const rate = getExchangeRate();
    const byAccount = {};
    for (const [normEmail, acct] of Object.entries(historyStore.accounts)) {
      if (!acct || typeof acct !== 'object') continue;
      const proj = getProjectedForAccount(normEmail, acct, nowMs);
      const poolKeys = new Set(Array.isArray(acct.knownPools) ? acct.knownPools : []);
      for (const c of Object.values(proj.activeByKey)) {
        if (c?.poolKey) poolKeys.add(c.poolKey);
      }
      for (const h of proj.history) {
        if (h?.poolKey) poolKeys.add(h.poolKey);
      }
      const pools = {};
      for (const poolKey of poolKeys) {
        const c5h = resolveBucketCapacity(normEmail, acct, poolKey, '5h', acct.planName, nowMs);
        const cWk = resolveBucketCapacity(normEmail, acct, poolKey, 'weekly', acct.planName, nowMs);
        pools[poolKey] = {
          poolKey,
          groupName:
            proj.activeByKey[`${poolKey}::5h`]?.groupName ||
            proj.activeByKey[`${poolKey}::weekly`]?.groupName ||
            shortPoolDisplayName(poolKey),
          '5h': c5h,
          weekly: cWk,
        };
      }
      byAccount[normEmail] = {
        email: acct.email || normEmail,
        planName: acct.planName || '',
        pools,
      };
    }
    return {
      updatedAt: nowMs,
      exchangeRate: {
        rate,
        date: pricingManager?.exchangeRate?.date || '',
        fallback: Boolean(pricingManager?.exchangeRate?.fallback),
      },
      byAccount,
    };
  }

  function getQuotaHistoryPayload({ email = '', window = 'all', nowMs = Date.now() } = {}) {
    const rate = getExchangeRate();
    const filterEmail = normalizeEmail(email);
    const filterWin = window === '5h' || window === 'weekly' ? window : 'all';

    const accounts = [];
    const summaries = [];
    const records = [];

    for (const [normEmail, acct] of Object.entries(historyStore.accounts)) {
      if (!acct || typeof acct !== 'object') continue;
      const proj = getProjectedForAccount(normEmail, acct, nowMs);
      accounts.push({
        email: acct.email || normEmail,
        normEmail,
        planName: acct.planName || '',
      });

      const poolKeys = new Set(Array.isArray(acct.knownPools) ? acct.knownPools : []);
      for (const c of Object.values(proj.activeByKey)) {
        if (c?.poolKey) poolKeys.add(c.poolKey);
      }
      for (const h of proj.history) {
        if (h?.poolKey) poolKeys.add(h.poolKey);
      }

      for (const poolKey of poolKeys) {
        for (const win of ['5h', 'weekly']) {
          const cap = resolveBucketCapacity(normEmail, acct, poolKey, win, acct.planName, nowMs);
          if (cap.status === 'none' && !cap.currentUsed?.tokens) continue;
          summaries.push({
            email: acct.email || normEmail,
            normEmail,
            planName: acct.planName || '',
            poolKey,
            groupName: proj.activeByKey[`${poolKey}::${win}`]?.groupName || shortPoolDisplayName(poolKey),
            window: win,
            ...cap,
          });
        }
      }

      if (filterEmail && normEmail !== filterEmail) continue;

      const archivedIds = new Set(proj.history.map((h) => h.id));
      const deletedSet = new Set(Array.isArray(acct.deletedIds) ? acct.deletedIds : []);
      const hasSameResetInHistory = (cycle) =>
        proj.history.some(
          (h) => h.poolKey === cycle.poolKey && h.window === cycle.window && sameResetTs(h.resetTs, cycle.resetTs)
        );
      for (const cycle of Object.values(proj.activeByKey)) {
        if (!cycle || archivedIds.has(cycle.id) || deletedSet.has(cycle.id) || hasSameResetInHistory(cycle)) continue;
        if (filterWin !== 'all' && cycle.window !== filterWin) continue;
        if (cycle.resetTs > 0 && cycle.resetTs < nowMs - 60_000) continue;
        const deltaFrac = Math.max(0, (Number(cycle.startFrac) || 0) - (Number(cycle.minFrac) || 0));
        const usedTokens = Number(cycle.usedTokens) || 0;
        const usedUsd = Number(cycle.usedUsd) || 0;
        const isActual = Boolean(
          cycle.completedFull && cycle.startedFromFull && !cycle.incomplete && usedTokens > 0 && usedUsd > 0
        );
        const estCalc = isActual ? null : computeEffectiveCycleEst(cycle, cycle.window);
        if (!isActual && !estCalc) {
          continue;
        }
        const fullUsd = isActual ? usedUsd : estCalc.usd;
        const fullTokens = isActual ? usedTokens : estCalc.tokens;
        if (!Number.isFinite(fullUsd) || fullUsd <= 0 || !Number.isFinite(fullTokens) || fullTokens <= 0) continue;
        records.push({
          id: cycle.id,
          isActive: true,
          email: acct.email || normEmail,
          normEmail,
          poolKey: cycle.poolKey,
          groupName: cycle.groupName || shortPoolDisplayName(cycle.poolKey),
          window: cycle.window,
          planName: cycle.planName || acct.planName || '',
          startTs: cycle.firstSeenAt || nowMs,
          endTs: cycle.lastSeenAt || nowMs,
          resetTs: cycle.resetTs || 0,
          startFrac: Number(cycle.startFrac) || 0,
          endFrac: Number(cycle.minFrac) || 0,
          deltaFrac,
          mode: isActual ? 'actual' : 'est',
          incomplete: Boolean(cycle.incomplete),
          ...(estCalc?.partial
            ? {
                partialEst: true,
                cleanDeltaFrac: estCalc.deltaFrac,
                badDeltaFrac: estCalc.badDeltaFrac,
                segments: estCalc.segments || [],
              }
            : {}),
          usedUsd,
          usedCny: usedUsd * rate,
          fullUsd,
          fullCny: fullUsd * rate,
          usedTokens,
          fullTokens,
          cacheHitRate:
            Number(cycle.inputTokens) > 0
              ? Number(cycle.cachedInputTokens || 0) / Number(cycle.inputTokens)
              : 0,
          turns: Number(cycle.turns) || 0,
          calls: Number(cycle.calls) || 0,
        });
      }

      for (const h of proj.history) {
        if (filterWin !== 'all' && h.window !== filterWin) continue;
        const isActual = h.mode === 'actual' && !h.incomplete;
        const okPartial = Boolean(h.incomplete && h.partialEst && Number(h.cleanDeltaFrac) >= minEstDeltaForWindow(h.window));
        if (!isActual && !okPartial && (h.incomplete || Number(h.deltaFrac) < minEstDeltaForWindow(h.window))) continue;
        records.push({
          ...h,
          isActive: false,
          normEmail,
          usedCny: (Number(h.usedUsd) || 0) * rate,
          fullCny: (Number(h.fullUsd) || 0) * rate,
          cacheHitRate:
            Number(h.inputTokens) > 0 ? Number(h.cachedInputTokens || 0) / Number(h.inputTokens) : 0,
        });
      }
    }

    records.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return (Number(b.endTs) || 0) - (Number(a.endTs) || 0);
    });

    return {
      updatedAt: nowMs,
      exchangeRate: {
        rate,
        date: pricingManager?.exchangeRate?.date || '',
        fallback: Boolean(pricingManager?.exchangeRate?.fallback),
      },
      accounts,
      summaries,
      records,
    };
  }

  function deleteHistoryItem({ email, id } = {}) {
    const norm = normalizeEmail(email);
    const acct = historyStore.accounts[norm];
    if (!acct || !id) return false;
    let changed = false;
    const before = acct.legacyHistory.length;
    acct.legacyHistory = acct.legacyHistory.filter((h) => h.id !== id);
    if (acct.legacyHistory.length !== before) changed = true;
    if (!acct.deletedIds.includes(id)) {
      acct.deletedIds.push(id);
      if (acct.deletedIds.length > MAX_HISTORY_PER_ACCOUNT) {
        acct.deletedIds.splice(0, acct.deletedIds.length - MAX_HISTORY_PER_ACCOUNT);
      }
      changed = true;
    }
    if (changed) {
      ledgerSeq += 1;
      historyStore.updatedAt = Date.now();
      dirtyAccounts.add(norm);
      scheduleFastFlush();
    }
    return changed;
  }

  async function refreshUsageCache({ force = false } = {}) {
    if (activeScanPromise) return activeScanPromise;
    activeScanPromise = (async () => {
      if (!conversationsDir || !fs.existsSync(conversationsDir)) {
        return { scanned: 0, totalFiles: 0 };
      }
      let entries;
      try {
        entries = await fsp.readdir(conversationsDir);
      } catch {
        return { scanned: 0, totalFiles: 0 };
      }

      const now = Date.now();
      const dbFiles = entries.filter((name) => UUID_DB_RE.test(name));
      const liveSet = new Set(dbFiles);
      let dirty = false;

      // Retain cached records of deleted .db files for 30 days so deleting a chat never drops recent cycle totals
      for (const [cachedName, entry] of [...fileCache.entries()]) {
        if (!liveSet.has(cachedName)) {
          if (!entry.deletedAt) {
            entry.deletedAt = now;
            dirtyCacheFiles.add(cachedName);
            dirty = true;
          } else if (now - entry.deletedAt > DELETED_DB_RETENTION_MS) {
            fileCache.delete(cachedName);
            dirtyCacheFiles.add(cachedName);
            dirty = true;
          }
        } else if (entry.deletedAt) {
          delete entry.deletedAt;
          dirtyCacheFiles.add(cachedName);
          dirty = true;
        }
      }

      let scanned = 0;
      let batchCount = 0;
      for (let i = 0; i < dbFiles.length; i++) {
        const name = dbFiles[i];
        const fullPath = path.join(conversationsDir, name);
        const sig = getDbSignature(fullPath);
        if (!sig) continue;
        const prev = fileCache.get(name);
        if (!force && prev && prev.sig === sig && !prev.deletedAt) continue;

        const parsed = parseConversationUsageRecords(fullPath);
        if (parsed.ok) {
          fileCache.set(name, { sig, records: parsed.records });
          dirtyCacheFiles.add(name);
          scanned += 1;
          dirty = true;
        }
        batchCount += 1;
        if (batchCount % 10 === 0) {
          await new Promise((r) => setImmediate(r));
        }
      }

      if (dirty) {
        cacheSeq += 1;
      }
      if (dirty || dirtyCacheFiles.size > 0) {
        flushPendingWrites({ includeFast: true, includeSlow: true });
      }
      return { scanned, totalFiles: dbFiles.length };
    })().finally(() => {
      activeScanPromise = null;
    });
    return activeScanPromise;
  }

  async function queryTimeRangeStats({
    preset = '7d',
    startMs: reqStartMs = 0,
    endMs: reqEndMs = 0,
    forceRefresh = false,
  } = {}) {
    await refreshUsageCache({ force: Boolean(forceRefresh) });

    const now = Date.now();
    const rate = getExchangeRate();
    let startMs = 0;
    let endMs = now;

    if (preset === '5h') {
      startMs = now - 5 * 3600 * 1000;
    } else if (preset === 'today') {
      startMs = startOfLocalDay(now);
    } else if (preset === '7d') {
      startMs = startOfLocalDay(now - 6 * 24 * 3600 * 1000);
    } else if (preset === '30d') {
      startMs = startOfLocalDay(now - 29 * 24 * 3600 * 1000);
    } else if (preset === 'custom') {
      startMs = Number(reqStartMs) > 0 ? Number(reqStartMs) : startOfLocalDay(now - 6 * 24 * 3600 * 1000);
      endMs = Number(reqEndMs) > 0 ? Number(reqEndMs) : now;
      if (endMs < startMs) {
        const tmp = startMs;
        startMs = endMs;
        endMs = tmp;
      }
    } else {
      startMs = 0;
      endMs = now;
    }

    let earliestTs = Infinity;
    const matched = [];
    const activeConvs = new Set();
    const activeTurns = new Set();

    const flatRecords = getFlatRecords();
    for (let i = 0; i < flatRecords.length; i++) {
      const rec = flatRecords[i];
      const fileName = rec.fileName;
      const ts = Number(rec.tsMs) || 0;
      if (ts <= 0) continue;
      if (startMs > 0 && ts < startMs) continue;
      if (endMs > 0 && ts > endMs) continue;
      if (ts < earliestTs) earliestTs = ts;
      matched.push({ fileName, rec });
      activeConvs.add(fileName);
      if (rec.turnIdx >= 0) activeTurns.add(`${fileName}#${rec.turnIdx}`);
    }

    const effectiveStart =
      preset === 'all'
        ? Number.isFinite(earliestTs)
          ? earliestTs
          : startOfLocalDay(now - 6 * 24 * 3600 * 1000)
        : startMs;
    const buckets = buildTimeBuckets(effectiveStart, endMs, preset);

    let totalUsd = 0;
    let totalTokens = 0;
    let inputTokens = 0;
    let uncachedInputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let totalCalls = 0;
    let pricedTokens = 0;

    const modelMap = new Map();

    for (let i = 0; i < matched.length; i++) {
      const { rec } = matched[i];
      const uncached = Number(rec.uncachedIn) || 0;
      const cached = Number(rec.cachedIn) || 0;
      const out = Number(rec.out) || 0;
      const think = Number(rec.think) || 0;
      const inp = uncached + cached;
      const tok = inp + out;
      const calls = Number(rec.calls) || 0;

      const cost = computeRecordCostUsd(rec);
      totalUsd += cost.usd;
      totalTokens += tok;
      inputTokens += inp;
      uncachedInputTokens += uncached;
      cachedInputTokens += cached;
      outputTokens += out;
      thinkingTokens += think;
      totalCalls += calls;
      if (cost.available) pricedTokens += tok;

      const mKey = cost.normalizedModel || rec.model || rec.modelLabel || 'unknown';
      let mEntry = modelMap.get(mKey);
      if (!mEntry) {
        mEntry = {
          model: mKey,
          label: formatModelDisplayName(cost.normalizedModel, rec.model, rec.modelLabel),
          provider: cost.provider || '',
          usd: 0,
          cny: 0,
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          calls: 0,
          priced: cost.available,
        };
        modelMap.set(mKey, mEntry);
      }
      mEntry.usd += cost.usd;
      mEntry.totalTokens += tok;
      mEntry.inputTokens += inp;
      mEntry.cachedInputTokens += cached;
      mEntry.outputTokens += out;
      mEntry.thinkingTokens += think;
      mEntry.calls += calls;

      const ts = Number(rec.tsMs) || 0;
      let lo = 0;
      let hi = buckets.length - 1;
      let bIdx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (ts < buckets[mid].startMs) {
          hi = mid - 1;
        } else if (ts >= buckets[mid].endMs) {
          lo = mid + 1;
        } else {
          bIdx = mid;
          break;
        }
      }
      if (bIdx < 0 && buckets.length > 0 && ts >= buckets[buckets.length - 1].startMs) {
        bIdx = buckets.length - 1;
      }
      if (bIdx >= 0) {
        const b = buckets[bIdx];
        b.usd += cost.usd;
        b.totalTokens += tok;
        b.calls += calls;
      }
    }

    for (let i = 0; i < buckets.length; i++) {
      buckets[i].cny = buckets[i].usd * rate;
    }

    const byModel = [...modelMap.values()]
      .map((m) => ({
        ...m,
        cny: m.usd * rate,
        cacheHitRate: m.inputTokens > 0 ? m.cachedInputTokens / m.inputTokens : 0,
        shareUsd: totalUsd > 0 ? m.usd / totalUsd : 0,
        shareTokens: totalTokens > 0 ? m.totalTokens / totalTokens : 0,
      }))
      .sort((a, b) => b.usd - a.usd || b.totalTokens - a.totalTokens);

    return {
      preset,
      startMs: effectiveStart,
      endMs,
      updatedAt: now,
      totalDbFiles: fileCache.size,
      exchangeRate: {
        rate,
        date: pricingManager?.exchangeRate?.date || '',
        fallback: Boolean(pricingManager?.exchangeRate?.fallback),
      },
      summary: {
        totalUsd,
        totalCny: totalUsd * rate,
        totalTokens,
        inputTokens,
        uncachedInputTokens,
        cachedInputTokens,
        outputTokens,
        thinkingTokens,
        cacheHitRate: inputTokens > 0 ? cachedInputTokens / inputTokens : 0,
        turns: activeTurns.size,
        calls: totalCalls,
        conversations: activeConvs.size,
        pricedRatio: totalTokens > 0 ? pricedTokens / totalTokens : 1,
      },
      series: buckets,
      byModel,
    };
  }

  return {
    recordQuotaSnapshot,
    onConversationUpdated,
    getQuotaSummaryPayload,
    getQuotaHistoryPayload,
    deleteHistoryItem,
    queryTimeRangeStats,
    refreshUsageCache,
    flushSync,
    close,
  };
}
