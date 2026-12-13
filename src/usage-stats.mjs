import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { readJsonSyncSafe, writeJsonAtomic, writeJsonAtomicSync as writeJsonAtomicSyncRaw } from './json-store.mjs';
import { getDbSignature, parseConversationUsageRecords } from './proto-metrics.mjs';
import { normalizePricingModel } from './token-pricing.mjs';

const UUID_DB_RE = /^[0-9a-f-]{36}\.db$/i;
const RESET_MATCH_TOLERANCE_MS = 10 * 60 * 1000;
const FULL_START_THRESHOLD = 0.995;
const DEPLETED_THRESHOLD = 0.015;
const MIN_EST_DELTA_FRAC_5H = 0.1;
const MIN_EST_DELTA_FRAC_WEEKLY = 0.05;
const ZERO_LOCAL_DROP_THRESH_5H = 0.03;
const ZERO_LOCAL_DROP_THRESH_WEEKLY = 0.015;
const BYPASS_DROP_THRESH_5H = 0.05;
const BYPASS_DROP_THRESH_WEEKLY = 0.03;
const MIN_BYPASS_LOCAL_TOKENS = 50_000;
const MIN_BYPASS_RATE_RATIO = 0.25;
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

function writeJsonAtomicSync(filePath, data) {
  if (!filePath) return;
  try {
    writeJsonAtomicSyncRaw(filePath, data, { pretty: false });
  } catch {}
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

  // Track baseline fullUsd per (poolKey, window, planName) from legacy records first
  const baselineFullUsdByKey = new Map();
  const recordBaseline = (poolKey, win, planName, fullUsd) => {
    if (!(fullUsd > 0)) return;
    const k = `${poolKey}::${win}::${String(planName || '').trim()}`;
    if (!baselineFullUsdByKey.has(k)) {
      baselineFullUsdByKey.set(k, fullUsd);
    }
  };
  for (let i = 0; i < legacyList.length; i++) {
    const h = legacyList[i];
    if (h.mode === 'actual' && !h.incomplete && Number(h.fullUsd) > 0) {
      recordBaseline(h.poolKey, h.window, h.planName, Number(h.fullUsd));
    }
  }
  for (let i = 0; i < legacyList.length; i++) {
    const h = legacyList[i];
    if (!h.incomplete && Number(h.deltaFrac) >= minEstDeltaForWindow(h.window) && Number(h.fullUsd) > 0) {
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

      // Pure timeline completeness check: isolate abnormal drops (missing/cross-device usage)
      // into badDeltaFrac while keeping clean segments so partial estimation stays accurate.
      const zeroThresh = win === 'weekly' ? ZERO_LOCAL_DROP_THRESH_WEEKLY : ZERO_LOCAL_DROP_THRESH_5H;
      const bypassThresh = win === 'weekly' ? BYPASS_DROP_THRESH_WEEKLY : BYPASS_DROP_THRESH_5H;
      const baselineKey = `${poolKey}::${win}::${effPlan}`;
      const baselineFullUsd = baselineFullUsdByKey.get(baselineKey) || 0;

      let anchorFrac = startFrac;
      let consumedTokens = 0;
      let consumedUsd = 0;
      let cleanDeltaFrac = 0;
      let cleanTokens = 0;
      let cleanUsd = 0;
      let badDeltaFrac = 0;
      const frontierEndTs = depletedEndTs || Number(lastEvt.ts) || nowMs;

      for (let j = 0; j < evs.length; j++) {
        const e = evs[j];
        const eTs = Number(e.ts) || 0;
        if (eTs > frontierEndTs) break;
        const f = Number(e.frac);
        if (f >= anchorFrac - 0.0005) continue;

        const drop = anchorFrac - f;
        const cumStrict = sumRecordsInRange(poolRecs, startBound, eTs);
        const strictSegTokens = Math.max(0, cumStrict.tokens - consumedTokens);
        const strictSegUsd = Math.max(0, cumStrict.usd - consumedUsd);

        let segTokens = strictSegTokens;
        let segUsd = strictSegUsd;
        let usedGrace = false;
        let cumWithGrace = null;
        if (segTokens <= 0) {
          cumWithGrace = sumRecordsInRange(poolRecs, startBound, eTs + FLUSH_GRACE_MS);
          segTokens = Math.max(0, cumWithGrace.tokens - consumedTokens);
          segUsd = Math.max(0, cumWithGrace.usd - consumedUsd);
          usedGrace = segTokens > 0;
        }

        const settled = eTs < (Number(lastEvt.ts) || 0) || nowMs - eTs >= FLUSH_GRACE_MS;

        if (segTokens > 0) {
          const isBadBypass = Boolean(
            drop > bypassThresh &&
              settled &&
              (segTokens < MIN_BYPASS_LOCAL_TOKENS ||
                (baselineFullUsd > 0 && segUsd / drop < baselineFullUsd * MIN_BYPASS_RATE_RATIO))
          );
          if (isBadBypass) {
            badDeltaFrac += drop;
          } else {
            cleanDeltaFrac += drop;
            cleanTokens += segTokens;
            cleanUsd += segUsd;
          }
          consumedTokens = usedGrace ? cumWithGrace.tokens : cumStrict.tokens;
          consumedUsd = usedGrace ? cumWithGrace.usd : cumStrict.usd;
          anchorFrac = f;
        } else if (drop > zeroThresh && settled) {
          // Do NOT advance anchorFrac on small zero-token poll gaps so drips accumulate,
          // but once a large unrecorded drop settles, isolate it into badDeltaFrac.
          badDeltaFrac += drop;
          anchorFrac = f;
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

      if (!incomplete && (isActual || deltaFrac >= minEstDeltaForWindow(win)) && fullUsd > 0) {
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
  const cachePath = stateDir ? path.join(stateDir, 'usage-stats-cache.json') : '';
  const historyPath = stateDir ? path.join(stateDir, 'quota-history.json') : '';

  // Persistent cache of per-DB minute-bucketed usage records: filename -> { sig, records, deletedAt? }
  const savedCache = readJsonSyncSafe(cachePath);
  const fileCache = new Map();
  if (savedCache && savedCache.files && typeof savedCache.files === 'object') {
    const sameVersion = savedCache.version === FILE_CACHE_VERSION;
    for (const [name, entry] of Object.entries(savedCache.files)) {
      if (!entry || typeof entry.sig !== 'string' || !Array.isArray(entry.records)) continue;
      // 缓存升版时仅保留已从磁盘删除的会话墓碑，在盘会话交由后台刷新补齐 execId
      if (sameVersion || Number(entry.deletedAt) > 0) {
        fileCache.set(name, entry);
      }
    }
  }

  // Event-sourced quota ledger store (auto-migrates v1 -> v2 on load)
  const savedHistory = readJsonSyncSafe(historyPath);
  let historyStore;
  let migratedOnLoad = false;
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
    migratedOnLoad = true;
  } else {
    historyStore = {
      version: STORE_VERSION,
      updatedAt: Date.now(),
      accountSpans: [],
      accounts: {},
    };
  }

  let activeScanPromise = null;

  function buildFileCachePayload() {
    const filesObj = {};
    for (const [k, v] of fileCache.entries()) filesObj[k] = v;
    return { version: FILE_CACHE_VERSION, updatedAt: Date.now(), files: filesObj };
  }

  // 串行 + 代数保护的防抖落盘器：避免并发异步 rename 乱序覆盖，同时保证退出 flushSync 立即作废在途旧写入并落盘未提交状态
  function createJsonSaver(filePath, getData, { debounceMs = 1500, label = 'store' } = {}) {
    let dirty = false;
    let hasUncommitted = false;
    let timer = null;
    let inFlight = null;
    let gen = 0;

    const drainAsync = () => {
      if (inFlight) return inFlight;
      if (!filePath || !dirty) return Promise.resolve();
      inFlight = (async () => {
        while (dirty) {
          dirty = false;
          const writeGen = ++gen;
          try {
            const committed = await writeJsonAtomic(filePath, getData(), {
              shouldCommit: () => writeGen === gen,
            });
            if (committed && writeGen === gen && !dirty) {
              hasUncommitted = false;
            }
          } catch (err) {
            log(`[usage-stats] ${label} write failed: ${err?.message || err}`);
          }
        }
      })().finally(() => {
        inFlight = null;
        if (dirty && !timer) {
          schedule();
        }
      });
      return inFlight;
    };

    const schedule = () => {
      dirty = true;
      hasUncommitted = true;
      gen += 1;
      if (!filePath || timer || inFlight) return;
      timer = setTimeout(() => {
        timer = null;
        if (!dirty) return;
        void drainAsync();
      }, debounceMs);
      timer.unref?.();
    };

    const flushNowAsync = async () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight) {
        await inFlight;
      }
      if (dirty) {
        await drainAsync();
      }
    };

    const flushSync = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      gen += 1;
      if (!dirty && !hasUncommitted) return;
      dirty = false;
      hasUncommitted = false;
      writeJsonAtomicSync(filePath, getData());
    };

    return {
      schedule,
      flushNowAsync,
      flushSync,
      isDirty: () => dirty || hasUncommitted,
    };
  }

  const historySaver = createJsonSaver(historyPath, () => historyStore, {
    debounceMs: 1500,
    label: 'history',
  });
  const cacheSaver = createJsonSaver(cachePath, buildFileCachePayload, {
    debounceMs: 10_000,
    label: 'cache',
  });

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

  if (migratedOnLoad && historyPath) {
    writeJsonAtomicSync(historyPath, historyStore);
  }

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

  function scheduleHistorySave() {
    historyStore.updatedAt = Date.now();
    historySaver.schedule();
  }

  function flushSync() {
    historySaver.flushSync();
    cacheSaver.flushSync();
  }

  function ensureAccountBucket(email, planName = '') {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    let acct = historyStore.accounts[norm];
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
    } else {
      if (email) acct.email = String(email).trim();
      if (planName) acct.planName = String(planName).trim();
      if (!Array.isArray(acct.knownPools)) acct.knownPools = [];
      if (!Array.isArray(acct.events)) acct.events = [];
      if (!Array.isArray(acct.legacyHistory)) acct.legacyHistory = [];
      if (!Array.isArray(acct.deletedIds)) acct.deletedIds = [];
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
        return true;
      }
      return false;
    }
    spans.push({ email: normEmail, startTs: nowMs, endTs: nowMs });
    // Prune old spans beyond retention window
    const cutoff = nowMs - EVENT_RETENTION_MS;
    while (spans.length > 0 && (Number(spans[0].endTs) || 0) < cutoff) {
      spans.shift();
    }
    ledgerSeq += 1;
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
    cacheSaver.schedule();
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
    if (acct.events.length !== beforeLen) {
      changed = true;
      ledgerSeq += 1;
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
          acct.events.push({
            ts: nowMs,
            poolKey,
            groupName,
            window: win,
            planName: effPlan,
            frac: clampedFrac,
            resetTs,
          });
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

    if (changed) scheduleHistorySave();
    return changed;
  }

  function onConversationUpdated({ email, dbPath, nowMs = Date.now() } = {}) {
    const norm = normalizeEmail(email);
    if (!norm || !dbPath) return false;
    const filename = path.basename(dbPath);
    if (!UUID_DB_RE.test(filename)) return false;
    const spanChanged = touchAccountSpan(norm, nowMs);
    const dbChanged = refreshSingleDbFile(filename, dbPath);
    if (spanChanged) scheduleHistorySave();
    return spanChanged || dbChanged;
  }

  /**
   * 3-tier priority rule for resolving displayed official full quota of a bucket:
   * 1. Current cycle completed 100% -> 0%: current actual
   * 2. Same-plan latest historical actual exists (+ drift override if live cost deviates > 25%)
   * 3. Never completed 100% -> 0%: current live est (>= window threshold) -> latest historical est -> none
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
        }
      : null;

    // Tier 1: Current cycle completed full 100% -> 0%
    if (cur && cur.completedFull && cur.startedFromFull && !cur.incomplete && curUsedTokens > 0 && curUsedUsd > 0) {
      return {
        status: 'actual',
        source: 'current-actual',
        fullUsd: curUsedUsd,
        fullCny: curUsedUsd * rate,
        fullTokens: curUsedTokens,
        measuredAt: cur.completedAt || cur.lastSeenAt || nowMs,
        cacheHitRate: curCacheHitRate,
        deltaFrac: curDelta,
        planName: cur.planName || effPlan,
        currentUsed,
        currentLiveEst: null,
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

    // Tier 2: Latest same-plan historical actual exists
    if (latestActual) {
      const actualCacheHit =
        Number(latestActual.inputTokens) > 0
          ? Number(latestActual.cachedInputTokens || 0) / Number(latestActual.inputTokens)
          : 0;

      const exceededActual = Boolean(
        cur && !cur.incomplete && latestActual.fullUsd > 0 && curUsedUsd > latestActual.fullUsd * 1.15 && cur.lastFrac > 0.05
      );
      const costDiverged = Boolean(
        curLiveEst &&
          !curLiveEst.partial &&
          curDelta >= DRIFT_MIN_DELTA_FRAC &&
          latestActual.fullUsd > 0 &&
          Math.abs(curLiveEst.usd - latestActual.fullUsd) / latestActual.fullUsd > DRIFT_COST_RATIO_THRESHOLD
      );

      if ((exceededActual || costDiverged) && curLiveEst) {
        const pctChange =
          latestActual.fullUsd > 0 ? (curLiveEst.usd - latestActual.fullUsd) / latestActual.fullUsd : 0;
        return {
          status: 'est',
          source: 'drift-est',
          fullUsd: curLiveEst.usd,
          fullCny: curLiveEst.cny,
          fullTokens: curLiveEst.tokens,
          measuredAt: cur.lastSeenAt || nowMs,
          cacheHitRate: curCacheHitRate,
          deltaFrac: curDelta,
          planName: effPlan,
          currentUsed,
          currentLiveEst: curLiveEst,
          driftFromActual: {
            prevUsd: latestActual.fullUsd,
            prevCny: latestActual.fullUsd * rate,
            prevTokens: latestActual.fullTokens,
            prevMeasuredAt: latestActual.endTs,
            pctChange,
          },
        };
      }

      return {
        status: 'actual',
        source: 'last-actual',
        fullUsd: latestActual.fullUsd,
        fullCny: latestActual.fullUsd * rate,
        fullTokens: latestActual.fullTokens,
        measuredAt: latestActual.endTs,
        cacheHitRate: actualCacheHit,
        deltaFrac: latestActual.deltaFrac,
        planName: latestActual.planName || effPlan,
        currentUsed,
        currentLiveEst: curLiveEst,
        driftFromActual: null,
      };
    }

    // Tier 3a: Live estimate in current cycle (complete or clean-segment partial)
    if (curLiveEst) {
      return {
        status: 'est',
        source: curLiveEst.partial ? 'current-partial-est' : 'current-est',
        partialEst: Boolean(curLiveEst.partial),
        cleanDeltaFrac: curLiveEst.deltaFrac,
        badDeltaFrac: curLiveEst.badDeltaFrac || 0,
        fullUsd: curLiveEst.usd,
        fullCny: curLiveEst.cny,
        fullTokens: curLiveEst.tokens,
        measuredAt: cur.lastSeenAt || nowMs,
        cacheHitRate: curCacheHitRate,
        deltaFrac: curLiveEst.deltaFrac,
        planName: effPlan,
        currentUsed,
        currentLiveEst: curLiveEst,
        driftFromActual: null,
      };
    }

    // Tier 3b: Latest high-confidence historical estimate (prefer complete, then clean-segment partial)
    const matchHistEst = (allowPartial) =>
      histList.find(
        (h) =>
          h.poolKey === poolKey &&
          h.window === win &&
          h.mode === 'est' &&
          (!h.incomplete || (allowPartial && h.partialEst)) &&
          Number(h.cleanDeltaFrac || h.deltaFrac) >= minDeltaFrac &&
          h.fullUsd > 0 &&
          h.fullTokens > 0 &&
          planMatches(h)
      ) || null;
    const latestHistEst = matchHistEst(false) || matchHistEst(true);

    if (latestHistEst) {
      const histCacheHit =
        Number(latestHistEst.inputTokens) > 0
          ? Number(latestHistEst.cachedInputTokens || 0) / Number(latestHistEst.inputTokens)
          : 0;
      return {
        status: 'est',
        source: latestHistEst.partialEst ? 'last-partial-est' : 'last-est',
        partialEst: Boolean(latestHistEst.partialEst),
        cleanDeltaFrac: Number(latestHistEst.cleanDeltaFrac || latestHistEst.deltaFrac) || 0,
        badDeltaFrac: Number(latestHistEst.badDeltaFrac) || 0,
        fullUsd: latestHistEst.fullUsd,
        fullCny: latestHistEst.fullUsd * rate,
        fullTokens: latestHistEst.fullTokens,
        measuredAt: latestHistEst.endTs,
        cacheHitRate: histCacheHit,
        deltaFrac: latestHistEst.deltaFrac,
        planName: latestHistEst.planName || effPlan,
        currentUsed,
        currentLiveEst: null,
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
      scheduleHistorySave();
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
            dirty = true;
          } else if (now - entry.deletedAt > DELETED_DB_RETENTION_MS) {
            fileCache.delete(cachedName);
            dirty = true;
          }
        } else if (entry.deletedAt) {
          delete entry.deletedAt;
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
        cacheSaver.schedule();
      }
      if (dirty || cacheSaver.isDirty()) {
        await cacheSaver.flushNowAsync();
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
  };
}
