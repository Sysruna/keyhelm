// WebSocket-to-TCP VNC (RFB) proxy with server-side VNC authentication and
// view-only enforcement.
//
// Browser <-> proxy speaks plain RFB 3.8 (SecurityType None) over WebSocket;
// the proxy performs the real RFB handshake (3.3 / 3.7 / 3.8, VNC Auth DES
// challenge-response using the stored password) with the target VNC server.
// The password never leaves the server. In view-only mode the proxy drops
// client->server KeyEvent(4), PointerEvent(5) and ClientCutText(6) messages
// (fail-closed for unparseable client messages), on top of the browser-side guard.
import net from 'node:net';
import { vncAuthResponse } from './vnc_des.mjs';

export const RFB_CLIENT_MSG = Object.freeze({
  SET_PIXEL_FORMAT: 0,
  SET_ENCODINGS: 2,
  FRAMEBUFFER_UPDATE_REQUEST: 3,
  KEY_EVENT: 4,
  POINTER_EVENT: 5,
  CLIENT_CUT_TEXT: 6,
  ENABLE_CONTINUOUS_UPDATES: 150,
  SET_DESKTOP_SIZE: 251,
});

export const VIEW_ONLY_BLOCKED_TYPES = Object.freeze(new Set([
  RFB_CLIENT_MSG.KEY_EVENT,
  RFB_CLIENT_MSG.POINTER_EVENT,
  RFB_CLIENT_MSG.CLIENT_CUT_TEXT,
]));

// Strict Read-Only invariant: in view-only mode only the RFB handshake (handled
// before relay) plus SetPixelFormat(0), SetEncodings(2) and
// FramebufferUpdateRequest(3) may pass. Everything else (KeyEvent/PointerEvent/
// ClientCutText and any other client message such as SetDesktopSize) is dropped.
export const VIEW_ONLY_ALLOWED_TYPES = Object.freeze(new Set([
  RFB_CLIENT_MSG.SET_PIXEL_FORMAT,
  RFB_CLIENT_MSG.SET_ENCODINGS,
  RFB_CLIENT_MSG.FRAMEBUFFER_UPDATE_REQUEST,
]));

// Length of one client->server RFB message at `offset`.
// Returns 0 when more bytes are needed, -1 for an unknown/unsupported message.
export function clientMessageLength(buf, offset = 0) {
  const avail = buf.length - offset;
  if (avail < 1) return 0;
  const type = buf[offset];
  switch (type) {
    case RFB_CLIENT_MSG.SET_PIXEL_FORMAT:
      return 20;
    case RFB_CLIENT_MSG.SET_ENCODINGS: {
      if (avail < 4) return 0;
      const n = buf.readUInt16BE(offset + 2);
      return 4 + n * 4;
    }
    case RFB_CLIENT_MSG.FRAMEBUFFER_UPDATE_REQUEST:
      return 10;
    case RFB_CLIENT_MSG.KEY_EVENT:
      return 8;
    case RFB_CLIENT_MSG.POINTER_EVENT:
      return 6;
    case RFB_CLIENT_MSG.CLIENT_CUT_TEXT: {
      if (avail < 8) return 0;
      const len = buf.readUInt32BE(offset + 4);
      if ((len & 0x80000000) !== 0) return -1; // RFB 3.8 extended clipboard: not parseable here
      return 8 + len;
    }
    case RFB_CLIENT_MSG.ENABLE_CONTINUOUS_UPDATES:
      return 10;
    case RFB_CLIENT_MSG.SET_DESKTOP_SIZE: {
      if (avail < 8) return 0;
      const screens = buf[offset + 6];
      return 8 + screens * 16;
    }
    default:
      return -1;
  }
}

