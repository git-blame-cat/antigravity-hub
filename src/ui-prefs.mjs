import { readJsonSyncSafe, writeJsonAtomicSync } from './json-store.mjs';

const STORE_VERSION = 1;
export const MIN_CONV_WIDTH = 560;
export const MAX_CONV_WIDTH = 8192;
export const DEFAULT_CONV_WIDTH = 768;
const LEGACY_THINKING_SOURCE_ALIASES = {
  'easydict-ai-brief': 'ai-brief',
  'easydict-builtin-ai': 'ai-translate',
  'easydict-google': 'google',
  'web-google': 'google',
  'easydict-deepl': 'deepl',
  'easydict-bing': 'bing',
  'easydict-youdao': 'youdao',
};

export const VALID_THINKING_SOURCES = new Set([
  'auto',
  'ai-brief',
  'ai-translate',
  'google',
  'deepl',
  'bing',
  'youdao',
]);

export const VALID_FILE_OPEN_DEFAULTS = new Set([
  'builtin',
  'idea-project',
  'idea-light',
  'vscode',
  'cursor',
  'notepad--',
  'notepad++',
  'sublime',
  'zed',
  'system-text',
]);

export const DEFAULT_HTML_OPEN_DEFAULT = 'chrome';
export const VALID_HTML_OPEN_DEFAULTS = new Set([
  'chrome',
  'safari',
  'edge',
  'firefox',
  'arc',
  'brave',
  'dia',
  'vivaldi',
  'opera',
  'chromium',
  'system-open',
  ...VALID_FILE_OPEN_DEFAULTS,
]);

export const DEFAULT_QUOTA_COLOR_THEME = 'native';
export const VALID_QUOTA_COLOR_THEMES = new Set([
  'native',
  'native-soft',
  'native-champagne',
  'native-smoke',
  'macos',
]);
const UUID_RE = /^[0-9a-f-]{36}$/i;
const MAX_SAVED_DETACHED_BOUNDS = 48;

export function sanitizeWindowBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const width = Math.round(Number(raw.width ?? raw.w));
  const height = Math.round(Number(raw.height ?? raw.h));
  const x = Math.round(Number(raw.x));
  const y = Math.round(Number(raw.y));
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return null;
  }
  if (width < 360 || width > 8192 || height < 280 || height > 8192) {
    return null;
  }
  if (Math.abs(x) > 16384 || Math.abs(y) > 16384) {
    return null;
  }
  return {
    x,
    y,
    width,
    height,
    maximized: Boolean(raw.maximized ?? raw.m),
  };
}

export function sanitizeDetachedWindowBoundsStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { last: null, byCid: {} };
  }
  const last = sanitizeWindowBounds(raw.last);
  const rawByCid = raw.byCid && typeof raw.byCid === 'object' && !Array.isArray(raw.byCid) ? raw.byCid : {};
  const entries = [];
  for (const [key, val] of Object.entries(rawByCid)) {
    const cidLower = String(key || '').trim().toLowerCase();
    if (!UUID_RE.test(cidLower)) continue;
    const clean = sanitizeWindowBounds(val);
    if (!clean) continue;
    const updatedAt = Number(val?.updatedAt);
    entries.push([
      cidLower,
      {
        ...clean,
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.round(updatedAt) : 0,
      },
    ]);
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const byCid = {};
  for (let i = 0; i < Math.min(entries.length, MAX_SAVED_DETACHED_BOUNDS); i += 1) {
    byCid[entries[i][0]] = entries[i][1];
  }
  return { last, byCid };
}

export function resolveSavedDetachedBounds(store, cascadeId) {
  const saved = store?.detachedWindowBounds;
  if (!saved || typeof saved !== 'object') return null;
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (UUID_RE.test(cidLower) && saved.byCid?.[cidLower]) {
    const exact = sanitizeWindowBounds(saved.byCid[cidLower]);
    if (exact) {
      return { bounds: exact, applyPosition: true };
    }
  }
  const fallback = sanitizeWindowBounds(saved.last);
  if (fallback) {
    return { bounds: fallback, applyPosition: false };
  }
  return null;
}

export function sanitizeThinkingSourcePref(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  const mapped = LEGACY_THINKING_SOURCE_ALIASES[clean] || clean;
  return VALID_THINKING_SOURCES.has(mapped) ? mapped : 'auto';
}

export function sanitizeFileOpenDefaultPref(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return VALID_FILE_OPEN_DEFAULTS.has(clean) ? clean : 'builtin';
}

export function sanitizeHtmlOpenDefaultPref(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return VALID_HTML_OPEN_DEFAULTS.has(clean) ? clean : DEFAULT_HTML_OPEN_DEFAULT;
}

export function sanitizeQuotaColorThemePref(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return VALID_QUOTA_COLOR_THEMES.has(clean) ? clean : DEFAULT_QUOTA_COLOR_THEME;
}

