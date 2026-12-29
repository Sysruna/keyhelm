// Pure-JS RFB (VNC) over WebSocket client. No external libraries, no CDN:
// works on an isolated LAN with no internet access.
//
// The KeyHelm proxy terminates VNC Authentication server-side and presents a
// standard RFB 3.8 "SecurityType None" session, so this client speaks plain
// RFB 3.7/3.8 (and tolerates 3.3 None). Decodes Raw + CopyRect rectangles in a
// 32bpp little-endian true-colour pixel format, sends KeyEvent / PointerEvent /
// ClientCutText, and refuses to emit any input while view-only is active.

export const RFB_ENCODING = Object.freeze({
  RAW: 0,
  COPY_RECT: 1,
  DESKTOP_SIZE: -223,
  LAST_RECT: -224,
  DESKTOP_NAME: -311,
});

// red-shift 0, green-shift 8, blue-shift 16, little-endian -> bytes [R,G,B,pad]
export const PIXEL_FORMAT_32BPP = Object.freeze({
  bitsPerPixel: 32,
  depth: 24,
  bigEndian: false,
  trueColour: true,
  redMax: 255,
  greenMax: 255,
  blueMax: 255,
  redShift: 0,
  greenShift: 8,
  blueShift: 16,
});

export const FULL_REFRESH_INTERVAL_MS = 60000; // periodic non-incremental refresh against stale areas

export const RFB_BUTTON = Object.freeze({
  LEFT: 1,
  MIDDLE: 2,
  RIGHT: 4,
  WHEEL_UP: 8,
  WHEEL_DOWN: 16,
});

const CODE_KEYSYM = Object.freeze({
  ShiftLeft: 0xffe1,
  ShiftRight: 0xffe2,
  ControlLeft: 0xffe3,
  ControlRight: 0xffe4,
  MetaLeft: 0xffe7,
  MetaRight: 0xffe8,
  AltLeft: 0xffe9,
  AltRight: 0xffea,
  OSLeft: 0xffe7,
  OSRight: 0xffe8,
  CapsLock: 0xffe5,
  NumLock: 0xff7f,
  ScrollLock: 0xff14,
  NumpadEnter: 0xff0d,
  NumpadAdd: 0xffab,
  NumpadSubtract: 0xffad,
  NumpadMultiply: 0xffaa,
  NumpadDivide: 0xffaf,
  NumpadDecimal: 0xffae,
});

const KEY_KEYSYM = Object.freeze({
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Insert: 0xff63,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  Shift: 0xffe1,
  Control: 0xffe3,
  Alt: 0xffe9,
  Meta: 0xffeb,
  CapsLock: 0xffe5,
  NumLock: 0xff7f,
  ScrollLock: 0xff14,
  ContextMenu: 0xff67,
  PrintScreen: 0xff61,
  Pause: 0xff13,
  Clear: 0xff0b,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  F13: 0xffca,
  F14: 0xffcb,
  F15: 0xffcc,
  F16: 0xffcd,
});

export function keysymForEvent(ev) {
  if (!ev) return 0;
  const code = ev.code || '';
  if (CODE_KEYSYM[code]) return CODE_KEYSYM[code];
  const key = ev.key;
  if (!key) return 0;
  if (key.length === 1) {
    const cp = key.codePointAt(0);
    if (cp <= 0xff) return cp;
    return 0x01000000 | cp; // Unicode keysym
  }
  if (KEY_KEYSYM[key] !== undefined) return KEY_KEYSYM[key];
  return 0;
}

export function keyEventBytes(down, keysym) {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  b[0] = 4;
  b[1] = down ? 1 : 0;
  dv.setUint32(4, keysym >>> 0, false);
  return b;
}

export function pointerEventBytes(buttonMask, x, y) {
  const b = new Uint8Array(6);
  const dv = new DataView(b.buffer);
  b[0] = 5;
  b[1] = buttonMask & 0xff;
  dv.setUint16(2, Math.max(0, Math.min(65535, Math.round(x))), false);
  dv.setUint16(4, Math.max(0, Math.min(65535, Math.round(y))), false);
  return b;
}

