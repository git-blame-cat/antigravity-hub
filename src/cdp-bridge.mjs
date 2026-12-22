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

/**
 * Browser-level CDP 抢跑预注入桥：
 * 通过 Target.setAutoAttach(waitForDebuggerOnStart: true, filter: page) 在新窗口/切号重启/splash 跳转
 * 执行第 0 行业务 JS 前先挂入轻量门控脚本并立即放行，避免“先英文再刷新”的二次闪烁。
 */
export function createBrowserPreloadBridge({ getEarlyScript, log = () => {} } = {}) {
  let activePort = 0;
  let ws = null;
  let connectingPort = 0;
  let nextId = 1;
  const pending = new Map();
  // targetId -> sessionId（在正式 attachTarget 注册完整 evalScriptId 前保留会话，避免预注入随 detach 撤销）
  const sessionsByTarget = new Map();
  const targetBySession = new Map();

  const rejectAllPending = () => {
    for (const [, cb] of pending) cb(null);
    pending.clear();
  };

  const close = () => {
    const prev = ws;
    ws = null;
    activePort = 0;
    connectingPort = 0;
    rejectAllPending();
    sessionsByTarget.clear();
    targetBySession.clear();
    if (prev) {
      try {
        prev.close();
      } catch {}
    }
  };

  const sendRaw = (sock, method, params = {}, sessionId = '', timeoutMs = 1000) =>
    new Promise((resolve) => {
      if (!sock || sock.readyState !== WebSocket.OPEN) return resolve(null);
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(null);
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      try {
        const body = sessionId ? { id, method, params, sessionId } : { id, method, params };
        sock.send(JSON.stringify(body));
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        resolve(null);
      }
    });

  const handleAttachedToTarget = async (sock, params) => {
    const sessionId = String(params?.sessionId || '');
    const targetId = String(params?.targetInfo?.targetId || '');
    const waiting = Boolean(params?.waitingForDebugger);
    if (!sessionId) return;
    if (targetId) {
      sessionsByTarget.set(targetId, sessionId);
      targetBySession.set(sessionId, targetId);
    }
    try {
      const earlyScript = typeof getEarlyScript === 'function' ? String(getEarlyScript() || '') : '';
      if (earlyScript) {
        await sendRaw(sock, 'Page.enable', {}, sessionId, 1000);
        await sendRaw(sock, 'Page.addScriptToEvaluateOnNewDocument', { source: earlyScript }, sessionId, 1000);
      }
    } catch {} finally {
      // 无论预注入是否成功都必须放行，防止阻塞 Electron 新窗口初始化
      if (waiting) {
        await sendRaw(sock, 'Runtime.runIfWaitingForDebugger', {}, sessionId, 1000);
      }
    }
  };

  const connect = async (port) => {
    if (!port || connectingPort === port || (activePort === port && ws?.readyState === WebSocket.OPEN)) {
      return;
    }
    close();
    connectingPort = port;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    let browserWsUrl = '';
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal });
      if (!res.ok) return;
      const info = await res.json();
      browserWsUrl = String(info?.webSocketDebuggerUrl || '');
    } catch {
      return;
    } finally {
      clearTimeout(timer);
      if (connectingPort === port && !browserWsUrl) connectingPort = 0;
    }
    if (!browserWsUrl) return;

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (connectingPort === port) connectingPort = 0;
        resolve();
      };
      let sock;
      try {
        sock = new WebSocket(browserWsUrl);
      } catch {
        done();
        return;
      }
      const openTimer = setTimeout(() => {
        try {
          sock.close();
        } catch {}
        done();
      }, 1500);

      sock.addEventListener('open', async () => {
        clearTimeout(openTimer);
        if (connectingPort !== port) {
          try {
            sock.close();
          } catch {}
          done();
          return;
        }
        ws = sock;
        activePort = port;
        const autoRes = await sendRaw(
          sock,
          'Target.setAutoAttach',
          {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            filter: [{ type: 'page', exclude: false }],
          },
          '',
          1500
        );
        if (!autoRes || autoRes.error) {
          log(`[cdp-bridge] browser Target.setAutoAttach failed on port ${port}`);
          if (ws === sock) close();
        }
        done();
      });

      sock.addEventListener('message', (ev) => {
        if (ws && ws !== sock) return;
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.id && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          cb(msg);
          return;
        }
        if (msg.method === 'Target.attachedToTarget') {
          void handleAttachedToTarget(sock, msg.params);
        } else if (msg.method === 'Target.detachedFromTarget') {
          const sid = String(msg.params?.sessionId || '');
          const tid = targetBySession.get(sid);
          targetBySession.delete(sid);
          if (tid && sessionsByTarget.get(tid) === sid) {
            sessionsByTarget.delete(tid);
          }
        }
      });

      sock.addEventListener('error', () => {
        clearTimeout(openTimer);
        done();
      });

      sock.addEventListener('close', () => {
        clearTimeout(openTimer);
        if (ws === sock) {
          ws = null;
          activePort = 0;
          rejectAllPending();
          sessionsByTarget.clear();
          targetBySession.clear();
        }
        done();
      });
    });
  };

  const sync = async (port, enabled) => {
    if (!enabled || !port) {
      if (ws || activePort || connectingPort) close();
      return;
    }
    if (activePort === port && ws?.readyState === WebSocket.OPEN) return;
    await connect(port);
  };

  const releaseTarget = (targetId) => {
    const tid = String(targetId || '');
    const sid = sessionsByTarget.get(tid);
    if (!sid) return;
    sessionsByTarget.delete(tid);
    targetBySession.delete(sid);
    if (ws?.readyState === WebSocket.OPEN) {
      void sendRaw(ws, 'Target.detachFromTarget', { sessionId: sid }, '', 800);
    }
  };

  return {
    sync,
    releaseTarget,
    close,
    isConnected: () => Boolean(ws && ws.readyState === WebSocket.OPEN),
  };
}
