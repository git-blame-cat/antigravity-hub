import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { resolveContextTier } from './token-pricing.mjs';

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const UUID_RE = /^[0-9a-f-]{36}$/i;
// CortexStepStatus active values: 1=PENDING, 2=RUNNING, 8=GENERATING, 9=WAITING, 11=QUEUED (4=INVALID is terminal).
const ACTIVE_STEP_STATUSES = [1, 2, 8, 9, 11];
const ACTIVE_STEP_STATUS_SET = new Set(ACTIVE_STEP_STATUSES);
const ACTIVE_STEP_STATUS_SQL = ACTIVE_STEP_STATUSES.join(', ');

/**
 * Decode a raw protobuf wire buffer into a Map<fieldNumber, Uint8Array | number | Array>.
 */
export function parseProto(buf) {
  const fields = new Map();
  if (!(buf instanceof Uint8Array) || buf.length === 0) return fields;
  let i = 0;

  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : Number.MAX_SAFE_INTEGER;
      }
      shift += 7n;
      if (shift > 63n) return null;
    }
    return null;
  };

  while (i < buf.length) {
    const tag = readVarint();
    if (tag === null) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNum === 0) break;

    let value;
    if (wireType === 0) {
      value = readVarint();
      if (value === null) break;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) break;
      i += 8;
      continue;
    } else if (wireType === 2) {
      const len = readVarint();
      if (len === null || len < 0 || i + len > buf.length) break;
      value = buf.subarray(i, i + len);
      i += len;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) break;
      i += 4;
      continue;
    } else {
      break;
    }

    fields.set(fieldNum, value);
  }
  return fields;
}

/**
 * Decode all length-delimited values for a repeated protobuf field number.
 */
function parseProtoRepeatedBytes(buf, targetFieldNum) {
  const out = [];
  if (!(buf instanceof Uint8Array) || buf.length === 0) return out;
  let i = 0;
  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : Number.MAX_SAFE_INTEGER;
      }
      shift += 7n;
      if (shift > 63n) return null;
    }
    return null;
  };
  while (i < buf.length) {
    const tag = readVarint();
    if (tag === null) break;
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNum === 0) break;
    if (wireType === 0) {
      if (readVarint() === null) break;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) break;
      i += 8;
    } else if (wireType === 2) {
      const len = readVarint();
      if (len === null || len < 0 || i + len > buf.length) break;
      if (fieldNum === targetFieldNum) {
        out.push(buf.subarray(i, i + len));
      }
      i += len;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) break;
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

/**
 * Decode packed varint integers from a length-delimited protobuf field.
 */
export function readPackedVarints(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) return [];
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let val = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) return out;
    }
    out.push(val);
  }
  return out;
}

function readUtf8(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (val instanceof Uint8Array) return textDecoder.decode(val);
  return '';
}