export function clientCutTextBytes(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const b = new Uint8Array(8 + bytes.length);
  const dv = new DataView(b.buffer);
  b[0] = 6;
  dv.setUint32(4, bytes.length, false);
  b.set(bytes, 8);
  return b;
}

export function buildSetPixelFormat(pf = PIXEL_FORMAT_32BPP) {
  const b = new Uint8Array(20);
  const dv = new DataView(b.buffer);
  b[0] = 0;
  b[4] = pf.bitsPerPixel & 0xff;
  b[5] = pf.depth & 0xff;
  b[6] = pf.bigEndian ? 1 : 0;
  b[7] = pf.trueColour ? 1 : 0;
  dv.setUint16(8, pf.redMax, false);
  dv.setUint16(10, pf.greenMax, false);
  dv.setUint16(12, pf.blueMax, false);
  b[14] = pf.redShift & 0xff;
  b[15] = pf.greenShift & 0xff;
  b[16] = pf.blueShift & 0xff;
  return b;
}

export function buildSetEncodings(encodings = [RFB_ENCODING.RAW, RFB_ENCODING.COPY_RECT]) {
  const b = new Uint8Array(4 + encodings.length * 4);
  const dv = new DataView(b.buffer);
  b[0] = 2;
  dv.setUint16(2, encodings.length, false);
  encodings.forEach((enc, i) => dv.setInt32(4 + i * 4, enc, false));
  return b;
}

export function buildFramebufferUpdateRequest({ incremental = true, x = 0, y = 0, width = 0, height = 0 } = {}) {
  const b = new Uint8Array(10);
  const dv = new DataView(b.buffer);
  b[0] = 3;
  b[1] = incremental ? 1 : 0;
  dv.setUint16(2, Math.max(0, Math.min(65535, Math.round(x))), false);
  dv.setUint16(4, Math.max(0, Math.min(65535, Math.round(y))), false);
  dv.setUint16(6, Math.max(0, Math.min(65535, Math.round(width))), false);
  dv.setUint16(8, Math.max(0, Math.min(65535, Math.round(height))), false);
  return b;
}

export class RfbClient {
  constructor({ url, WebSocketImpl, renderer, viewOnly = false, onStatus, onEvent } = {}) {
    this.url = url;
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket;
    this.renderer = renderer || null;
    this.viewOnly = Boolean(viewOnly);
    this.onStatus = onStatus || (() => {});
    this.onEvent = onEvent || (() => {});
    this.ws = null;
    this.state = 'idle';
    this.width = 0;
    this.height = 0;
    this.name = '';
    this.pixelFormat = null;
    this.lastError = null;
    this._buf = new Uint8Array(0);
    this._phase = 'version';
    this._version = null;
    this._connected = false;
    this._connectPromise = null;
    this._connectResolve = null;
    this._connectReject = null;
    this._closedByUser = false;
    this._lastFullAt = 0;
  }

  _status(state, extra = {}) {
    try { this.onStatus({ state, width: this.width, height: this.height, name: this.name, ...extra }); } catch {}
  }

  _event(ev) {
    try { this.onEvent?.(ev); } catch {}
  }

  connect() {
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = new Promise((resolve, reject) => {
      this._connectResolve = resolve;
      this._connectReject = reject;
      try {
        const ws = new this.WebSocketImpl(this.url);
        try { ws.binaryType = 'arraybuffer'; } catch {}
        this.ws = ws;
        this._status('connecting');
        ws.onmessage = (ev) => this._onWsMessage(ev.data);
        ws.onerror = () => { if (!this._connected) this._fail('websocket_error', 'WebSocket 연결 오류'); };
        ws.onclose = () => this._onWsClose();
      } catch (e) {
        this._fail('websocket_error', String(e?.message || e));
      }
    });
    return this._connectPromise;
  }

  disconnect() {
    this._closedByUser = true;
    this.state = 'disconnected';
    try { this.ws?.close(); } catch {}
    this._status('disconnected');
  }

  _fail(code, message) {
    if (this.state === 'error') return;
    this.state = 'error';
    this.lastError = { code, message };
    if (this._connectReject) {
      const err = Object.assign(new Error(message || code), { code });
      const rej = this._connectReject;
      this._connectReject = null;
      this._connectResolve = null;
      rej(err);
    }
    this._status('error', { code, message });
    try { this.ws?.close(); } catch {}
  }