export function sanitizeCompatStatePref(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { lastOkHostVersion: '', dismissedSig: '' };
  }
  const lastOkHostVersion = String(raw.lastOkHostVersion || '').trim().slice(0, 64);
  const dismissedSig = String(raw.dismissedSig || '').trim().slice(0, 160);
  return { lastOkHostVersion, dismissedSig };
}

function atomicWriteJson(filePath, data) {
  writeJsonAtomicSync(filePath, data);
}

function emptyStore() {
  return {
    version: STORE_VERSION,
    convWidthMode: 'unset',
    convMaxWidth: 0,
  };
}

/**
 * 归一化会话宽度偏好，显式区分未设置（unset）、铺满（full）与固定像素宽度（custom）。
 */
export function sanitizeConvWidthPref({ mode, width } = {}) {
  const cleanMode = String(mode || '').trim().toLowerCase();
  if (cleanMode === 'full') {
    return { convWidthMode: 'full', convMaxWidth: 0 };
  }
  if (cleanMode === 'unset') {
    return { convWidthMode: 'unset', convMaxWidth: 0 };
  }
  const numeric = Number(width);
  if (cleanMode === 'custom' || (!cleanMode && width !== null && width !== '' && Number.isFinite(numeric))) {
    if (Number.isFinite(numeric) && numeric >= MIN_CONV_WIDTH) {
      return {
        convWidthMode: 'custom',
        convMaxWidth: Math.min(MAX_CONV_WIDTH, Math.round(numeric)),
      };
    }
  }
  return { convWidthMode: 'unset', convMaxWidth: 0 };
}

function buildStoreObject({
  conv,
  thinkingSource = 'auto',
  showCollapsedGroupCount = true,
  showClaudeQuota = false,
  fileOpenDefault = 'builtin',
  htmlOpenDefault = DEFAULT_HTML_OPEN_DEFAULT,
  quotaColorTheme = DEFAULT_QUOTA_COLOR_THEME,
  detachedWindowBounds = null,
  compatState = null,
}) {
  const cleanThinking = sanitizeThinkingSourcePref(thinkingSource);
  const cleanFileOpen = sanitizeFileOpenDefaultPref(fileOpenDefault);
  const cleanHtmlOpen = sanitizeHtmlOpenDefaultPref(htmlOpenDefault);
  const cleanQuotaTheme = sanitizeQuotaColorThemePref(quotaColorTheme);
  const cleanBounds = sanitizeDetachedWindowBoundsStore(detachedWindowBounds);
  const hasBounds = Boolean(cleanBounds.last || Object.keys(cleanBounds.byCid).length > 0);
  const cleanCompat = sanitizeCompatStatePref(compatState);
  const hasCompat = Boolean(cleanCompat.lastOkHostVersion || cleanCompat.dismissedSig);
  return {
    version: STORE_VERSION,
    ...conv,
    ...(cleanThinking !== 'auto' ? { thinkingTranslateSource: cleanThinking } : {}),
    ...(showCollapsedGroupCount === false ? { showCollapsedGroupCount: false } : {}),
    ...(showClaudeQuota === true ? { showClaudeQuota: true } : {}),
    ...(cleanFileOpen !== 'builtin' ? { fileOpenDefault: cleanFileOpen } : {}),
    ...(cleanHtmlOpen !== DEFAULT_HTML_OPEN_DEFAULT ? { htmlOpenDefault: cleanHtmlOpen } : {}),
    ...(cleanQuotaTheme !== DEFAULT_QUOTA_COLOR_THEME ? { quotaColorTheme: cleanQuotaTheme } : {}),
    ...(hasBounds ? { detachedWindowBounds: cleanBounds } : {}),
    ...(hasCompat ? { compatState: cleanCompat } : {}),
  };
}

function buildMergedStore(current, overrides = {}) {
  return buildStoreObject({
    conv: { convWidthMode: current.convWidthMode, convMaxWidth: current.convMaxWidth },
    thinkingSource: current.thinkingTranslateSource,
    showCollapsedGroupCount: current.showCollapsedGroupCount !== false,
    showClaudeQuota: current.showClaudeQuota === true,
    fileOpenDefault: current.fileOpenDefault,
    htmlOpenDefault: current.htmlOpenDefault,
    quotaColorTheme: current.quotaColorTheme,
    detachedWindowBounds: current.detachedWindowBounds,
    compatState: current.compatState,
    ...overrides,
  });
}

/**
 * 读取守护进程本地持久化的 UI 偏好，文件缺失或损坏时回退为空状态。
 */