function createSocketReader(socket) {
  let buf = Buffer.alloc(0);
  let waiter = null;
  let ended = false;
  let lastErr = null;

  const wake = () => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve();
    }
  };
  const onData = (chunk) => { buf = Buffer.concat([buf, chunk]); wake(); };
  const onClose = () => { ended = true; wake(); };
  const onError = (e) => { lastErr = e; ended = true; wake(); };

  socket.on('data', onData);
  socket.on('close', onClose);
  socket.on('end', onClose);
  socket.on('error', onError);

  async function waitForData(timeoutMs) {
    if (ended) {
      if (lastErr) throw lastErr;
      throw new Error('upstream_closed');
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (waiter) {
          waiter = null;
          reject(new Error('upstream_timeout'));
        }
      }, timeoutMs);
      waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
    });
  }

  async function readBytes(n, timeoutMs = 8000) {
    while (buf.length < n) await waitForData(timeoutMs);
    const out = Buffer.from(buf.subarray(0, n));
    buf = buf.subarray(n);
    return out;
  }

  async function readLine(maxLen = 16, timeoutMs = 8000) {
    while (!buf.includes(0x0a)) {
      if (buf.length > maxLen) throw new Error('bad_rfb_banner');
      await waitForData(timeoutMs);
    }
    const idx = buf.indexOf(0x0a);
    const out = Buffer.from(buf.subarray(0, idx + 1));
    buf = buf.subarray(idx + 1);
    return out;
  }

  function detach() {
    socket.removeListener('data', onData);
    socket.removeListener('close', onClose);
    socket.removeListener('end', onClose);
    socket.removeListener('error', onError);
    const rest = buf;
    buf = Buffer.alloc(0);
    return rest;
  }

  return { readBytes, readLine, detach };
}

async function readFailureReason(reader, is38) {
  if (!is38) return '';
  try {
    const rl = await reader.readBytes(4);
    const len = rl.readUInt32BE(0);
    if (len === 0 || len > 4096) return '';
    return (await reader.readBytes(len)).toString('utf8');
  } catch {
    return '';
  }
}

// Performs the real RFB handshake with the target server, including VNC
// Authentication (security type 2) when the server requires it. Returns the
// captured ServerInit message (to forward to the browser).
export async function performUpstreamHandshake(socket, connection, timeoutMs = 8000) {
  const reader = createSocketReader(socket);
  try {
    let banner = '';
    while (!banner.includes('\n')) {
      if (banner.length > 16) throw new Error('bad_rfb_banner');
      banner += (await reader.readLine(16, timeoutMs)).toString('latin1');
    }
    const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
    if (!m) throw new Error('bad_rfb_banner');
    const major = Number(m[1]);
    const minor = Number(m[2]);
    let chosen = '003.003';
    if (major > 3 || (major === 3 && minor >= 8)) chosen = '003.008';
    else if (major === 3 && minor >= 7) chosen = '003.007';
    socket.write(`RFB ${chosen}\n`, 'latin1');
    const is38 = chosen === '003.008';
    const is37 = chosen === '003.007';

    let secType = 0;
    if (chosen === '003.003') {
      const st = await reader.readBytes(4, timeoutMs);
      secType = st.readUInt32BE(0);
      if (secType === 0) throw new Error('authentication_failed');
      if (secType !== 1 && secType !== 2) throw new Error(`unsupported_security_type:${secType}`);
    } else {
      const n = (await reader.readBytes(1, timeoutMs))[0];
      if (n === 0) {
        const reason = await readFailureReason(reader, true);
        throw new Error(`server_refused:${reason || 'no_security_types'}`);
      }
      const types = [...(await reader.readBytes(n, timeoutMs))];
      if (types.includes(2) && connection.password) secType = 2;
      else if (types.includes(1)) secType = 1;
      else if (types.includes(2)) throw new Error('password_required');
      else throw new Error(`unsupported_security_types:${types.join(',')}`);
      socket.write(Buffer.from([secType]));
    }

    if (secType === 2) {
      const challenge = await reader.readBytes(16, timeoutMs);
      if (!connection.password) throw new Error('password_required');
      socket.write(vncAuthResponse(connection.password, challenge));
      if (is37 || is38) {
        const res = await reader.readBytes(4, timeoutMs);
        if (res.readUInt32BE(0) !== 0) {
          await readFailureReason(reader, is38);
          throw new Error('authentication_failed');
        }
      }
    } else if (is38) {
      // RFB 3.8 sends SecurityResult even when the chosen type is None.
      const res = await reader.readBytes(4, timeoutMs);
      if (res.readUInt32BE(0) !== 0) throw new Error('authentication_failed');
    }

    // ClientInit (shared=1)
    socket.write(Buffer.from([1]));

    // ServerInit: width(2) height(2) pixel-format(16) name-length(4) name
    const head = await reader.readBytes(24, timeoutMs);
    const nameLen = head.readUInt32BE(20);
    if (nameLen > 4096) throw new Error('bad_server_init');
    const name = nameLen ? await reader.readBytes(nameLen, timeoutMs) : Buffer.alloc(0);
    const serverInit = Buffer.concat([head, name]);
    const leftover = reader.detach();
    return { version: chosen, secType, serverInit, leftover };
  } catch (e) {
    try { reader.detach(); } catch {}
    throw e;
  }
}