  _onWsClose() {
    if (this.state === 'error') return;
    if (this.state === 'disconnected') return;
    this.state = 'disconnected';
    if (!this._connected && this._connectReject) {
      const rej = this._connectReject;
      this._connectReject = null;
      this._connectResolve = null;
      rej(Object.assign(new Error('disconnected_before_connect'), { code: 'disconnected' }));
    }
    this._status('disconnected');
  }

  _onWsMessage(data) {
    if (typeof data === 'string') { this._onTextMessage(data); return; }
    if (data instanceof ArrayBuffer) { this._push(new Uint8Array(data)); return; }
    if (ArrayBuffer.isView(data)) { this._push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)); return; }
    if (data && typeof data.arrayBuffer === 'function') {
      data.arrayBuffer().then((ab) => this._push(new Uint8Array(ab))).catch(() => {});
    }
  }

  _onTextMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'proxy_error') {
      this._fail(msg.code || 'proxy_error', msg.message || '');
    } else if (msg.type === 'proxy_state') {
      this._event({ type: 'proxy_state', viewOnly: Boolean(msg.viewOnly) });
    } else if (msg.type === 'proxy_closed') {
      this._event({ type: 'proxy_closed' });
    }
  }

  _rawSend(bytes) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(bytes); return true; } catch { return false; }
  }

  _sendText(obj) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  sendKey(down, keysym) {
    if (this.viewOnly || this._phase !== 'normal') return false;
    return this._rawSend(keyEventBytes(down, keysym));
  }

  sendPointer(buttonMask, x, y) {
    if (this.viewOnly || this._phase !== 'normal') return false;
    return this._rawSend(pointerEventBytes(buttonMask, x, y));
  }

  sendCutText(text) {
    if (this.viewOnly || this._phase !== 'normal') return false;
    return this._rawSend(clientCutTextBytes(text));
  }

  requestUpdate(incremental = true) {
    if (this._phase !== 'normal' || !this.width || !this.height) return false;
    const now = Date.now();
    let inc = Boolean(incremental);
    // A periodic full (non-incremental) request avoids stale areas when an
    // incremental update was missed or after a server-side redraw.
    if (inc && this._lastFullAt && now - this._lastFullAt >= FULL_REFRESH_INTERVAL_MS) inc = false;
    if (!inc) this._lastFullAt = now;
    return this._rawSend(buildFramebufferUpdateRequest({ incremental: inc, width: this.width, height: this.height }));
  }

  setViewOnly(next) {
    const v = Boolean(next);
    const changed = v !== this.viewOnly;
    this.viewOnly = v;
    // Always sync the proxy's authoritative view-only state with the browser guard.
    this._sendText({ type: 'view_only', viewOnly: v });
    if (changed) this._event({ type: 'viewonly', viewOnly: v });
    return this.viewOnly;
  }

  _push(chunk) {
    if (chunk.length === 0) return;
    if (this._buf.length === 0) {
      this._buf = chunk;
    } else {
      const merged = new Uint8Array(this._buf.length + chunk.length);
      merged.set(this._buf, 0);
      merged.set(chunk, this._buf.length);
      this._buf = merged;
    }
    this._process();
  }

  _process() {
    let guard = 0;
    for (;;) {
      if (guard > 100000) return;
      guard += 1;
      const progressed = this._step();
      if (!progressed) return;
      if (this.state === 'error' || this.state === 'disconnected') return;
    }
  }

  _step() {
    switch (this._phase) {
      case 'version': return this._stepVersion();
      case 'security': return this._stepSecurity();
      case 'security_result': return this._stepSecurityResult();
      case 'server_init': return this._stepServerInit();
      case 'normal': return this._stepNormal();
      default: return false;
    }
  }

  _stepVersion() {
    if (this._buf.length < 12) return false;
    const line = new TextDecoder('latin1').decode(this._buf.subarray(0, 12));
    const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(line);
    if (!m) { this._fail('bad_server_version', `invalid RFB banner: ${line}`); return false; }
    const major = Number(m[1]);
    const minor = Number(m[2]);
    this._buf = this._buf.subarray(12);
    if (major > 3 || (major === 3 && minor >= 8)) {
      this._version = '003.008';
    } else if (major === 3 && minor >= 7) {
      this._version = '003.007';
    } else {
      this._version = '003.003';
    }
    this._rawSend(new TextEncoder().encode(`RFB ${this._version}\n`));
    this._phase = 'security';
    return true;
  }

  _stepSecurity() {
    if (this._version === '003.003') {
      if (this._buf.length < 4) return false;
      const dv = new DataView(this._buf.buffer, this._buf.byteOffset, 4);
      const secType = dv.getUint32(0, false);
      this._buf = this._buf.subarray(4);
      if (secType === 1) {
        this._rawSend(new Uint8Array([1])); // ClientInit shared=1
        this._phase = 'server_init';
        return true;
      }
      if (secType === 2) { this._fail('password_required', 'VNC authentication must be handled by the KeyHelm proxy'); return false; }
      this._fail('auth_failed', `unsupported security type ${secType}`);
      return false;
    }
    if (this._buf.length < 1) return false;
    const count = this._buf[0];
    if (count === 0) {
      if (this._buf.length < 5) return false;
      const dv = new DataView(this._buf.buffer, this._buf.byteOffset, 5);
      const len = dv.getUint32(1, false);
      if (this._buf.length < 5 + len) return false;
      const reason = new TextDecoder().decode(this._buf.subarray(5, 5 + len));
      this._fail('server_refused', reason || 'server refused connection');
      return false;
    }
    if (this._buf.length < 1 + count) return false;
    const types = [...this._buf.subarray(1, 1 + count)];
    this._buf = this._buf.subarray(1 + count);
    if (!types.includes(1)) {
      this._fail('unsupported_security_types', `server security types: ${types.join(',')}`);
      return false;
    }
    this._rawSend(new Uint8Array([1])); // choose None (proxy authenticates)
    this._phase = 'security_result';
    return true;
  }

  _stepSecurityResult() {
    if (this._buf.length < 4) return false;
    const dv = new DataView(this._buf.buffer, this._buf.byteOffset, 4);
    const result = dv.getUint32(0, false);
    this._buf = this._buf.subarray(4);
    if (result !== 0) { this._fail('authentication_failed', 'security handshake rejected'); return false; }
    this._rawSend(new Uint8Array([1])); // ClientInit shared=1
    this._phase = 'server_init';
    return true;
  }

  _stepServerInit() {
    if (this._buf.length < 24) return false;
    const dv = new DataView(this._buf.buffer, this._buf.byteOffset, 24);
    const width = dv.getUint16(0, false);
    const height = dv.getUint16(2, false);
    const nameLen = dv.getUint32(20, false);
    if (nameLen > 4096) { this._fail('bad_server_init', 'invalid ServerInit name length'); return false; }
    if (this._buf.length < 24 + nameLen) return false;
    const pf = {
      bitsPerPixel: dv.getUint8(4),
      depth: dv.getUint8(5),
      bigEndian: dv.getUint8(6) !== 0,
      trueColour: dv.getUint8(7) !== 0,
      redMax: dv.getUint16(8, false),
      greenMax: dv.getUint16(10, false),
      blueMax: dv.getUint16(12, false),
      redShift: dv.getUint8(14),
      greenShift: dv.getUint8(15),
      blueShift: dv.getUint8(16),
    };
    const name = new TextDecoder().decode(this._buf.subarray(24, 24 + nameLen));
    this._buf = this._buf.subarray(24 + nameLen);
    this.width = width;
    this.height = height;
    this.name = name;
    this.pixelFormat = pf;
    this._phase = 'normal';
    this.state = 'connected';
    this._connected = true;
    try { this.renderer?.resize?.(width, height); } catch {}
    this._rawSend(buildSetPixelFormat(PIXEL_FORMAT_32BPP));
    this._rawSend(buildSetEncodings([RFB_ENCODING.RAW, RFB_ENCODING.COPY_RECT]));
    this.requestUpdate(false);
    this._status('connected');
    if (this._connectResolve) {
      const res = this._connectResolve;
      this._connectResolve = null;
      this._connectReject = null;
      res({ width, height, name });
    }
    return true;
  }

  _stepNormal() {
    const b = this._buf;
    if (b.length < 1) return false;
    const type = b[0];
    if (type === 0) { // FramebufferUpdate
      if (b.length < 4) return false;
      const nRects = (b[2] << 8) | b[3];
      let p = 4;
      const rects = [];
      for (let i = 0; i < nRects; i += 1) {
        if (b.length - p < 12) return false;
        const dv = new DataView(b.buffer, b.byteOffset + p, 12);
        const x = dv.getUint16(0, false);
        const y = dv.getUint16(2, false);
        const w = dv.getUint16(4, false);
        const h = dv.getUint16(6, false);
        const enc = dv.getInt32(8, false);
        p += 12;
        if (enc === RFB_ENCODING.RAW) {
          const size = w * h * 4;
          if (b.length - p < size) return false;
          rects.push({ kind: 'raw', x, y, w, h, raw: b.subarray(p, p + size) });
          p += size;
        } else if (enc === RFB_ENCODING.COPY_RECT) {
          if (b.length - p < 4) return false;
          const dv2 = new DataView(b.buffer, b.byteOffset + p, 4);
          rects.push({ kind: 'copy', x, y, w, h, srcX: dv2.getUint16(0, false), srcY: dv2.getUint16(2, false) });
          p += 4;
        } else if (enc === RFB_ENCODING.DESKTOP_SIZE) {
          rects.push({ kind: 'resize', w, h });
        } else if (enc === RFB_ENCODING.LAST_RECT) {
          rects.push({ kind: 'lastrect' });
          break;
        } else if (enc === RFB_ENCODING.DESKTOP_NAME) {
          if (b.length - p < 4) return false;
          const len = new DataView(b.buffer, b.byteOffset + p, 4).getUint32(0, false);
          if (len > 4096) { this._fail('bad_desktop_name', 'invalid desktop name'); return false; }
          if (b.length - p - 4 < len) return false;
          rects.push({ kind: 'desktopname' });
          p += 4 + len;
        } else {
          this._fail('unsupported_encoding', `unsupported RFB encoding ${enc}`);
          return false;
        }
      }
      this._buf = b.subarray(p);
      this._applyRects(rects);
      this.requestUpdate(true);
      return true;
    }
    if (type === 1) { // SetColourMapEntries
      if (b.length < 4) return false;
      const n = (b[2] << 8) | b[3];
      const total = 4 + n * 6;
      if (b.length < total) return false;
      this._buf = b.subarray(total);
      return true;
    }
    if (type === 2) { // Bell
      this._buf = b.subarray(1);
      this._event({ type: 'bell' });
      return true;
    }
    if (type === 3) { // ServerCutText
      if (b.length < 8) return false;
      const dv = new DataView(b.buffer, b.byteOffset + 4, 4);
      const len = dv.getUint32(0, false);
      if ((len & 0x80000000) !== 0) { this._fail('unsupported_clipboard', 'extended clipboard is not supported'); return false; }
      if (len > 1024 * 1024) { this._fail('bad_clipboard', 'server clipboard too large'); return false; }
      if (b.length < 8 + len) return false;
      const text = new TextDecoder().decode(b.subarray(8, 8 + len));
      this._buf = b.subarray(8 + len);
      this._event({ type: 'clipboard', text });
      return true;
    }
    this._fail('unsupported_server_message', `unsupported RFB server message ${type}`);
    return false;
  }

  _applyRects(rects) {
    for (const r of rects) {
      if (r.kind === 'raw') {
        if (r.w === 0 || r.h === 0) continue;
        const pixels = new Uint8ClampedArray(r.w * r.h * 4);
        pixels.set(r.raw);
        for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
        try { this.renderer?.update?.({ x: r.x, y: r.y, width: r.w, height: r.h, pixels }); } catch {}
      } else if (r.kind === 'copy') {
        try { this.renderer?.copyRect?.({ x: r.x, y: r.y, width: r.w, height: r.h, srcX: r.srcX, srcY: r.srcY }); } catch {}
      } else if (r.kind === 'resize') {
        this.width = r.w;
        this.height = r.h;
        try { this.renderer?.resize?.(r.w, r.h); } catch {}
        this._event({ type: 'resize', width: r.w, height: r.h });
      }
    }
  }
}