export function readUiPrefsStore(filePath) {
  const parsed = readJsonSyncSafe(filePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyStore();
  }
  const conv = sanitizeConvWidthPref({
    mode: parsed.convWidthMode,
    width: parsed.convMaxWidth,
  });
  return buildStoreObject({
    conv,
    thinkingSource: parsed.thinkingTranslateSource,
    showCollapsedGroupCount: parsed.showCollapsedGroupCount !== false,
    showClaudeQuota: parsed.showClaudeQuota === true,
    fileOpenDefault: parsed.fileOpenDefault,
    htmlOpenDefault: parsed.htmlOpenDefault,
    quotaColorTheme: parsed.quotaColorTheme,
    detachedWindowBounds: parsed.detachedWindowBounds,
    compatState: parsed.compatState,
  });
}

/**
 * 更新并原子落盘会话最大宽度设置，用于跨端口与多窗口持久化同步。
 */
export function updateConversationWidthPref(filePath, { mode, width } = {}) {
  const current = readUiPrefsStore(filePath);
  const conv = sanitizeConvWidthPref({ mode, width });
  const next = buildMergedStore(current, { conv });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 更新并原子落盘运行中 Thinking 翻译来源偏好。
 */
export function updateThinkingSourcePref(filePath, source) {
  const current = readUiPrefsStore(filePath);
  const next = buildMergedStore(current, { thinkingSource: source });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 更新并原子落盘收起文件夹右侧是否展示对话数量偏好（默认开启）。
 */
export function updateShowCollapsedGroupCountPref(filePath, show) {
  const current = readUiPrefsStore(filePath);
  const next = buildMergedStore(current, { showCollapsedGroupCount: show !== false });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 更新并原子落盘是否展示 Claude（第三方）相关额度偏好（默认隐藏）。
 */
export function updateShowClaudeQuotaPref(filePath, show) {
  const current = readUiPrefsStore(filePath);
  const next = buildMergedStore(current, { showClaudeQuota: show === true });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 更新并原子落盘点击文件名的默认打开方式偏好（默认 builtin 内置预览）。
 */
export function updateFileOpenDefaultPref(filePath, target) {
  const current = readUiPrefsStore(filePath);
  const next = buildMergedStore(current, { fileOpenDefault: target });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 更新并原子落盘 HTML 文件默认打开方式偏好（默认 chrome）。
 */
export function updateHtmlOpenDefaultPref(filePath, target) {
  const current = readUiPrefsStore(filePath);
  const next = buildMergedStore(current, { htmlOpenDefault: target });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 更新并原子落盘底栏配额百分比配色方案偏好（默认 native）。
 */
export function updateQuotaColorThemePref(filePath, theme) {
  const current = readUiPrefsStore(filePath);
  const next = buildMergedStore(current, { quotaColorTheme: theme });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 记录独立聊天窗最近的位置与尺寸（同时保留按 cascadeId 的精确映射，最多 48 条 LRU）。
 */
export function updateDetachedWindowBoundsPref(filePath, { cascadeId = '', bounds = null } = {}) {
  const cleanBounds = sanitizeWindowBounds(bounds);
  if (!cleanBounds) return readUiPrefsStore(filePath);
  const current = readUiPrefsStore(filePath);
  const saved = sanitizeDetachedWindowBoundsStore(current.detachedWindowBounds);
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  const sameRect = (a, b) =>
    Boolean(
      a &&
        b &&
        a.x === b.x &&
        a.y === b.y &&
        a.width === b.width &&
        a.height === b.height &&
        Boolean(a.maximized) === Boolean(b.maximized)
    );
  const prevCid = UUID_RE.test(cidLower) ? saved.byCid[cidLower] : null;
  if (sameRect(saved.last, cleanBounds) && (!UUID_RE.test(cidLower) || sameRect(prevCid, cleanBounds))) {
    return current;
  }
  const nextByCid = { ...saved.byCid };
  if (UUID_RE.test(cidLower)) {
    nextByCid[cidLower] = { ...cleanBounds, updatedAt: Date.now() };
  }
  const next = buildMergedStore(current, {
    detachedWindowBounds: { last: cleanBounds, byCid: nextByCid },
  });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}

/**
 * 记录最近一次自检通过的官方宿主客户端版本及已确认忽略的告警签名。
 */
export function updateCompatStatePref(filePath, { lastOkHostVersion, dismissedSig } = {}) {
  const current = readUiPrefsStore(filePath);
  const prev = sanitizeCompatStatePref(current.compatState);
  const merged = sanitizeCompatStatePref({
    lastOkHostVersion: lastOkHostVersion !== undefined ? lastOkHostVersion : prev.lastOkHostVersion,
    dismissedSig: dismissedSig !== undefined ? dismissedSig : prev.dismissedSig,
  });
  if (
    merged.lastOkHostVersion === prev.lastOkHostVersion &&
    merged.dismissedSig === prev.dismissedSig
  ) {
    return current;
  }
  const next = buildMergedStore(current, { compatState: merged });
  if (filePath) {
    atomicWriteJson(filePath, next);
  }
  return next;
}
