import fs from 'node:fs';
import path from 'node:path';

function makeTmpPath(filePath) {
  return `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
}

/**
 * 同步原子写入文本文件（临时文件 + chmod + rename），防止中断导致半写损坏
 */
export function atomicWriteFileSync(filePath, content, { mode = 0o600 } = {}) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = makeTmpPath(filePath);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32' && mode != null) {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * 安全读取 JSON 文件，不存在或损坏时返回 fallback
 */
export function readJsonSyncSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 同步原子写入 JSON 文件（默认缩进 2 格 + 尾部换行，0o600 权限）
 */
export function writeJsonAtomicSync(filePath, data, { mode = 0o600, pretty = true } = {}) {
  if (!filePath) return;
  const text = pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data);
  atomicWriteFileSync(filePath, text, { mode });
}
