import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function verifyExistingDownload(asset, destination) {
  if (!asset?.sha256) return false;
  try {
    const info = await stat(destination);
    if (!info.isFile() || info.size !== asset.size) return false;
    const digest = await hashFile(destination);
    return digest === asset.sha256.toLowerCase();
  } catch {
    return false;
  }
}

const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 45_000;

export async function downloadUpdate(
  asset,
  destination,
  {
    fetchImpl = fetch,
    onProgress = () => {},
    signal,
    idleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  } = {}
) {
  if (!asset?.sha256) {
    throw new Error('发布清单缺少 SHA-256 校验值，无法安全更新');
  }
  if (await verifyExistingDownload(asset, destination)) {
    onProgress(asset.size, asset.size);
    return destination;
  }

  await mkdir(dirname(destination), { recursive: true });
  const partialPath = `${destination}.part`;
  await unlink(partialPath).catch(() => {});

  const controller = new AbortController();
  const timeoutMs = Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : 0;
  let idleTimer = null;
  let timedOut = false;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const armIdleTimer = () => {
    clearIdleTimer();
    if (timeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      timedOut = true;
      controller.abort(new Error('下载更新超时，请稍后重试'));
    }, timeoutMs);
    idleTimer.unref?.();
  };

  const onExternalAbort = () => {
    controller.abort(signal?.reason || new Error('下载已取消'));
  };
  if (signal) {
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let response;
  try {
    armIdleTimer();
    response = await fetchImpl(asset.url, {
      headers: { 'User-Agent': 'antigravity-hub' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`下载更新失败（HTTP ${response.status}）`);
    }
    if (!response.body) {
      throw new Error('下载更新失败：响应流为空');
    }

    const total = Number(response.headers.get('content-length')) || asset.size;
    let received = 0;
    const hash = createHash('sha256');
    const out = createWriteStream(partialPath, { mode: 0o600 });
    let streamError = null;
    const onStreamError = (err) => {
      if (!streamError) streamError = err;
      controller.abort(err);
    };
    // 全程绑定 error 监听，防止写入失败或磁盘满时触发未捕获异常导致进程崩溃
    out.on('error', onStreamError);

    const reader = response.body.getReader();
    try {
      while (true) {
        armIdleTimer();
        const { done, value } = await reader.read();
        if (streamError) throw streamError;
        if (done) break;
        if (!value || value.length === 0) continue;
        received += value.length;
        if (received > asset.size) {
          throw new Error('下载文件大小超出发布清单声明');
        }
        hash.update(value);
        await writeChunk(out, value);
        if (streamError) throw streamError;
        onProgress(received, total);
      }
      clearIdleTimer();
      await closeStream(out);
    } catch (err) {
      clearIdleTimer();
      out.destroy();
      await reader.cancel().catch(() => {});
      throw streamError || (timedOut ? new Error('下载更新超时，请稍后重试') : err);
    } finally {
      out.off('error', onStreamError);
    }

    if (received !== asset.size) {
      throw new Error(`下载文件大小不匹配（期望 ${asset.size}，实际 ${received}）`);
    }
    const digest = hash.digest('hex').toLowerCase();
    if (digest !== asset.sha256.toLowerCase()) {
      throw new Error('下载文件 SHA-256 校验失败');
    }
    await rename(partialPath, destination);
    return destination;
  } catch (err) {
    await unlink(partialPath).catch(() => {});
    if (timedOut) {
      throw new Error('下载更新超时，请稍后重试');
    }
    throw err;
  } finally {
    clearIdleTimer();
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function hashFile(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex').toLowerCase();
}

function writeChunk(stream, chunk) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    const done = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onDrain = () => done(null);
    const onError = (err) => done(err);
    const onClose = () => done(new Error('写入流提前关闭'));

    stream.once('error', onError);
    stream.once('close', onClose);
    const ok = stream.write(chunk, (err) => {
      if (err) done(err);
    });
    if (ok) done(null);
    else stream.once('drain', onDrain);
  });
}

function closeStream(stream) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      stream.off('error', onError);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err) => done(err);
    stream.once('error', onError);
    stream.end(() => done(null));
  });
}