export function createVncProxySession({
  ws,
  connection,
  viewOnly = true,
  connectTimeoutMs = 8000,
  createSocket = (opts) => net.connect(opts),
  log = () => {},
}) {
  const socket = createSocket({ host: connection.host, port: connection.port });
  socket.setNoDelay?.(true);

  const session = {
    id: connection.id,
    host: connection.host,
    port: connection.port,
    state: 'connecting', // connecting -> handshake -> relay -> closed
    viewOnly: Boolean(viewOnly),
    closed: false,
    stats: {
      blockedClientMessages: 0,
      forwardedClientMessages: 0,
      blockedKeyEvents: 0,
      blockedPointerEvents: 0,
      blockedCutTexts: 0,
      blockedOtherClientMessages: 0,
      upstreamBytesToClient: 0,
      clientBytesToUpstream: 0,
      viewOnlyChanges: 0,
    },
  };

  if (!ws || !connection) return session;

  let serverInit = Buffer.alloc(0);
  let pendingUpstream = Buffer.alloc(0);
  let hsBuf = Buffer.alloc(0);
  let hsState = 'version';
  let relayBuf = Buffer.alloc(0);
  let parserBroken = false;

  const heldKeys = new Set();
  let pointerMask = 0;
  let lastPointerX = 0;
  let lastPointerY = 0;

  const sendTextControl = (obj) => {
    if (ws.closed) return;
    try { ws.sendText(JSON.stringify(obj)); } catch {}
  };

  function failAndClose(code, message) {
    if (session.state !== 'closed') {
      sendTextControl({ type: 'proxy_error', code, message });
    }
    log(`vnc-proxy error id=${connection.id} code=${code} (${message || ''})`);
    close();
  }

  function releaseHeldInputs() {
    if (socket.destroyed) return;
    const up = Buffer.alloc(8);
    for (const keysym of heldKeys) {
      up.writeUInt8(RFB_CLIENT_MSG.KEY_EVENT, 0);
      up.writeUInt8(0, 1);
      up.writeUInt16BE(0, 2);
      up.writeUInt32BE(keysym, 4);
      socket.write(up);
    }
    heldKeys.clear();
    if (pointerMask !== 0) {
      const p = Buffer.alloc(6);
      p.writeUInt8(RFB_CLIENT_MSG.POINTER_EVENT, 0);
      p.writeUInt8(0, 1);
      p.writeUInt16BE(lastPointerX, 2);
      p.writeUInt16BE(lastPointerY, 4);
      socket.write(p);
      pointerMask = 0;
    }
  }

  function setViewOnly(next) {
    const v = Boolean(next);
    if (v === session.viewOnly) return session.viewOnly;
    if (v && session.state === 'relay') releaseHeldInputs();
    session.viewOnly = v;
    session.stats.viewOnlyChanges += 1;
    log(`vnc-proxy id=${connection.id} viewOnly=${v}`);
    return session.viewOnly;
  }

  function observeClientMessage(type, msg) {
    if (type === RFB_CLIENT_MSG.KEY_EVENT) {
      const down = msg[1] !== 0;
      const keysym = msg.readUInt32BE(4);
      if (down) heldKeys.add(keysym);
      else heldKeys.delete(keysym);
    } else if (type === RFB_CLIENT_MSG.POINTER_EVENT) {
      pointerMask = msg[1];
      lastPointerX = msg.readUInt16BE(2);
      lastPointerY = msg.readUInt16BE(4);
    }
  }

  function processRelayBuffer() {
    if (parserBroken) {
      if (session.viewOnly) {
        failAndClose('view_only_protocol_guard', 'unparseable client message blocked in view-only mode');
        return;
      }
      if (relayBuf.length && !socket.destroyed) {
        socket.write(relayBuf);
        session.stats.clientBytesToUpstream += relayBuf.length;
        relayBuf = Buffer.alloc(0);
      }
      return;
    }
    while (relayBuf.length > 0) {
      const type = relayBuf[0];
      const len = clientMessageLength(relayBuf, 0);
      if (len === 0) return;
      if (len < 0) {
        parserBroken = true;
        if (session.viewOnly) {
          failAndClose('view_only_protocol_guard', 'unknown client message blocked in view-only mode');
          return;
        }
        if (!socket.destroyed) {
          socket.write(relayBuf);
          session.stats.clientBytesToUpstream += relayBuf.length;
        }
        relayBuf = Buffer.alloc(0);
        return;
      }
      if (relayBuf.length < len) return;
      const msg = Buffer.from(relayBuf.subarray(0, len));
      relayBuf = relayBuf.subarray(len);

      const blockedInViewOnly = session.viewOnly && !VIEW_ONLY_ALLOWED_TYPES.has(type);
      if (blockedInViewOnly) {
        session.stats.blockedClientMessages += 1;
        if (type === RFB_CLIENT_MSG.KEY_EVENT) session.stats.blockedKeyEvents += 1;
        else if (type === RFB_CLIENT_MSG.POINTER_EVENT) session.stats.blockedPointerEvents += 1;
        else if (type === RFB_CLIENT_MSG.CLIENT_CUT_TEXT) session.stats.blockedCutTexts += 1;
        else session.stats.blockedOtherClientMessages += 1;
        continue;
      }
      observeClientMessage(type, msg);
      if (!socket.destroyed) {
        socket.write(msg);
        session.stats.clientBytesToUpstream += msg.length;
        session.stats.forwardedClientMessages += 1;
      }
    }
  }

  const onUpstreamData = (chunk) => {
    if (ws.closed) return;
    session.stats.upstreamBytesToClient += chunk.length;
    ws.sendBinary(chunk);
  };
  const onUpstreamEnd = () => {
    if (session.state === 'closed') return;
    log(`vnc-proxy upstream closed id=${connection.id}`);
    sendTextControl({ type: 'proxy_closed' });
    close();
  };

  function attachRelay() {
    if (pendingUpstream.length && !ws.closed) {
      session.stats.upstreamBytesToClient += pendingUpstream.length;
      ws.sendBinary(pendingUpstream);
      pendingUpstream = Buffer.alloc(0);
    }
    if (ws.closed || socket.destroyed) { close(); return; }
    socket.on('data', onUpstreamData);
    socket.on('end', onUpstreamEnd);
    socket.on('close', onUpstreamEnd);
    socket.on('error', onUpstreamEnd);
  }

  function processHandshake() {
    for (;;) {
      if (hsState === 'version') {
        if (hsBuf.length < 12) return;
        const line = hsBuf.subarray(0, 12).toString('latin1');
        if (!/^RFB \d{3}\.\d{3}\n$/.test(line)) {
          failAndClose('bad_client_version', 'invalid RFB version from client');
          return;
        }
        hsBuf = hsBuf.subarray(12);
        // Synthetic security types: 1 type, None(1) — the proxy already authenticated upstream.
        ws.sendBinary(Buffer.from([1, 1]));
        hsState = 'security';
        continue;
      }
      if (hsState === 'security') {
        if (hsBuf.length < 1) return;
        const choice = hsBuf[0];
        hsBuf = hsBuf.subarray(1);
        if (choice !== 1) {
          failAndClose('unsupported_security_choice', 'client must choose None (proxy authenticates)');
          return;
        }
        ws.sendBinary(Buffer.from([0, 0, 0, 0])); // SecurityResult OK
        hsState = 'clientinit';
        continue;
      }
      if (hsState === 'clientinit') {
        if (hsBuf.length < 1) return;
        hsBuf = hsBuf.subarray(1); // shared flag (upstream used shared=1)
        ws.sendBinary(serverInit);
        session.state = 'relay';
        attachRelay();
        if (hsBuf.length) {
          relayBuf = Buffer.concat([relayBuf, hsBuf]);
          hsBuf = Buffer.alloc(0);
          processRelayBuffer();
        }
        return;
      }
      return;
    }
  }

  function onBrowserBinary(bytes) {
    if (session.closed) return;
    if (session.state === 'handshake') {
      hsBuf = Buffer.concat([hsBuf, Buffer.from(bytes)]);
      processHandshake();
      return;
    }
    if (session.state !== 'relay') return;
    relayBuf = Buffer.concat([relayBuf, Buffer.from(bytes)]);
    processRelayBuffer();
  }

  function onBrowserText(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'view_only') {
      const applied = setViewOnly(Boolean(msg.viewOnly));
      sendTextControl({ type: 'proxy_state', viewOnly: applied, id: connection.id });
    } else if (msg.type === 'ping') {
      sendTextControl({ type: 'pong', now: Date.now() });
    }
  }

  function onBrowserClose() {
    session.closed = true;
    session.state = 'closed';
    try { socket.destroy(); } catch {}
  }

  function close() {
    if (session.closed) return;
    session.closed = true;
    session.state = 'closed';
    try { socket.destroy(); } catch {}
    try { if (!ws.closed) ws.close(); } catch {}
  }

  session.setViewOnly = setViewOnly;
  session.close = close;
  session._debug = { heldKeys, getPointerMask: () => pointerMask };

  ws.on('binary', onBrowserBinary);
  ws.on('text', onBrowserText);
  ws.on('close', onBrowserClose);
  ws.on('error', onBrowserClose);

  log(`vnc-proxy connect id=${connection.id} target=${connection.host}:${connection.port} viewOnly=${session.viewOnly}`);

  (async () => {
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error('connect_timeout'));
        }, connectTimeoutMs);
        const onConnect = () => { clearTimeout(timer); socket.removeListener('error', onErr); resolve(); };
        const onErr = (e) => { clearTimeout(timer); reject(e); };
        socket.once('connect', onConnect);
        socket.once('error', onErr);
      });
      if (session.closed) { socket.destroy(); return; }
      const init = await performUpstreamHandshake(socket, connection, connectTimeoutMs);
      if (session.closed) { socket.destroy(); return; }
      serverInit = init.serverInit;
      pendingUpstream = init.leftover || Buffer.alloc(0);
      session.secType = init.secType;
      session.upstreamVersion = init.version;
      session.state = 'handshake';
      if (!ws.closed) ws.sendBinary(Buffer.from('RFB 003.008\n', 'latin1'));
    } catch (e) {
      const raw = String(e?.message || e || 'upstream_error');
      const code = raw.split(':')[0] || 'upstream_error';
      failAndClose(code, raw);
    }
  })();

  return session;
}
