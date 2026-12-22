/**
 * 自包含的官方多语言门控注入函数（浏览器与 Node 预注入复用同一源码）：
 * 仅针对 `/connect-websocket` 上 `GetMendelFlags` 对应的 `streamId`，
 * 将 `enable-i18n` 的 `disabled` 改为 `false`，不改 app.asar、不开 devMode、不误伤会话/工具流。
 */
export function installOfficialI18nGate(enabled = true) {
  if (!enabled || typeof window === 'undefined' || typeof window.WebSocket !== 'function') return;
  if (window.__aqOfficialI18nPatched) return;
  const OrigWS = window.WebSocket;
  const onMsgDesc = Object.getOwnPropertyDescriptor(OrigWS.prototype, 'onmessage');
  const MENDEL_PROCEDURE = '/exa.language_server_pb.LanguageServerService/GetMendelFlags';
  const PatchedWS = function (url, protocols) {
    const sock = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
    if (!String(url || '').includes('/connect-websocket')) {
      return sock;
    }
    const mendelStreamIds = new Set();
    const origSend = sock.send.bind(sock);
    sock.send = function (data) {
      if (typeof data === 'string' && data.includes('/GetMendelFlags')) {
        try {
          const frame = JSON.parse(data);
          if (
            frame?.type === 'start' &&
            frame?.procedure === MENDEL_PROCEDURE &&
            typeof frame?.streamId === 'string' &&
            frame.streamId
          ) {
            if (mendelStreamIds.size > 32) mendelStreamIds.clear();
            mendelStreamIds.add(frame.streamId);
          }
        } catch {}
      }
      return origSend(data);
    };
    const wrapMessageEvent = (ev) => {
      if (!mendelStreamIds.size || !ev || typeof ev.data !== 'string') return ev;
      const raw = ev.data;
      let hitStreamId = '';
      for (const sid of mendelStreamIds) {
        if (raw.includes(sid)) {
          hitStreamId = sid;
          break;
        }
      }
      if (!hitStreamId) return ev;
      try {
        const frame = JSON.parse(raw);
        if (!frame || frame.streamId !== hitStreamId) return ev;
        if (frame.type === 'end') {
          mendelStreamIds.delete(hitStreamId);
          return ev;
        }
        if (frame.type !== 'data') return ev;
        const exps = frame.payload?.experimentConfig?.experiments;
        if (!Array.isArray(exps)) return ev;
        let changed = false;
        for (let i = 0; i < exps.length; i += 1) {
          const item = exps[i];
          if (item && item.keyString === 'enable-i18n' && item.disabled !== false) {
            item.disabled = false;
            changed = true;
          }
        }
        if (!changed) return ev;
        return new MessageEvent('message', {
          data: JSON.stringify(frame),
          origin: ev.origin,
          lastEventId: ev.lastEventId,
          source: ev.source,
          ports: ev.ports,
        });
      } catch {
        return ev;
      }
    };
    const origAdd = sock.addEventListener.bind(sock);
    origAdd('close', () => mendelStreamIds.clear());
    sock.addEventListener = function (type, listener, opts) {
      if (type === 'message' && typeof listener === 'function') {
        return origAdd(type, (ev) => listener.call(sock, wrapMessageEvent(ev)), opts);
      }
      if (type === 'message' && listener && typeof listener.handleEvent === 'function') {
        return origAdd(type, { handleEvent: (ev) => listener.handleEvent(wrapMessageEvent(ev)) }, opts);
      }
      return origAdd(type, listener, opts);
    };
    if (onMsgDesc?.set) {
      let userHandler = null;
      Object.defineProperty(sock, 'onmessage', {
        get: () => userHandler,
        set: (fn) => {
          userHandler = fn;
          onMsgDesc.set.call(
            sock,
            typeof fn === 'function' ? (ev) => fn.call(sock, wrapMessageEvent(ev)) : fn
          );
        },
        configurable: true,
      });
    }
    return sock;
  };
  PatchedWS.prototype = OrigWS.prototype;
  PatchedWS.CONNECTING = OrigWS.CONNECTING;
  PatchedWS.OPEN = OrigWS.OPEN;
  PatchedWS.CLOSING = OrigWS.CLOSING;
  PatchedWS.CLOSED = OrigWS.CLOSED;
  window.WebSocket = PatchedWS;
  window.__aqOfficialI18nPatched = true;
}

let cachedEarlyScript = '';

export function buildEarlyOfficialI18nScript() {
  if (!cachedEarlyScript) {
    cachedEarlyScript = `(${installOfficialI18nGate.toString()})(true);\n`;
  }
  return cachedEarlyScript;
}
