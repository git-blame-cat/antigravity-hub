import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { downloadUpdate, verifyExistingDownload } from './download.mjs';
import {
  applySelfUpdateAndRelaunch,
  prepareUpdateArtifact,
  resolveInstalledAppPath,
} from './install.mjs';
import {
  RELEASES_PAGE_URL,
  UPDATE_CHECK_INTERVAL_MS,
  fetchRelease,
  releaseUpdate,
} from './releases.mjs';

export function getDefaultAppDataDir({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', 'Antigravity Hub');
  }
  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || path.win32.join(homedir, 'AppData', 'Local');
    return path.win32.join(localAppData, 'Antigravity Hub');
  }
  return path.join(homedir, '.gemini', 'antigravity', 'antigravity-hub');
}

export function openExternalUrl(url, platform = process.platform) {
  if (!/^https:\/\//i.test(String(url || ''))) return;
  if (platform === 'darwin') {
    execFile('/usr/bin/open', [url], () => {});
    return;
  }
  if (platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.unref();
}

export function createUpdateManager({
  version,
  mode = 'dev',
  platform = process.platform,
  arch = process.arch,
  dataDir = getDefaultAppDataDir({ platform }),
  installedApp = resolveInstalledAppPath({ platform }),
  onBeforeExit = async () => {},
  onStateChange = () => {},
  fetchReleaseImpl = fetchRelease,
  downloadImpl = downloadUpdate,
  prepareImpl = prepareUpdateArtifact,
  applyImpl = applySelfUpdateAndRelaunch,
  checkIntervalMs = UPDATE_CHECK_INTERVAL_MS,
  initialDelayMs = 0,
} = {}) {
  const updatesDir = path.join(dataDir, 'updates');
  const canAutoUpdate = mode === 'formal' && Boolean(installedApp);

  let etag = null;
  let activeAsset = null;
  let checkPromise = null;
  let activeDownload = null;
  let installPromise = null;
  let openPromise = null;
  let lastCheckOk = false;
  let initialTimer = null;
  let intervalTimer = null;
  let stopped = false;

  let state = {
    currentVersion: version,
    mode,
    enabled: true,
    canAutoUpdate,
    available: false,
    opening: false,
    requestId: null,
    status: 'idle',
    latestVersion: '',
    releaseNotes: '',
    releaseUrl: RELEASES_PAGE_URL,
    received: 0,
    total: 0,
    downloadedPath: '',
    checkError: '',
    error: '',
    checkedAt: '',
  };

  const publish = (patch) => {
    state = { ...state, ...patch };
    try {
      onStateChange(getSnapshot());
    } catch {}
  };

  const getSnapshot = () => ({ ...state });

  const getAssetKey = (asset) => (asset ? `${asset.version}:${asset.assetId}` : '');

  const cancelActiveDownload = () => {
    if (!activeDownload) return;
    const prev = activeDownload;
    activeDownload = null;
    try {
      prev.controller.abort(new Error('下载已取消'));
    } catch {}
  };

  const startBackgroundDownload = async (asset) => {
    if (!asset || !canAutoUpdate || stopped) return null;
    const key = getAssetKey(asset);
    if (activeDownload?.key === key) return activeDownload.promise;
    if (activeDownload) {
      cancelActiveDownload();
    }

    const destPath = path.join(updatesDir, asset.name);
    const controller = new AbortController();
    const entry = { key, asset, controller, promise: null };
    activeDownload = entry;

    entry.promise = (async () => {
      try {
        const already = await verifyExistingDownload(asset, destPath);
        if (stopped || activeDownload !== entry) return null;
        if (already) {
          publish({
            status: 'ready',
            received: asset.size,
            total: asset.size,
            downloadedPath: destPath,
            error: '',
          });
          return destPath;
        }
        publish({
          status: 'downloading',
          received: 0,
          total: asset.size,
          downloadedPath: '',
          error: '',
        });
        await downloadImpl(asset, destPath, {
          signal: controller.signal,
          onProgress: (received, total) => {
            if (!stopped && activeDownload === entry && state.status === 'downloading') {
              publish({ received, total });
            }
          },
        });
        if (stopped || activeDownload !== entry) return null;
        publish({
          status: 'ready',
          received: asset.size,
          total: asset.size,
          downloadedPath: destPath,
          error: '',
        });
        return destPath;
      } catch (err) {
        if (stopped || activeDownload !== entry || controller.signal.aborted) {
          return null;
        }
        publish({
          status: 'error',
          available: Boolean(activeAsset),
          error: String(err?.message || '下载更新失败'),
        });
        return null;
      } finally {
        if (activeDownload === entry) {
          activeDownload = null;
        }
      }
    })();

    return entry.promise;
  };

  const checkNow = async ({ manual = false } = {}) => {
    if (stopped) return getSnapshot();
    if (state.status === 'installing') return getSnapshot();
    if (checkPromise) return checkPromise;

    checkPromise = (async () => {
      if (manual || state.status === 'idle' || state.status === 'error' || state.status === 'up-to-date') {
        publish({ status: 'checking', checkError: '', ...(manual ? { error: '' } : {}) });
      }
      try {
        const res = await fetchReleaseImpl({ etag: manual ? null : etag });
        if (stopped) return getSnapshot();
        if (res.etag) etag = res.etag;
        if (res.unchanged) {
          lastCheckOk = true;
          if (activeAsset) {
            const downloadingCurrent = activeDownload?.key === getAssetKey(activeAsset);
            publish({
              status: state.downloadedPath
                ? 'ready'
                : downloadingCurrent
                  ? 'downloading'
                  : 'available',
              available: true,
              checkError: '',
              error: '',
              checkedAt: new Date().toISOString(),
            });
          } else {
            publish({
              status: 'up-to-date',
              available: false,
              checkError: '',
              error: '',
              checkedAt: new Date().toISOString(),
            });
          }
          return getSnapshot();
        }

        const candidate = res.release
          ? releaseUpdate(res.release, { version, mode, platform, arch }, res.releases)
          : null;

        lastCheckOk = true;
        if (!candidate) {
          cancelActiveDownload();
          activeAsset = null;
          publish({
            status: 'up-to-date',
            available: false,
            latestVersion: '',
            releaseNotes: '',
            releaseUrl: RELEASES_PAGE_URL,
            received: 0,
            total: 0,
            downloadedPath: '',
            checkError: '',
            error: '',
            checkedAt: new Date().toISOString(),
          });
          return getSnapshot();
        }

        const isNewAsset =
          !activeAsset ||
          activeAsset.version !== candidate.version ||
          activeAsset.assetId !== candidate.assetId;
        if (isNewAsset) {
          cancelActiveDownload();
        }
        activeAsset = candidate;
        const downloadingCurrent = !isNewAsset && activeDownload?.key === getAssetKey(candidate);

        publish({
          status: !isNewAsset && state.downloadedPath
            ? 'ready'
            : downloadingCurrent
              ? 'downloading'
              : 'available',
          available: true,
          latestVersion: candidate.version,
          releaseNotes: candidate.releaseNotes || '',
          releaseUrl: candidate.releasePageUrl || RELEASES_PAGE_URL,
          total: candidate.size,
          received: !isNewAsset && state.downloadedPath
            ? candidate.size
            : downloadingCurrent
              ? state.received
              : 0,
          downloadedPath: !isNewAsset ? state.downloadedPath : '',
          checkError: '',
          error: '',
          checkedAt: new Date().toISOString(),
        });

        if (canAutoUpdate && (isNewAsset || (!state.downloadedPath && !downloadingCurrent))) {
          void startBackgroundDownload(candidate);
        }
        return getSnapshot();
      } catch (err) {
        lastCheckOk = false;
        const msg = String(err?.message || '检查更新失败');
        if (activeAsset) {
          const downloadingCurrent = activeDownload?.key === getAssetKey(activeAsset);
          publish({
            status: state.downloadedPath
              ? 'ready'
              : downloadingCurrent
                ? 'downloading'
                : 'available',
            available: true,
            checkError: msg,
            ...(manual ? { error: msg } : {}),
            checkedAt: new Date().toISOString(),
          });
        } else {
          publish({
            status: manual ? 'error' : 'idle',
            available: false,
            checkError: msg,
            ...(manual ? { error: msg } : {}),
            checkedAt: new Date().toISOString(),
          });
        }
        return getSnapshot();
      } finally {
        checkPromise = null;
      }
    })();

    return checkPromise;
  };

  const installUpdate = async () => {
    if (stopped) return getSnapshot();
    if (installPromise) return installPromise;

    if (!canAutoUpdate) {
      openExternalUrl(state.releaseUrl || RELEASES_PAGE_URL, platform);
      return getSnapshot();
    }

    installPromise = (async () => {
      try {
        if (!activeAsset) {
          await checkNow({ manual: true });
        }
        const asset = activeAsset;
        if (!asset) {
          return getSnapshot();
        }

        let downloadPath = state.downloadedPath;
        if (!downloadPath || !(await verifyExistingDownload(asset, downloadPath))) {
          downloadPath = await startBackgroundDownload(asset);
        }
        if (!downloadPath || !fs.existsSync(downloadPath)) {
          throw new Error(state.error || '更新包下载失败');
        }

        publish({ status: 'installing', error: '' });
        const prepared = await prepareImpl({
          asset,
          downloadPath,
          installedApp,
          updatesDir,
        });
        await applyImpl({
          asset,
          installedApp,
          prepared,
          updatesDir,
          onBeforeExit,
        });
      } catch (err) {
        publish({
          status: 'error',
          available: Boolean(activeAsset),
          error: String(err?.message || '安装更新失败'),
        });
      } finally {
        installPromise = null;
      }
      return getSnapshot();
    })();

    return installPromise;
  };

  const openUpdate = async ({ requestId = null } = {}) => {
    if (stopped || state.status === 'installing') return getSnapshot();
    if (openPromise) return openPromise;

    publish({ error: '', opening: true, requestId: requestId ?? null });
    openPromise = (async () => {
      try {
        // A click must start its own live check after any earlier background check settles.
        if (checkPromise) await checkPromise;
        await checkNow({ manual: false });
        if (!lastCheckOk) {
          throw new Error(state.checkError || '无法确认远端最新版本，请重试');
        }
        if (activeAsset) {
          if (!canAutoUpdate) {
            openExternalUrl(state.releaseUrl || RELEASES_PAGE_URL, platform);
          } else {
            await installUpdate();
          }
        }
      } catch (err) {
        publish({
          error: String(err?.message || '检查更新失败'),
        });
      } finally {
        openPromise = null;
        publish({ opening: false });
      }
      return getSnapshot();
    })();

    return openPromise;
  };

  const start = () => {
    if (stopped) return;
    if (initialTimer || intervalTimer) return;
    if (initialDelayMs <= 0) {
      void checkNow({ manual: false });
    } else {
      initialTimer = setTimeout(() => {
        initialTimer = null;
        void checkNow({ manual: false });
      }, initialDelayMs);
      initialTimer.unref?.();
    }

    intervalTimer = setInterval(() => {
      void checkNow({ manual: false });
    }, checkIntervalMs);
    intervalTimer.unref?.();
  };

  const stop = () => {
    stopped = true;
    cancelActiveDownload();
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  };

  return {
    getState: getSnapshot,
    start,
    stop,
    checkNow,
    openUpdate,
    installUpdate,
    openReleasePage: () => openExternalUrl(state.releaseUrl || RELEASES_PAGE_URL, platform),
  };
}