function readTimestampSec(buf) {
  if (!(buf instanceof Uint8Array)) return 0;
  const m = parseProto(buf);
  const val = Number(m.get(1) || 0) + Number(m.get(2) || 0) / 1e9;
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function isActiveStepStatus(status) {
  return ACTIVE_STEP_STATUS_SET.has(Number(status));
}

function extractStepMaxTimestampSec(metaMap) {
  let maxTs = 0;
  for (const field of [8, 32, 7, 6, 1]) {
    const ts = readTimestampSec(metaMap.get(field));
    if (ts > maxTs) maxTs = ts;
  }
  return maxTs;
}

function extractStepCallDetails(stepIds, stepByIdx) {
  let hasVisibleText = false;
  const toolCalls = [];
  for (let i = 0; i < stepIds.length; i++) {
    const step = stepByIdx.get(stepIds[i]);
    if (!step) continue;
    if (step.step_type === 15 && step.step_payload instanceof Uint8Array) {
      const sp = parseProto(step.step_payload);
      const p20Raw = sp.get(20);
      if (p20Raw instanceof Uint8Array) {
        const p20 = parseProto(p20Raw);
        if (readUtf8(p20.get(1)).trim().length > 0) {
          hasVisibleText = true;
        }
      }
    }
    if (step.step_type === 132 && step.metadata instanceof Uint8Array) {
      const m = parseProto(step.metadata);
      const f4Raw = m.get(4);
      if (f4Raw instanceof Uint8Array) {
        const f4 = parseProto(f4Raw);
        const toolName = readUtf8(f4.get(2)).trim();
        if (toolName) {
          const startTs = readTimestampSec(m.get(7)) || readTimestampSec(m.get(6));
          const endTs = readTimestampSec(m.get(8)) || readTimestampSec(m.get(32));
          const durationMs =
            !isActiveStepStatus(step.status) && startTs > 0 && endTs >= startTs
              ? Math.round((endTs - startTs) * 1000)
              : null;
          toolCalls.push({ toolName, durationMs });
        }
      }
    }
  }
  return { hasVisibleText, toolCalls };
}

/**
 * Parse a single gen_metadata row into usage, timing, model, and step indices.
 */
export function parseGenMetadataRow(row) {
  const top = parseProto(row?.data);
  const stepIds = readPackedVarints(top.get(2));
  const chatRaw = top.get(1);
  const chat = chatRaw instanceof Uint8Array ? parseProto(chatRaw) : new Map();
  const usageRaw = chat.get(4);
  const usage = usageRaw instanceof Uint8Array ? parseProto(usageRaw) : new Map();
  const chatStartRaw = chat.get(9);
  const chatStart = chatStartRaw instanceof Uint8Array ? parseProto(chatStartRaw) : new Map();
  const ctxWinRaw = chatStart.get(10);
  const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProto(ctxWinRaw) : new Map();
  const ttftRaw = chat.get(11);
  const ttftMap = ttftRaw instanceof Uint8Array ? parseProto(ttftRaw) : new Map();
  const streamRaw = chat.get(12);
  const streamMap = streamRaw instanceof Uint8Array ? parseProto(streamRaw) : new Map();

  const inTok = Number(usage.get(2) || 0);
  const outTok = Number(usage.get(3) || 0);
  const cacheRead = Number(usage.get(5) || 0);
  const thinkTok = Number(usage.get(9) || 0);
  const respTok = Number(usage.get(10) || 0);
  const ttft = Number(ttftMap.get(1) || 0) + Number(ttftMap.get(2) || 0) / 1e9;
  const stream = Number(streamMap.get(1) || 0) + Number(streamMap.get(2) || 0) / 1e9;
  const maxCtx = Number(ctxWin.get(4) || 0);
  let ctxInstructionTokens = 0;
  let ctxConversationTokens = 0;
  const tokenSummaryRaw = ctxWin.get(3);
  if (tokenSummaryRaw instanceof Uint8Array && tokenSummaryRaw.length > 0) {
    const groupBlobs = parseProtoRepeatedBytes(tokenSummaryRaw, 1);
    for (let i = 0; i < groupBlobs.length; i++) {
      const g = parseProto(groupBlobs[i]);
      const gType = Number(g.get(2) || 0);
      const gTokens = Number(g.get(4) || 0);
      if (!(gTokens > 0)) continue;
      // TokenType.CHAT_MESSAGES = 7; all other top-level groups belong to instructions & tools.
      if (gType === 7) {
        ctxConversationTokens += gTokens;
      } else {
        ctxInstructionTokens += gTokens;
      }
    }
  }
  const model = readUtf8(chat.get(19)).trim();
  const modelLabel = readUtf8(chat.get(21)).trim();
  const executionId = readUtf8(top.get(4)).trim();

  return {
    idx: row.idx,
    stepIds,
    executionId,
    model,
    modelLabel,
    inTok,
    cacheRead,
    outTok,
    thinkTok,
    respTok,
    maxCtx,
    ctxInstructionTokens,
    ctxConversationTokens,
    ttft: Number.isFinite(ttft) && ttft >= 0 ? ttft : 0,
    stream: Number.isFinite(stream) && stream >= 0 ? stream : 0,
  };
}

/**
 * Find the largest turn index whose startStepIdx <= stepId.
 */
function findTurnIndex(userStepIndices, stepId) {
  let lo = 0;
  let hi = userStepIndices.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (userStepIndices[mid] <= stepId) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Compute database mtime+size signature including WAL file if present.
 */
export function getDbSignature(dbPath) {
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.mtimeMs}:${wst.size}` : '0:0';
    return `${st.mtimeMs}:${st.size}|${walSig}`;
  } catch {
    return null;
  }
}

const parseMetaByResult = new WeakMap();

function buildLatestContextFromTurn(turn) {
  if (!turn || !(turn.contextTokens > 0)) return null;
  const usedTokens = turn.contextTokens;
  const maxTokens = turn.maxContextTokens > 0 ? turn.maxContextTokens : 256000;
  const out = { usedTokens, maxTokens };
  const rawInst = Number(turn.contextInstructionTokens || 0);
  const rawChat = Number(turn.contextConversationTokens || 0);
  const rawSum = rawInst + rawChat;
  if (rawSum > 0) {
    const instructionTokens = Math.min(usedTokens, Math.max(0, Math.round((usedTokens * rawInst) / rawSum)));
    out.instructionTokens = instructionTokens;
    out.conversationTokens = Math.max(0, usedTokens - instructionTokens);
  }
  return out;
}

function aggregateTurnSlice({
  userStepIndices,
  turnIndexOffset = 0,
  allSteps,
  genRows,
  parsedGenRows = null,
  initialCumulative = 0,
  initialHasUsage = false,
  initialLatestContext = null,
}) {
  const stepByIdx = new Map();
  let lastTurnRunning = false;
  const lastUserIdx = userStepIndices[userStepIndices.length - 1];
  for (let i = 0; i < allSteps.length; i++) {
    const s = allSteps[i];
    const idx = Number(s.idx);
    stepByIdx.set(idx, s);
    if (idx >= lastUserIdx && isActiveStepStatus(s.status)) {
      lastTurnRunning = true;
    }
  }

  const buckets = userStepIndices.map((startStepIdx, localIdx) => ({
    turnIndex: turnIndexOffset + localIdx,
    startStepIdx,
    calls: 0,
    callDetails: [],
    segments: [],
    model: '',
    modelLabel: '',
    responseModels: [],
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
    totalTokens: 0,
    cumulativeTotalTokens: 0,
    contextTokens: 0,
    maxContextTokens: 0,
    contextInstructionTokens: 0,
    contextConversationTokens: 0,
    ttftTotalMs: 0,
    ttftSamples: 0,
    streamDurationMs: 0,
    streamTokens: 0,
    totalDurationMs: 0,
    startTsMs: null,
    wallDurationMs: null,
    firstTokenLatencyMs: null,
    outputSpeed: null,
    completed: localIdx < userStepIndices.length - 1 ? true : !lastTurnRunning,
  }));

  const turnWallBounds = userStepIndices.map(() => ({ startTsSec: 0, endTsSec: 0 }));
  for (let i = 0; i < allSteps.length; i++) {
    const s = allSteps[i];
    if (!(s.metadata instanceof Uint8Array)) continue;
    const idx = Number(s.idx);
    const localIdx = findTurnIndex(userStepIndices, idx);
    if (localIdx < 0 || localIdx >= turnWallBounds.length) continue;
    const m = parseProto(s.metadata);
    const bounds = turnWallBounds[localIdx];
    const stepType = Number(s.step_type);
    if (stepType === 14 && bounds.startTsSec === 0) {
      bounds.startTsSec = readTimestampSec(m.get(1)) || readTimestampSec(m.get(6)) || 0;
    }
    if (
      stepType === 14 ||
      stepType === 15 ||
      stepType === 101 ||
      stepType === 132 ||
      isActiveStepStatus(s.status)
    ) {
      const stepMaxTs = extractStepMaxTimestampSec(m);
      if (stepMaxTs > bounds.endTsSec) {
        bounds.endTsSec = stepMaxTs;
      }
    }
  }

  const rowAnchorTurns = [];
  const totalGenRows = parsedGenRows ? parsedGenRows.length : genRows.length;
  for (let i = 0; i < totalGenRows; i++) {
    const parsed = parsedGenRows ? parsedGenRows[i] : parseGenMetadataRow(genRows[i]);
    if (parsed.stepIds.length === 0) {
      rowAnchorTurns.push({ idx: parsed.idx, localIdx: -1 });
      continue;
    }
    const totalCallTokens = parsed.inTok + parsed.cacheRead + parsed.outTok;
    if (totalCallTokens <= 0) {
      rowAnchorTurns.push({ idx: parsed.idx, localIdx: -1 });
      continue;
    }

    const anchorStep = Math.max(...parsed.stepIds);
    const localIdx = findTurnIndex(userStepIndices, anchorStep);
    rowAnchorTurns.push({ idx: parsed.idx, localIdx });
    if (localIdx < 0 || localIdx >= buckets.length) continue;

    const turn = buckets[localIdx];
    turn.calls += 1;
    if (parsed.model) {
      turn.model = parsed.model;
      // 按出现顺序保留本轮服务端返回的原始 response_model（chat[19]），用于识别分流与同轮切换
      if (!turn.responseModels.includes(parsed.model)) {
        turn.responseModels.push(parsed.model);
      }
    } else if (!turn.model && parsed.modelLabel) {
      turn.model = parsed.modelLabel;
    }
    if (parsed.modelLabel) turn.modelLabel = parsed.modelLabel;
    turn.uncachedInputTokens += parsed.inTok;
    turn.cachedInputTokens += parsed.cacheRead;
    const callInput = parsed.inTok + parsed.cacheRead;
    turn.inputTokens += callInput;
    turn.outputTokens += parsed.outTok;
    turn.thinkingTokens += parsed.thinkTok;
    turn.responseTokens += parsed.respTok;
    turn.totalTokens += callInput + parsed.outTok;
    turn.contextTokens = callInput;
    if (parsed.maxCtx > 0) turn.maxContextTokens = parsed.maxCtx;
    if ((parsed.ctxInstructionTokens || 0) + (parsed.ctxConversationTokens || 0) > 0) {
      turn.contextInstructionTokens = parsed.ctxInstructionTokens || 0;
      turn.contextConversationTokens = parsed.ctxConversationTokens || 0;
    }

    const segModel = parsed.model || '';
    const segLabel = parsed.modelLabel || '';
    const contextTier = resolveContextTier(segModel || turn.model, callInput, segLabel || turn.modelLabel);
    const lastSeg = turn.segments.at(-1);
    if (lastSeg && lastSeg.model === segModel && lastSeg.modelLabel === segLabel && lastSeg.contextTier === contextTier) {
      lastSeg.usage.inputTokens += callInput;
      lastSeg.usage.uncachedInputTokens += parsed.inTok;
      lastSeg.usage.cachedInputTokens += parsed.cacheRead;
      lastSeg.usage.outputTokens += parsed.outTok;
      lastSeg.usage.thinkingTokens += parsed.thinkTok;
      lastSeg.usage.responseTokens += parsed.respTok;
      lastSeg.usage.totalTokens += callInput + parsed.outTok;
    } else {
      turn.segments.push({
        model: segModel,
        modelLabel: segLabel,
        contextTier,
        usage: {
          inputTokens: callInput,
          uncachedInputTokens: parsed.inTok,
          cachedInputTokens: parsed.cacheRead,
          outputTokens: parsed.outTok,
          thinkingTokens: parsed.thinkTok,
          responseTokens: parsed.respTok,
          totalTokens: callInput + parsed.outTok,
        },
      });
    }

    if (parsed.ttft > 0) {
      turn.ttftTotalMs += parsed.ttft * 1000;
      turn.ttftSamples += 1;
    }
    const totDur = parsed.ttft + parsed.stream;
    turn.totalDurationMs += totDur * 1000;

    // Only aggregate measurable streaming windows; exclude short buffered bursts
    // and pre-first-token queueing/prefill (TTFT) from generation throughput.
    const rawStreamTps = parsed.stream >= 0.5 ? parsed.outTok / parsed.stream : 0;
    const streamRatio = totDur > 0 ? parsed.stream / totDur : 0;
    const isMeasurableStream =
      parsed.stream >= 0.5 &&
      parsed.outTok > 1 &&
      rawStreamTps > 0 &&
      rawStreamTps <= 600 &&
      (streamRatio >= 0.15 || (parsed.stream >= 2.0 && rawStreamTps <= 250));
    if (isMeasurableStream) {
      turn.streamDurationMs += parsed.stream * 1000;
      turn.streamTokens += parsed.outTok - 1;
    }
    const { hasVisibleText, toolCalls } = extractStepCallDetails(parsed.stepIds, stepByIdx);
    const followsToolResult = turn.callDetails.some(
      (prev) => Array.isArray(prev.toolCalls) && prev.toolCalls.length > 0
    );
    turn.callDetails.push({
      callIndex: turn.calls,
      model: parsed.model || parsed.modelLabel || '',
      responseModel: parsed.model || '',
      modelLabel: parsed.modelLabel || '',
      ttftMs: Math.round(parsed.ttft * 1000),
      streamMs: Math.round(parsed.stream * 1000),
      outTok: parsed.outTok,
      speed: isMeasurableStream ? Number(((parsed.outTok - 1) / parsed.stream).toFixed(1)) : null,
      hasVisibleText,
      followsToolResult,
      toolCalls,
    });
  }

  let runningCumulative = initialCumulative;
  let hasAnyUsage = initialHasUsage;
  let latestContext = initialLatestContext;
  for (let i = 0; i < buckets.length; i++) {
    const turn = buckets[i];
    runningCumulative += turn.totalTokens;
    turn.cumulativeTotalTokens = runningCumulative;
    if (turn.totalTokens > 0) hasAnyUsage = true;
    if (turn.contextTokens > 0) {
      latestContext = buildLatestContextFromTurn(turn);
    }
    if (turn.ttftSamples > 0) {
      turn.firstTokenLatencyMs = turn.ttftTotalMs / turn.ttftSamples;
    }
    if (turn.streamDurationMs > 0 && turn.streamTokens > 0) {
      turn.outputSpeed = turn.streamTokens / (turn.streamDurationMs / 1000);
    }
    const bounds = turnWallBounds[i];
    if (bounds.startTsSec > 0) {
      turn.startTsMs = Math.round(bounds.startTsSec * 1000);
      if (bounds.endTsSec >= bounds.startTsSec) {
        turn.wallDurationMs = Math.round((bounds.endTsSec - bounds.startTsSec) * 1000);
      }
    }
  }

  return { buckets, latestContext, hasAnyUsage, rowAnchorTurns };
}

function buildFrozenTurnMeta(db, allUserIndices, turns, maxFrozenGenIdxHint = -1) {
  let frozenCount = 0;
  for (let i = 0; i < turns.length - 1; i++) {
    if (!turns[i].completed) break;
    frozenCount = i + 1;
  }
  if (frozenCount <= 0 || frozenCount >= allUserIndices.length) return null;
  const tailStartIdx = allUserIndices[frozenCount];
  let maxFrozenGenIdx = maxFrozenGenIdxHint;
  let frozenGenCount = 0;
  try {
    if (maxFrozenGenIdx >= 0) {
      frozenGenCount = Number(
        db.prepare('SELECT count(*) AS cnt FROM gen_metadata WHERE idx <= ?').get(maxFrozenGenIdx)?.cnt || 0
      );
    }
  } catch {
    return null;
  }
  const frozenTurns = turns.slice(0, frozenCount);
  const lastFrozen = frozenTurns[frozenTurns.length - 1];
  let frozenLatestContext = null;
  let frozenHasUsage = false;
  for (let i = 0; i < frozenTurns.length; i++) {
    const t = frozenTurns[i];
    if (t.totalTokens > 0) frozenHasUsage = true;
    if (t.contextTokens > 0) {
      frozenLatestContext = buildLatestContextFromTurn(t);
    }
  }
  return {
    frozenCount,
    tailStartIdx,
    userStepIndicesPrefix: allUserIndices.slice(0, frozenCount + 1),
    frozenTurns,
    frozenCumulative: lastFrozen ? lastFrozen.cumulativeTotalTokens : 0,
    frozenLatestContext,
    frozenHasUsage,
    maxFrozenGenIdx,
    frozenGenCount,
  };
}

/**
 * Parse per-turn usage metrics from an Antigravity conversation SQLite database.
 */
export function parseConversationTurns(dbPath, cascadeId = '', { prevPayload = null } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { cascadeId, hasData: false, turns: [] };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
    const userRows = db.prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx ASC').all();
    const userStepIndices = userRows.map((r) => Number(r.idx));
    if (userStepIndices.length === 0) {
      return { cascadeId, hasData: false, turns: [] };
    }

    const selectCols = [
      'idx',
      'step_type',
      'status',
      ...(stepCols.has('metadata') ? ['metadata'] : []),
      ...(stepCols.has('step_payload')
        ? ['CASE WHEN step_type = 15 THEN step_payload ELSE NULL END AS step_payload']
        : []),
    ];

    const prevMeta = prevPayload ? parseMetaByResult.get(prevPayload) : null;
    if (prevMeta && prevMeta.frozenCount > 0 && userStepIndices.length > prevMeta.frozenCount) {
      let prefixMatches = true;
      for (let i = 0; i < prevMeta.userStepIndicesPrefix.length; i++) {
        if (userStepIndices[i] !== prevMeta.userStepIndicesPrefix[i]) {
          prefixMatches = false;
          break;
        }
      }
      if (prefixMatches) {
        const hasEarlierRunning = db
          .prepare(`SELECT 1 FROM steps WHERE idx < ? AND status IN (${ACTIVE_STEP_STATUS_SQL}) LIMIT 1`)
          .get(prevMeta.tailStartIdx);
        const curFrozenGenCount =
          prevMeta.maxFrozenGenIdx >= 0
            ? Number(
                db
                  .prepare('SELECT count(*) AS cnt FROM gen_metadata WHERE idx <= ?')
                  .get(prevMeta.maxFrozenGenIdx)?.cnt || 0
              )
            : 0;
        if (!hasEarlierRunning && curFrozenGenCount === prevMeta.frozenGenCount) {
          const tailGenRows = db
            .prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC')
            .all(prevMeta.maxFrozenGenIdx);
          const parsedTailGenRows = [];
          let genSpillsBeforeTail = false;
          for (let i = 0; i < tailGenRows.length; i++) {
            const parsed = parseGenMetadataRow(tailGenRows[i]);
            if (
              parsed.stepIds.length > 0 &&
              parsed.inTok + parsed.cacheRead + parsed.outTok > 0 &&
              Math.max(...parsed.stepIds) < prevMeta.tailStartIdx
            ) {
              genSpillsBeforeTail = true;
              break;
            }
            parsedTailGenRows.push(parsed);
          }
          if (!genSpillsBeforeTail) {
            const tailSteps = db
              .prepare(
                `SELECT ${selectCols.join(', ')} FROM steps WHERE idx >= ? AND (step_type IN (14, 15, 101, 132) OR status IN (${ACTIVE_STEP_STATUS_SQL})) ORDER BY idx ASC`
              )
              .all(prevMeta.tailStartIdx);
            const tailUserIndices = userStepIndices.slice(prevMeta.frozenCount);
            const tailAgg = aggregateTurnSlice({
              userStepIndices: tailUserIndices,
              turnIndexOffset: prevMeta.frozenCount,
              allSteps: tailSteps,
              genRows: tailGenRows,
              parsedGenRows: parsedTailGenRows,
              initialCumulative: prevMeta.frozenCumulative,
              initialHasUsage: prevMeta.frozenHasUsage,
              initialLatestContext: prevMeta.frozenLatestContext,
            });
            const allTurns = [...prevMeta.frozenTurns, ...tailAgg.buckets];
            let nextMaxFrozenGenIdx = prevMeta.maxFrozenGenIdx;
            const nextFreezeCutoffLocal = Math.max(0, tailAgg.buckets.length - 1);
            for (let i = 0; i < tailAgg.rowAnchorTurns.length; i++) {
              const info = tailAgg.rowAnchorTurns[i];
              if (info.localIdx >= 0 && info.localIdx < nextFreezeCutoffLocal && Number(info.idx) > nextMaxFrozenGenIdx) {
                nextMaxFrozenGenIdx = Number(info.idx);
              }
            }
            const result = {
              cascadeId,
              hasData: tailAgg.hasAnyUsage,
              latestContext: tailAgg.latestContext,
              turns: allTurns,
            };
            const nextMeta = buildFrozenTurnMeta(db, userStepIndices, allTurns, nextMaxFrozenGenIdx);
            if (nextMeta) parseMetaByResult.set(result, nextMeta);
            return result;
          }
        }
      }
    }

    const allSteps = db
      .prepare(
        `SELECT ${selectCols.join(', ')} FROM steps WHERE step_type IN (14, 15, 101, 132) OR status IN (${ACTIVE_STEP_STATUS_SQL}) ORDER BY idx ASC`
      )
      .all();
    const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    const fullAgg = aggregateTurnSlice({
      userStepIndices,
      turnIndexOffset: 0,
      allSteps,
      genRows,
    });
    let maxFrozenGenIdx = -1;
    let frozenCutoff = 0;
    for (let i = 0; i < fullAgg.buckets.length - 1; i++) {
      if (!fullAgg.buckets[i].completed) break;
      frozenCutoff = i + 1;
    }
    if (frozenCutoff > 0) {
      for (let i = 0; i < fullAgg.rowAnchorTurns.length; i++) {
        const info = fullAgg.rowAnchorTurns[i];
        if (info.localIdx >= 0 && info.localIdx < frozenCutoff && Number(info.idx) > maxFrozenGenIdx) {
          maxFrozenGenIdx = Number(info.idx);
        }
      }
    }
    const result = {
      cascadeId,
      hasData: fullAgg.hasAnyUsage,
      latestContext: fullAgg.latestContext,
      turns: fullAgg.buckets,
    };
    const nextMeta = buildFrozenTurnMeta(db, userStepIndices, fullAgg.buckets, maxFrozenGenIdx);
    if (nextMeta) parseMetaByResult.set(result, nextMeta);
    return result;
  } catch (err) {
    const msg = String(err?.message || '');
    if (/locked|busy/i.test(msg)) {
      return { cascadeId, transientError: true, turns: [] };
    }
    return { cascadeId, hasData: false, turns: [], error: msg };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function resolveConversationDbPath(cascadeId, conversationsDir) {
  if (!cascadeId || !UUID_RE.test(cascadeId) || !conversationsDir) return '';
  return path.join(conversationsDir, `${cascadeId}.db`);
}

/**
 * Lightweight usage-only scan of a conversation SQLite database for aggregate stats.
 * Reads only user-step timestamps (step_type = 14) and gen_metadata rows, skipping heavy step_payload blobs.
 */
export function parseConversationUsageRecords(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: false, records: [] };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
    const hasMeta = stepCols.has('metadata');
    const stepRows = hasMeta
      ? db.prepare('SELECT idx, step_type, metadata FROM steps ORDER BY idx ASC').all()
      : db.prepare('SELECT idx, step_type FROM steps ORDER BY idx ASC').all();
    const userStepIndices = [];
    const userTurnTsMs = [];
    const stepTsByIdx = new Map();
    let fallbackTsMs = 0;
    try {
      fallbackTsMs = Math.round(fs.statSync(dbPath).mtimeMs || 0);
    } catch {}

    for (let i = 0; i < stepRows.length; i++) {
      const r = stepRows[i];
      const idx = Number(r.idx);
      let tsMs = 0;
      if (hasMeta && r.metadata instanceof Uint8Array) {
        const m = parseProto(r.metadata);
        const tsSec =
          Number(r.step_type) === 14
            ? readTimestampSec(m.get(1)) || readTimestampSec(m.get(6)) || 0
            : extractStepMaxTimestampSec(m);
        if (tsSec > 0) {
          tsMs = Math.round(tsSec * 1000);
          stepTsByIdx.set(idx, tsMs);
        }
      }
      if (Number(r.step_type) === 14) {
        userStepIndices.push(idx);
        userTurnTsMs.push(tsMs);
      }
    }

    const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    if (genRows.length === 0) {
      return { ok: true, records: [], turnCount: userStepIndices.length };
    }

    // Group rows by (turnIdx, 15s bucket, model, modelLabel, tier) for compact persistent caching
    // while keeping sub-grace-window precision across 5h reset boundaries and quota poll intervals.
    const grouped = new Map();
    for (let i = 0; i < genRows.length; i++) {
      const parsed = parseGenMetadataRow(genRows[i]);
      if (parsed.stepIds.length === 0) continue;
      const callInput = parsed.inTok + parsed.cacheRead;
      const totalCallTokens = callInput + parsed.outTok;
      if (totalCallTokens <= 0) continue;

      let anchorStep = -1;
      let callTsMs = 0;
      for (let s = 0; s < parsed.stepIds.length; s++) {
        const sid = parsed.stepIds[s];
        if (sid > anchorStep) anchorStep = sid;
        const st = stepTsByIdx.get(sid) || 0;
        if (st > callTsMs) callTsMs = st;
      }
      const turnIdx = userStepIndices.length > 0 ? findTurnIndex(userStepIndices, anchorStep) : -1;
      const tsMs = callTsMs || (turnIdx >= 0 && userTurnTsMs[turnIdx] > 0 ? userTurnTsMs[turnIdx] : 0) || fallbackTsMs;
      const timeBucket = tsMs > 0 ? Math.floor(tsMs / 15_000) : 0;
      const model = parsed.model || '';
      const modelLabel = parsed.modelLabel || '';
      const execId = parsed.executionId || '';
      const tier = resolveContextTier(model, callInput, modelLabel);
      const key = `${turnIdx}|${execId}|${timeBucket}|${model}|${modelLabel}|${tier}`;

      let rec = grouped.get(key);
      if (!rec) {
        rec = {
          tsMs,
          turnIdx,
          ...(execId ? { execId } : {}),
          model,
          modelLabel,
          tier,
          calls: 0,
          uncachedIn: 0,
          cachedIn: 0,
          out: 0,
          think: 0,
        };
        grouped.set(key, rec);
      } else if (tsMs > rec.tsMs) {
        rec.tsMs = tsMs;
      }
      rec.calls += 1;
      rec.uncachedIn += parsed.inTok;
      rec.cachedIn += parsed.cacheRead;
      rec.out += parsed.outTok;
      rec.think += parsed.thinkTok;
    }

    return {
      ok: true,
      records: [...grouped.values()],
      turnCount: userStepIndices.length,
    };
  } catch (err) {
    const msg = String(err?.message || '');
    if (/locked|busy/i.test(msg)) {
      return { ok: false, transientError: true, records: [] };
    }
    return { ok: false, records: [], error: msg };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function hasNonWhitespaceUtf8Bytes(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) return false;
  if (buf.length > 64 && (buf[0] > 0x20 || buf[buf.length - 1] > 0x20)) {
    return true;
  }
  return readUtf8(buf).trim().length > 0;
}

/**
 * Extract the latest non-empty native thinking text in the current (last) turn
 * from an Antigravity conversation SQLite database.
 */
export function extractLatestTurnThinking(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { found: false, thinkingCount: 0, reason: 'missing-db' };
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
    const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
    if (!stepCols.has('step_payload')) {
      return { found: false, thinkingCount: 0, reason: 'unsupported-schema' };
    }
    const lastUserRow = db
      .prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1')
      .get();
    if (!lastUserRow) {
      return { found: false, thinkingCount: 0, reason: 'no-turn' };
    }
    const turnStartStepIdx = Number(lastUserRow.idx);
    const stmt = db.prepare(
      'SELECT idx, status, step_payload FROM steps WHERE idx > ? AND step_type = 15 ORDER BY idx DESC'
    );

    let thinkingCount = 0;
    let latest = null;
    for (const row of stmt.iterate(turnStartStepIdx)) {
      if (!(row.step_payload instanceof Uint8Array)) continue;
      const sp = parseProto(row.step_payload);
      const p20Raw = sp.get(20);
      if (!(p20Raw instanceof Uint8Array)) continue;
      const p20 = parseProto(p20Raw);
      const rawField = p20.get(3);
      if (!latest) {
        const text = readUtf8(rawField).trim();
        if (!text) continue;
        thinkingCount += 1;
        latest = {
          stepIdx: Number(row.idx),
          status: Number(row.status || 0),
          text,
        };
      } else if (hasNonWhitespaceUtf8Bytes(rawField)) {
        thinkingCount += 1;
      }
    }

    if (!latest) {
      return {
        found: false,
        turnStartStepIdx,
        thinkingCount: 0,
        reason: 'empty-thinking',
      };
    }

    return {
      found: true,
      turnStartStepIdx,
      stepIdx: latest.stepIdx,
      status: latest.status,
      thinkingCount,
      text: latest.text,
    };
  } catch (err) {
    const msg = String(err?.message || '');
    return {
      found: false,
      thinkingCount: 0,
      transientError: /locked|busy/i.test(msg),
      reason: 'db-error',
      error: msg,
    };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * Read-only schema check against the newest local conversation SQLite database.
 * Skips cleanly when no conversation DB exists yet or when SQLite is transiently busy.
 */
export function checkConversationDbCompatibility(conversationsDir) {
  try {
    if (!conversationsDir || !fs.existsSync(conversationsDir)) {
      return { ok: true, skipped: true, reason: 'no-conversations-dir' };
    }
    const entries = fs.readdirSync(conversationsDir, { withFileTypes: true });
    let newestPath = '';
    let newestMtime = -1;
    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i];
      if (!ent.isFile() || !ent.name.endsWith('.db')) continue;
      const full = path.join(conversationsDir, ent.name);
      try {
        const st = fs.statSync(full);
        if (st.size > 0 && st.mtimeMs > newestMtime) {
          newestMtime = st.mtimeMs;
          newestPath = full;
        }
      } catch {}
    }
    if (!newestPath) {
      return { ok: true, skipped: true, reason: 'no-db-files' };
    }
    let db = null;
    try {
      db = new DatabaseSync(newestPath, { readOnly: true, timeout: 200 });
      const cols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => String(c.name || '')));
      if (cols.size === 0) {
        return { ok: false, skipped: false, reason: '本地会话库缺少 steps 表' };
      }
      const required = ['idx', 'step_type', 'status', 'step_payload'];
      const missing = required.filter((col) => !cols.has(col));
      if (missing.length > 0) {
        return {
          ok: false,
          skipped: false,
          reason: `本地会话库 steps 表缺少字段: ${missing.join(', ')}`,
        };
      }
      return { ok: true, skipped: false };
    } catch (err) {
      const msg = String(err?.message || '');
      if (/locked|busy/i.test(msg)) {
        return { ok: true, skipped: true, reason: 'db-busy' };
      }
      return { ok: false, skipped: false, reason: `本地会话库读取异常: ${msg.slice(0, 80)}` };
    } finally {
      try {
        db?.close();
      } catch {}
    }
  } catch {
    return { ok: true, skipped: true, reason: 'fs-skipped' };
  }
}
