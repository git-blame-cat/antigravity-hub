import fs from 'node:fs';

const TARGET_PROBE_BACKOFF_MS = [0, 0, 2_000, 3_000, 5_000, 10_000, 60_000];
const TARGET_LOADING_GRACE_MS = 6_000;

export function readDebugPort(portFile) {
  try {
    if (!fs.existsSync(portFile)) return null;
    const raw = fs.readFileSync(portFile, 'utf8').trim();
    const firstLine = raw.split(/\r?\n/)[0]?.trim();
    const port = Number.parseInt(firstLine, 10);
    return Number.isFinite(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

export async function fetchCdpTargets(port) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal });
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const bindingListeners = new Set();
    const closeListeners = new Set();

    const connectTimer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error('CDP WebSocket connect timeout'));
    }, 2500);

    ws.addEventListener('open', () => {
      clearTimeout(connectTimer);
      resolve({
        send(method, params = {}) {
          return new Promise((res) => {
            if (ws.readyState !== WebSocket.OPEN) return res(null);
            const id = nextId++;
            const t = setTimeout(() => {
              pending.delete(id);
              res(null);
            }, 3000);
            pending.set(id, (msg) => {
              clearTimeout(t);
              res(msg);
            });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch {
              clearTimeout(t);
              pending.delete(id);
              res(null);
            }
          });
        },
        onBinding(fn) {
          bindingListeners.add(fn);
        },
        onClose(fn) {
          closeListeners.add(fn);
        },
        isOpen() {
          return ws.readyState === WebSocket.OPEN;
        },
        close() {
          try {
            ws.close();
          } catch {}
        },
      });
    });

    ws.addEventListener('error', (err) => {
      clearTimeout(connectTimer);
      reject(err);
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          cb(msg);
          return;
        }
        if (msg.method === 'Runtime.bindingCalled') {
          for (const fn of bindingListeners) fn(msg.params);
        }
      } catch {}
    });

    ws.addEventListener('close', () => {
      for (const [, cb] of pending) cb(null);
      pending.clear();
      for (const fn of closeListeners) fn();
    });
  });
}

export function createTargetAttachTracker({
  nowFn = () => Date.now(),
  backoffScheduleMs = TARGET_PROBE_BACKOFF_MS,
  loadingGraceMs = TARGET_LOADING_GRACE_MS,
} = {}) {
  const states = new Map(); // targetId -> { fails, loadingSince, until }

  return {
    shouldSkip(targetId) {
      const entry = states.get(targetId);
      return Boolean(entry && entry.until > nowFn());
    },
    markSuccess(targetId) {
      states.delete(targetId);
    },
    markFailure(targetId, { readyState = '' } = {}) {
      const now = nowFn();
      const prev = states.get(targetId) || { fails: 0, loadingSince: 0, until: 0 };
      const isLoading = Boolean(readyState && readyState !== 'complete');
      if (isLoading) {
        const loadingSince = prev.loadingSince || now;
        if (now - loadingSince < loadingGraceMs) {
          const next = {
            fails: prev.fails,
            loadingSince,
            until: 0,
          };
          states.set(targetId, next);
          return next;
        }
      }
      const nextFails = prev.fails + 1;
      const idx = Math.min(nextFails - 1, backoffScheduleMs.length - 1);
      const delayMs = Math.max(0, Number(backoffScheduleMs[idx] ?? 60_000));
      const next = {
        fails: nextFails,
        loadingSince: prev.loadingSince,
        until: delayMs > 0 ? now + delayMs : 0,
      };
      states.set(targetId, next);
      return next;
    },
    prune(liveIds) {
      for (const tid of states.keys()) {
        if (!liveIds.has(tid)) states.delete(tid);
      }
    },
    reset() {
      states.clear();
    },
    getState(targetId) {
      return states.get(targetId) || null;
    },
  };
}

/**
 * 统一的前后端 CDP IPC 总线：
 * - 前端 -> 守护进程：单条 CDP binding `__aqRpc`，以 `{ topic, payload }` 路由
 * - 守护进程 -> 前端：单入口 `window.__aqDispatch(topic, payload)` 推送或广播
 */
export function createDaemonIpcBridge({ sessions, log = console.error }) {
  const rpcHandlers = new Map();

  const push = async (session, topic, payload) => {
    if (!session?.client?.isOpen() || !session.hostConfirmed) return null;
    try {
      return await session.client.send('Runtime.evaluate', {
        expression: `window.__aqDispatch && window.__aqDispatch(${JSON.stringify(topic)}, ${JSON.stringify(payload)})`,
        returnByValue: false,
      });
    } catch {
      return null;
    }
  };

  const broadcast = async (topic, payload, { excludeTargetId = '' } = {}) => {
    const tasks = [];
    for (const session of sessions.values()) {
      if (excludeTargetId && session.targetId === excludeTargetId) continue;
      tasks.push(push(session, topic, payload));
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  };

  const registerRpc = (topic, handler) => {
    if (typeof handler === 'function') {
      rpcHandlers.set(String(topic), handler);
    }
  };

  // 上下文级绑定：页面 reload 后新 executionContext 不继承未启用 Runtime.enable 的 binding，需在文档注水时补绑
  const bindSessionRpc = async (session) => {
    if (!session?.client?.isOpen()) return null;
    return session.client.send('Runtime.addBinding', { name: '__aqRpc' });
  };

  // 连接级注册：同一 WebSocket 连接仅注册一次 onBinding 路由，并立即绑定当前页面上下文
  const attachSessionRpc = async (session) => {
    if (!session.rpcListenerAttached) {
      session.rpcListenerAttached = true;
      session.client.onBinding((params) => {
        if (params?.name !== '__aqRpc') return;
        let envelope;
        try {
          envelope = JSON.parse(String(params.payload || '{}'));
        } catch {
          return;
        }
        const topic = String(envelope?.topic || '').trim();
        const handler = rpcHandlers.get(topic);
        if (handler) {
          Promise.resolve()
            .then(() => handler(session, envelope?.payload ?? {}))
            .catch((err) => {
              log(`[cdp-bridge] rpc "${topic}" failed: ${err?.stack || err?.message || err}`);
            });
        }
      });
    }
    await bindSessionRpc(session);
  };

  return {
    push,
    broadcast,
    registerRpc,
    bindSessionRpc,
    attachSessionRpc,
  };
}
