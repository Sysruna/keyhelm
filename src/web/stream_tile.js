// Native chromeless AgentStreamClient for KeyHelm unified remote console.
// Zero external dependencies. Renders directly inside a tile without nested iframes:
// - HTTP/LAN: tries WebRTC WHEP H.264 first, falls back to double-buffered snapshot.
// - HTTPS portal: double-buffered sequential frame loader over SSO-gated relay.
// - Supports viewOnly <-> control lease lifecycle, Korean/CJK IME, touch trackpad mode,
//   CSS rotation (0/90/180/270) with inverse pointer mapping, and quick-tool actions.

const MAC_KEY_CODES = {
  KeyA: 0, KeyS: 1, KeyD: 2, KeyF: 3, KeyH: 4, KeyG: 5, KeyZ: 6, KeyX: 7, KeyC: 8, KeyV: 9, KeyB: 11,
  KeyQ: 12, KeyW: 13, KeyE: 14, KeyR: 15, KeyY: 16, KeyT: 17, Digit1: 18, Digit2: 19, Digit3: 20, Digit4: 21,
  Digit6: 22, Digit5: 23, Equal: 24, Digit9: 25, Digit7: 26, Minus: 27, Digit8: 28, Digit0: 29,
  BracketRight: 30, KeyO: 31, KeyU: 32, BracketLeft: 33, KeyI: 34, KeyP: 35, Enter: 36, KeyL: 37, KeyJ: 38,
  Quote: 39, KeyK: 40, Semicolon: 41, Backslash: 42, Comma: 43, Slash: 44, KeyN: 45, KeyM: 46, Period: 47,
  Tab: 48, Space: 49, Backquote: 50, Backspace: 51, Escape: 53, MetaRight: 54, MetaLeft: 55,
  ShiftLeft: 56, CapsLock: 57, AltLeft: 58, ControlLeft: 59, ShiftRight: 60, AltRight: 61, ControlRight: 62,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111,
  Delete: 117, Home: 115, End: 119, PageUp: 116, PageDown: 121,
  ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
};

const MAC_KEY_BY_KEY = {
  Enter: 36, Backspace: 51, Tab: 48, Escape: 53, Delete: 117,
  Home: 115, End: 119, PageUp: 116, PageDown: 121,
  ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
  ' ': 49,
};
const IME_SENTINEL = ' ';

function isMacHost(host) {
  return (host?.os || '').toLowerCase().includes('mac') || (host?.nodeId || '').startsWith('m1');
}

export class AgentStreamClient {
  constructor({ base = '', host, container, viewOnly = true, rotation = 0, onStatus = () => {}, onEvent = () => {}, onZoomChange = () => {} }) {
    this.base = String(base || '').replace(/\/+$/, '');
    this.host = host;
    this.nodeId = host.nodeId;
    this.container = container;
    this.viewOnly = Boolean(viewOnly);
    this.rotation = ((Number(rotation) || 0) % 360 + 360) % 360;
    this.onStatus = onStatus;
    this.onEvent = onEvent;
    this.onZoomChange = onZoomChange;
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.actorId = `tile-${this.nodeId}-${Math.random().toString(36).slice(2, 7)}`;

    this.ticket = null;
    this.ticketExpiresAt = 0;
    this.fencingToken = 0;
    this.controlling = false;
    this.closed = false;
    this.activeTransport = 'idle';
    this._gen = 0;
    this.snapTimer = null;
    this.renewTimer = null;
    this.pc = null;
    this.whepResourceUrl = null;
    this.inputWs = null;
    this.mediaW = 0;
    this.mediaH = 0;
    this.isComposing = false;
    this.lastMove = 0;
    this.vCur = { x: 0.5, y: 0.5 };
    this.dragLock = false;
    this.touchState = null;
    this.lastTapAt = 0;
    this.isCoarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
    this.inputMode = (() => {
      try {
        const s = localStorage.getItem('kh_input_mode');
        if (s === 'mouse' || s === 'touch') return s;
      } catch {}
      return this.isCoarse ? 'touch' : 'mouse';
    })();

    this._buildDom();
    this._bindEvents();
  }

  _buildDom() {
    this.container.innerHTML = '';
    this.root = document.createElement('div');
    this.root.className = 'agent-stage';

    this.mediaWrap = document.createElement('div');
    this.mediaWrap.className = 'agent-media-wrap';

    this.video = document.createElement('video');
    this.video.autoplay = true;
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.className = 'agent-video';

    this.snap = document.createElement('img');
    this.snap.className = 'agent-snap';
    this.snap.alt = this.host.label || this.nodeId;
    this.snap.draggable = false;

    this.mediaWrap.append(this.video, this.snap);

    this.ime = document.createElement('textarea');
    this.ime.className = 'agent-ime';
    this.ime.setAttribute('autocapitalize', 'off');
    this.ime.setAttribute('autocomplete', 'off');
    this.ime.setAttribute('autocorrect', 'off');
    this.ime.setAttribute('spellcheck', 'false');
    if (this.isCoarse) this.ime.setAttribute('inputmode', 'none');
    this.ime.value = IME_SENTINEL;
    this.ime.setAttribute('aria-label', `${this.host.label || this.nodeId} 원격 입력`);

    this.vCursor = document.createElement('div');
    this.vCursor.className = 'agent-vcursor';

    this.banner = document.createElement('div');
    this.banner.className = 'agent-banner';
    this.banner.hidden = true;

    this.root.append(this.mediaWrap, this.ime, this.vCursor, this.banner);
    this.container.appendChild(this.root);

    this.resizeObs = new ResizeObserver(() => {
      this._applyRotationTransform();
      this._placeVirtualCursor();
    });
    this.resizeObs.observe(this.root);
    this.video.addEventListener('loadedmetadata', () => {
      if (this.video.videoWidth && this.video.videoHeight) {
        this._reportSize(this.video.videoWidth, this.video.videoHeight);
      }
    });
  }

  _showBanner(msg, isAmber = false) {
    if (!msg) {
      this.banner.hidden = true;
      this.banner.textContent = '';
      return;
    }
    this.banner.hidden = false;
    this.banner.textContent = msg;
    this.banner.classList.toggle('amber', Boolean(isAmber));
    clearTimeout(this._bannerTimer);
    this._bannerTimer = setTimeout(() => { this.banner.hidden = true; }, 3500);
  }

  _reportSize(w, h) {
    if (!w || !h) return;
    const changed = w !== this.mediaW || h !== this.mediaH;
    this.mediaW = w;
    this.mediaH = h;
    if (changed) {
      this._applyRotationTransform();
      this.onStatus({ state: 'connected', width: w, height: h });
      this.onEvent({ type: 'resize', width: w, height: h });
    }
  }

  setRotation(deg) {
    this.rotation = ((Number(deg) || 0) % 360 + 360) % 360;
    this._applyRotationTransform();
    this._placeVirtualCursor();
  }

  _clampPan() {
    const bw = this.root.clientWidth || 1;
    const bh = this.root.clientHeight || 1;
    if (this.zoom <= 1.01) { this.panX = 0; this.panY = 0; return; }
    const maxX = Math.max(0, (bw * (this.zoom - 1)) / 2);
    const maxY = Math.max(0, (bh * (this.zoom - 1)) / 2);
    this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
    this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
  }

  getZoom() { return this.zoom; }

  setZoom(nextZoom, panX, panY) {
    const z = Math.max(1, Math.min(4, Number(nextZoom) || 1));
    this.zoom = z < 1.03 ? 1 : z;
    if (typeof panX === 'number') this.panX = panX;
    if (typeof panY === 'number') this.panY = panY;
    this._clampPan();
    this._applyRotationTransform();
    this._placeVirtualCursor();
    this.onZoomChange(this.zoom);
  }

  cycleZoom() {
    const next = this.zoom < 1.5 ? 2 : (this.zoom < 2.5 ? 3 : 1);
    this.setZoom(next, 0, 0);
    return this.zoom;
  }

  _applyRotationTransform() {
    const bw = this.root.clientWidth || 1;
    const bh = this.root.clientHeight || 1;
    this._clampPan();
    const t = `translate(calc(-50% + ${this.panX.toFixed(1)}px), calc(-50% + ${this.panY.toFixed(1)}px)) scale(${this.zoom.toFixed(3)})`;
    if (this.rotation === 90 || this.rotation === 270) {
      this.mediaWrap.style.width = `${bh}px`;
      this.mediaWrap.style.height = `${bw}px`;
      this.mediaWrap.style.transform = `${t} rotate(${this.rotation}deg)`;
    } else if (this.rotation === 180) {
      this.mediaWrap.style.width = '100%';
      this.mediaWrap.style.height = '100%';
      this.mediaWrap.style.transform = `${t} rotate(180deg)`;
    } else {
      this.mediaWrap.style.width = '100%';
      this.mediaWrap.style.height = '100%';
      this.mediaWrap.style.transform = t;
    }
  }

  _effectiveMode(host) {
    if (location.protocol === 'https:') return host?.relayAvailable ? 'relay' : 'snapshot';
    if (host?.whepUrl) return 'webrtc';
    if (host?.snapshotUrl) return 'snapshot';
    return 'relay';
  }

  async _api(path, opts = {}) {
    const r = await fetch(`${this.base}${path}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const d = await r.json().catch(() => ({}));
    return { status: r.status, data: d };
  }

  _stopMedia() {
    this._gen += 1;
    if (this.snapTimer) { clearTimeout(this.snapTimer); this.snapTimer = null; }
    if (this.pc) { try { this.pc.close(); } catch {} this.pc = null; }
    if (this.whepResourceUrl) {
      fetch(this.whepResourceUrl, { method: 'DELETE' }).catch(() => {});
      this.whepResourceUrl = null;
    }
    this.video.srcObject = null;
  }

  _closeInputWs() {
    if (this.inputWs) { try { this.inputWs.close(); } catch {} this.inputWs = null; }
  }

  _openInputWs(host, tk) {
    this._closeInputWs();
    if (location.protocol === 'https:' || !host.inputWsUrl) return;
    const sep = host.inputWsUrl.includes('?') ? '&' : '?';
    try {
      const ws = new WebSocket(`${host.inputWsUrl}${sep}ticket=${encodeURIComponent(tk)}&fencingToken=${this.fencingToken}`);
      ws.onmessage = (ev) => {
        try {
          const d = JSON.parse(ev.data);
          if (!d.ok && d.error === 'accessibility_not_trusted') {
            this._showBanner(this.host?.accessibilityHint || '접근성 권한(Accessibility) 허용 필요', true);
          } else if (!d.ok && (d.error === 'stale_fencing_token' || d.error === 'human_takeover_active')) {
            this._showBanner(`입력 차단: ${d.error}`, true);
          }
        } catch {}
      };
      ws.onclose = () => { if (this.inputWs === ws) this.inputWs = null; };
      this.inputWs = ws;
    } catch {}
  }

  _startFramePolling(host, tk, isRelay) {
    this._stopMedia();
    this.activeTransport = isRelay ? 'relay' : 'snapshot';
    this.video.style.display = 'none';
    this.snap.style.display = 'block';
    const urlBase = isRelay
      ? `${this.base}/api/streams/${encodeURIComponent(host.nodeId)}/frame.jpg`
      : (host.snapshotUrl || `${this.base}/api/streams/${encodeURIComponent(host.nodeId)}/frame.jpg`);
    const myGen = (this._gen += 1);
    let inFlight = false;
    const pump = () => {
      if (this.closed || myGen !== this._gen || inFlight) return;
      inFlight = true;
      const t0 = performance.now();
      const pre = new Image();
      const sep = urlBase.includes('?') ? '&' : '?';
      const curTk = this.ticket || tk;
      pre.onload = () => {
        inFlight = false;
        if (this.closed || myGen !== this._gen) return;
        this.snap.src = pre.src;
        if (pre.naturalWidth && pre.naturalHeight) {
          this._reportSize(pre.naturalWidth, pre.naturalHeight);
        }
        const elapsed = performance.now() - t0;
        const delay = Math.max(isRelay ? 140 : 100, Math.min(420, (isRelay ? 220 : 180) - elapsed));
        this.snapTimer = setTimeout(pump, delay);
      };
      pre.onerror = () => {
        inFlight = false;
        if (this.closed || myGen !== this._gen) return;
        this.snapTimer = setTimeout(pump, 750);
      };
      pre.src = `${urlBase}${sep}ticket=${encodeURIComponent(curTk)}&_=${Date.now()}`;
    };
    pump();
  }

  async _startWebRtc(host, tk) {
    this._stopMedia();
    this.activeTransport = 'webrtc';
    this.snap.style.display = 'none';
    this.video.style.display = 'block';
    if (!host.whepUrl) {
      this._startFramePolling(host, tk, Boolean(host.relayAvailable));
      return;
    }
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      this.pc = pc;
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.ontrack = (ev) => {
        this.video.srcObject = (ev.streams && ev.streams[0]) ? ev.streams[0] : new MediaStream([ev.track]);
      };
      pc.onconnectionstatechange = () => {
        if (this.pc !== pc || this.closed) return;
        if (pc.connectionState === 'failed') {
          this._startFramePolling(host, tk, Boolean(host.relayAvailable));
        }
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') return resolve();
        const t = setTimeout(resolve, 1800);
        pc.addEventListener('icegatheringstatechange', () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
        });
      });
      if (this.closed || this.pc !== pc) return;
      const sep = host.whepUrl.includes('?') ? '&' : '?';
      const resp = await fetch(`${host.whepUrl}${sep}ticket=${encodeURIComponent(tk)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });
      if (!resp.ok) throw new Error(`WHEP HTTP ${resp.status}`);
      const loc = resp.headers.get('Location');
      if (loc) this.whepResourceUrl = new URL(loc, host.whepUrl).toString();
      const answerSdp = await resp.text();
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch {
      if (!this.closed) this._startFramePolling(host, tk, Boolean(host.relayAvailable));
    }
  }

  async _issueAndConnect(role) {
    if (this.closed) return;
    this.onStatus({ state: 'connecting', width: this.mediaW, height: this.mediaH });
    const { status, data } = await this._api('/api/streams/tickets', {
      method: 'POST',
      body: JSON.stringify({ nodeId: this.nodeId, actorId: this.actorId, role, ttlMs: 120_000 }),
    });
    if (this.closed) return;
    if (status !== 200 || !data.ok) {
      this.onStatus({ state: 'error', code: data.error || `HTTP_${status}`, message: data.error || `티켓 발급 실패 (${status})` });
      return;
    }
    this.host = { ...this.host, ...data.host };
    this.ticket = data.ticket;
    this.ticketExpiresAt = data.expiresAt;
    this.fencingToken = data.claims?.fencingToken || 0;
    this.controlling = role === 'human' || role === 'controller';

    const m = this._effectiveMode(data.host);
    if (m === 'webrtc') await this._startWebRtc(data.host, this.ticket);
    else if (m === 'relay') this._startFramePolling(data.host, this.ticket, true);
    else this._startFramePolling(data.host, this.ticket, false);

    if (this.controlling) {
      this._openInputWs(data.host, this.ticket);
      this.onEvent({ type: 'control_state', controlling: true });
    } else {
      this._closeInputWs();
      this.onEvent({ type: 'control_state', controlling: false });
    }
    this._placeVirtualCursor();

    if (this.mediaW && this.mediaH) {
      this.onStatus({ state: 'connected', width: this.mediaW, height: this.mediaH });
    }

    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = setInterval(() => {
      if (this.closed) return;
      if (Date.now() > this.ticketExpiresAt - 25_000) {
        this._issueAndConnect(this.controlling ? 'human' : 'viewer').catch(() => {});
      }
      if (this.controlling) {
        this._api('/api/leases/heartbeat', {
          method: 'POST',
          body: JSON.stringify({ nodeId: this.nodeId, actorId: this.actorId, fencingToken: this.fencingToken, ttlMs: 30_000 }),
        }).catch(() => {});
      }
    }, 10_000);
  }

  connect() {
    return this._issueAndConnect(this.viewOnly ? 'viewer' : 'human').catch((e) => {
      if (!this.closed) this.onStatus({ state: 'error', code: 'connect_error', message: e?.message || '연결 실패' });
    });
  }

  async setViewOnly(next) {
    const v = Boolean(next);
    if (v === this.viewOnly) return;
    this.viewOnly = v;
    if (v && this.controlling) {
      await this.sendInput({ cmd: 'panic_release' }).catch(() => {});
      await this._api('/api/leases/release', {
        method: 'POST',
        body: JSON.stringify({ nodeId: this.nodeId, actorId: this.actorId }),
      }).catch(() => {});
      this._closeInputWs();
      this.controlling = false;
      this.dragLock = false;
      this._placeVirtualCursor();
      await this._issueAndConnect('viewer');
      return;
    }
    await this._issueAndConnect(v ? 'viewer' : 'human');
    if (!v && !this.isCoarse) {
      try { this.ime.focus({ preventScroll: true }); } catch {}
    }
  }

  async sendInput(payload) {
    if (!this.controlling || !this.ticket || this.closed) return null;
    if (this.inputWs && this.inputWs.readyState === 1) {
      this.inputWs.send(JSON.stringify({ ...payload, fencingToken: this.fencingToken }));
      return { ok: true };
    }
    const r = await this._api(`/api/streams/${encodeURIComponent(this.nodeId)}/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.ticket}` },
      body: JSON.stringify({ ...payload, fencingToken: this.fencingToken }),
    });
    if (r.status === 403 && (r.data?.error === 'human_takeover_active' || r.data?.error === 'stale_fencing_token')) {
      this._showBanner(`입력 차단: ${r.data.error}`, true);
    } else if (r.data?.error === 'accessibility_not_trusted') {
      this._showBanner(this.host?.accessibilityHint || '보기 전용: 접근성 권한 필요', true);
    }
    return r.data;
  }

  _normalizedCoords(ev) {
    const bw = this.root.clientWidth || 1;
    const bh = this.root.clientHeight || 1;
    const rr = this.root.getBoundingClientRect();
    const cx = (ev.clientX - rr.left - bw / 2 - this.panX) / Math.max(0.01, this.zoom);
    const cy = (ev.clientY - rr.top - bh / 2 - this.panY) / Math.max(0.01, this.zoom);
    // Inverse-rotate pointer into mediaWrap local coordinates
    let ux, uy, wrapW, wrapH;
    if (this.rotation === 90) {
      ux = cy; uy = -cx; wrapW = bh; wrapH = bw;
    } else if (this.rotation === 270) {
      ux = -cy; uy = cx; wrapW = bh; wrapH = bw;
    } else if (this.rotation === 180) {
      ux = -cx; uy = -cy; wrapW = bw; wrapH = bh;
    } else {
      ux = cx; uy = cy; wrapW = bw; wrapH = bh;
    }
    const lx = ux + wrapW / 2;
    const ly = uy + wrapH / 2;
    const mw = this.mediaW || wrapW;
    const mh = this.mediaH || wrapH;
    const mr = mw / Math.max(1, mh);
    const br = wrapW / Math.max(1, wrapH);
    let rw = wrapW, rh = wrapH, ox = 0, oy = 0;
    if (mr > br) { rh = wrapW / mr; oy = (wrapH - rh) / 2; }
    else { rw = wrapH * mr; ox = (wrapW - rw) / 2; }
    return {
      x: Math.max(0, Math.min(1, (lx - ox) / Math.max(1, rw))),
      y: Math.max(0, Math.min(1, (ly - oy) / Math.max(1, rh))),
    };
  }

  _placeVirtualCursor() {
    if (this.inputMode !== 'touch' || !this.controlling) {
      this.vCursor.style.display = 'none';
      return;
    }
    const bw = this.root.clientWidth || 1;
    const bh = this.root.clientHeight || 1;
    const isSwapped = this.rotation === 90 || this.rotation === 270;
    const wrapW = isSwapped ? bh : bw;
    const wrapH = isSwapped ? bw : bh;
    const mw = this.mediaW || wrapW;
    const mh = this.mediaH || wrapH;
    const mr = mw / Math.max(1, mh);
    const br = wrapW / Math.max(1, wrapH);
    let rw = wrapW, rh = wrapH, ox = 0, oy = 0;
    if (mr > br) { rh = wrapW / mr; oy = (wrapH - rh) / 2; }
    else { rw = wrapH * mr; ox = (wrapW - rw) / 2; }
    const ux = (ox + this.vCur.x * rw) - wrapW / 2;
    const uy = (oy + this.vCur.y * rh) - wrapH / 2;
    let dx, dy;
    if (this.rotation === 90) { dx = -uy; dy = ux; }
    else if (this.rotation === 270) { dx = uy; dy = -ux; }
    else if (this.rotation === 180) { dx = -ux; dy = -uy; }
    else { dx = ux; dy = uy; }
    this.vCursor.style.display = 'block';
    this.vCursor.classList.toggle('drag', this.dragLock);
    this.vCursor.style.left = `${bw / 2 + this.panX + dx * this.zoom}px`;
    this.vCursor.style.top = `${bh / 2 + this.panY + dy * this.zoom}px`;
  }

  _resetImeSentinel() {
    this.ime.value = IME_SENTINEL;
    try { this.ime.setSelectionRange(1, 1); } catch {}
  }

  _sendTextWithNewlines(text) {
    const parts = String(text || '').split(/\r?\n/);
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i]) this.sendInput({ cmd: 'type', text: parts[i] });
      if (i < parts.length - 1) this.sendKeyTap(MAC_KEY_CODES.Enter, 'Enter');
    }
  }

  setNativeKeyboard(enabled) {
    if (enabled) {
      this.isComposing = false;
      this._resetImeSentinel();
      this.ime.setAttribute('inputmode', 'text');
      try { this.ime.focus({ preventScroll: true }); } catch { try { this.ime.focus(); } catch {} }
      try { this.ime.setSelectionRange(1, 1); } catch {}
    } else {
      this.isComposing = false;
      if (this.isCoarse) this.ime.setAttribute('inputmode', 'none');
      try { this.ime.blur(); } catch {}
    }
  }

  toggleInputMode() {
    this.inputMode = this.inputMode === 'touch' ? 'mouse' : 'touch';
    try { localStorage.setItem('kh_input_mode', this.inputMode); } catch {}
    if (this.inputMode !== 'touch' && this.dragLock) {
      this.dragLock = false;
      this.sendInput({ cmd: 'up', x: this.vCur.x, y: this.vCur.y, button: 'left' });
    }
    this._placeVirtualCursor();
    if (!this.isCoarse) {
      try { this.ime.focus({ preventScroll: true }); } catch {}
    }
    return this.inputMode;
  }

  async triggerHanEng() {
    if (isMacHost(this.host)) return this.sendInput({ cmd: 'combo', mods: ['ctrl'], code: 49, key: 'haneng' });
    return this.sendInput({ cmd: 'key', key: 'Hangul', codeName: 'HangulMode', down: true });
  }

  async pasteFromClipboard() {
    if (!this.controlling) return this._showBanner('먼저 제어 가능 모드로 전환하세요', true);
    try {
      const text = await navigator.clipboard.readText();
      if (text) await this.sendInput({ cmd: 'type', text });
    } catch {
      this._showBanner('브라우저 클립보드 권한 필요 — 텍스트 입력창을 사용하세요', true);
    }
  }

  async copyRemoteClipboard() {
    if (!this.controlling || !this.ticket) return this._showBanner('먼저 제어 가능 모드로 전환하세요', true);
    const res = await this._api(`/api/streams/${encodeURIComponent(this.nodeId)}/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.ticket}` },
      body: JSON.stringify({ cmd: 'clipboard_get', fencingToken: this.fencingToken }),
    });
    if (res.data?.ok && res.data.text !== undefined) {
      try {
        await navigator.clipboard.writeText(res.data.text);
        this._showBanner(`클립보드 복사됨 (${res.data.text.length}자)`);
      } catch {
        this._showBanner(`복사 내용: ${res.data.text.slice(0, 40)}`);
      }
    }
  }

  async sendCombo(name) {
    const mod = isMacHost(this.host) ? 'cmd' : 'ctrl';
    if (name === 'copy') return this.sendInput({ cmd: 'combo', mods: [mod], code: 8, key: 'c' });
    if (name === 'paste') return this.sendInput({ cmd: 'combo', mods: [mod], code: 9, key: 'v' });
    if (name === 'undo') return this.sendInput({ cmd: 'combo', mods: [mod], code: 6, key: 'z' });
    if (name === 'alttab') return this.sendInput({ cmd: 'combo', mods: [isMacHost(this.host) ? 'cmd' : 'alt'], code: 48, key: 'Tab' });
    return null;
  }

  async sendKeyTap(code, key) {
    await this.sendInput({ cmd: 'key', code, key, down: true });
    return this.sendInput({ cmd: 'key', code, key, down: false });
  }

  sendText(text) {
    if (!text) return null;
    if (!this.controlling) {
      this._showBanner('먼저 제어 가능 모드로 전환하세요', true);
      return null;
    }
    return this.sendInput({ cmd: 'type', text });
  }

  async panicStop() {
    await this.sendInput({ cmd: 'panic_release' }).catch(() => {});
    await this._api(`/api/streams/${encodeURIComponent(this.nodeId)}/takeover`, {
      method: 'POST',
      body: JSON.stringify({ actorId: this.actorId, action: 'panic_stop' }),
    }).catch(() => {});
    this._showBanner('에이전트 중지 / 모든 입력 해제 요청됨', true);
  }

  _bindEvents() {
    const mouseBtnName = (b) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left');
    this.ime.addEventListener('pointermove', (ev) => {
      if (!this.controlling || (this.inputMode === 'touch' && ev.pointerType === 'touch')) return;
      const now = performance.now();
      if (now - this.lastMove < 25) return;
      this.lastMove = now;
      const p = this._normalizedCoords(ev);
      this.vCur = p;
      this.sendInput({ cmd: 'move', x: p.x, y: p.y });
    });
    this.ime.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType !== 'touch' && !this.isCoarse) {
        try { this.ime.focus({ preventScroll: true }); } catch {}
      }
      if (!this.controlling) {
        this._showBanner('읽기 전용 모드 — 상단 👁️ 버튼을 눌러 제어 가능으로 전환하세요', true);
        return;
      }
      if (this.inputMode === 'touch' && ev.pointerType === 'touch') return;
      const p = this._normalizedCoords(ev);
      this.vCur = p;
      this.sendInput({ cmd: 'down', x: p.x, y: p.y, button: mouseBtnName(ev.button) });
    });
    this.ime.addEventListener('pointerup', (ev) => {
      if (!this.controlling || (this.inputMode === 'touch' && ev.pointerType === 'touch')) return;
      const p = this._normalizedCoords(ev);
      this.vCur = p;
      this.sendInput({ cmd: 'up', x: p.x, y: p.y, button: mouseBtnName(ev.button) });
    });
    this.ime.addEventListener('dblclick', (ev) => {
      if (!this.controlling || (this.inputMode === 'touch' && ev.pointerType === 'touch')) return;
      const p = this._normalizedCoords(ev);
      this.sendInput({ cmd: 'click', x: p.x, y: p.y, button: 'left', clicks: 2 });
    });
    this.ime.addEventListener('contextmenu', (ev) => { if (this.controlling) ev.preventDefault(); });
    this.ime.addEventListener('wheel', (ev) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.2 : 1 / 1.2;
        this.setZoom(this.zoom * factor);
        return;
      }
      if (!this.controlling) return;
      ev.preventDefault();
      this.sendInput({ cmd: 'wheel', dx: -Math.round(ev.deltaX), dy: -Math.round(ev.deltaY) });
    }, { passive: false });

    // Touch trackpad + in-app pinch-to-zoom/pan (works in BOTH view-only and control mode)
    this.ime.addEventListener('touchstart', (ev) => {
      const t0 = ev.touches[0];
      if (ev.touches.length === 2) {
        const t1 = ev.touches[1];
        const mx = (t0.clientX + t1.clientX) / 2;
        const my = (t0.clientY + t1.clientY) / 2;
        const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
        if (this.touchState?.lpTimer) clearTimeout(this.touchState.lpTimer);
        if (this.controlling && this.inputMode === 'touch') ev.preventDefault();
        this.touchState = {
          count: 2, sx: mx, sy: my, lx: mx, ly: my,
          startDist: dist, startZoom: this.zoom, startPanX: this.panX, startPanY: this.panY,
          pinching: this.zoom > 1.02, moved: false, longPressed: false, lpTimer: null, startAt: Date.now(),
        };
        return;
      }
      if (!this.controlling && this.zoom > 1.02 && ev.touches.length === 1) {
        ev.preventDefault();
        this.touchState = { count: 1, panning: true, sx: t0.clientX, sy: t0.clientY, startPanX: this.panX, startPanY: this.panY, moved: true, lpTimer: null, startAt: Date.now() };
        return;
      }
      if (this.inputMode !== 'touch' || !this.controlling) return;
      ev.preventDefault();
      if (ev.touches.length === 1) {
        const lpTimer = setTimeout(() => {
          if (this.touchState && !this.touchState.moved && this.touchState.count === 1) {
            this.touchState.longPressed = true;
            this.sendInput({ cmd: 'click', x: this.vCur.x, y: this.vCur.y, button: 'right', clicks: 1 });
            navigator.vibrate?.(25);
          }
        }, 500);
        this.touchState = { count: 1, sx: t0.clientX, sy: t0.clientY, lx: t0.clientX, ly: t0.clientY, moved: false, longPressed: false, lpTimer, startAt: Date.now() };
      }
    }, { passive: false });
    this.ime.addEventListener('touchmove', (ev) => {
      if (!this.touchState) return;
      const now = performance.now();
      if (ev.touches.length === 2 && this.touchState.startDist) {
        const t0 = ev.touches[0], t1 = ev.touches[1];
        const mx = (t0.clientX + t1.clientX) / 2, my = (t0.clientY + t1.clientY) / 2;
        const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
        if (!this.touchState.pinching && Math.abs(dist - this.touchState.startDist) > 10) {
          this.touchState.pinching = true;
        }
        if (this.touchState.pinching) {
          ev.preventDefault();
          this.touchState.moved = true;
          const nextZ = this.touchState.startZoom * (dist / this.touchState.startDist);
          this.setZoom(nextZ, this.touchState.startPanX + (mx - this.touchState.sx), this.touchState.startPanY + (my - this.touchState.sy));
          return;
        }
        if (this.inputMode === 'touch' && this.controlling) {
          ev.preventDefault();
          const dx = mx - this.touchState.lx, dy = my - this.touchState.ly;
          if (Math.hypot(mx - this.touchState.sx, my - this.touchState.sy) > 8) this.touchState.moved = true;
          this.touchState.lx = mx; this.touchState.ly = my;
          if (now - this.lastMove >= 35) {
            this.lastMove = now;
            this.sendInput({ cmd: 'wheel', dx: Math.round(dx * 2), dy: Math.round(dy * 2) });
          }
        }
        return;
      }
      if (this.touchState.panning && ev.touches.length === 1) {
        ev.preventDefault();
        const t0 = ev.touches[0];
        this.setZoom(this.zoom, this.touchState.startPanX + (t0.clientX - this.touchState.sx), this.touchState.startPanY + (t0.clientY - this.touchState.sy));
        return;
      }
      if (this.inputMode !== 'touch' || !this.controlling) return;
      ev.preventDefault();
      if (this.touchState.count === 1 && ev.touches.length === 1) {
        const t0 = ev.touches[0];
        const dx = t0.clientX - this.touchState.lx;
        const dy = t0.clientY - this.touchState.ly;
        if (Math.hypot(t0.clientX - this.touchState.sx, t0.clientY - this.touchState.sy) > 6) {
          this.touchState.moved = true;
          if (this.touchState.lpTimer) { clearTimeout(this.touchState.lpTimer); this.touchState.lpTimer = null; }
        }
        this.touchState.lx = t0.clientX; this.touchState.ly = t0.clientY;
        const rect = this.root.getBoundingClientRect();
        this.vCur.x = Math.max(0, Math.min(1, this.vCur.x + (dx * 1.35) / Math.max(1, rect.width * this.zoom)));
        this.vCur.y = Math.max(0, Math.min(1, this.vCur.y + (dy * 1.35) / Math.max(1, rect.height * this.zoom)));
        this._placeVirtualCursor();
        if (now - this.lastMove >= 22) {
          this.lastMove = now;
          this.sendInput({ cmd: 'move', x: this.vCur.x, y: this.vCur.y });
        }
      }
    }, { passive: false });
    this.ime.addEventListener('touchend', (ev) => {
      if (!this.touchState) return;
      if (this.touchState.lpTimer) clearTimeout(this.touchState.lpTimer);
      if (this.inputMode === 'touch' && this.controlling && !this.touchState.pinching && !this.touchState.panning) {
        ev.preventDefault();
        if (!this.touchState.moved && !this.touchState.longPressed) {
          if (this.touchState.count === 2) {
            this.sendInput({ cmd: 'click', x: this.vCur.x, y: this.vCur.y, button: 'right', clicks: 1 });
          } else if (Date.now() - this.touchState.startAt < 380) {
            const now = Date.now();
            const isDbl = now - this.lastTapAt < 320;
            this.lastTapAt = now;
            this.sendInput({ cmd: 'click', x: this.vCur.x, y: this.vCur.y, button: 'left', clicks: isDbl ? 2 : 1 });
          }
        }
      }
      if (ev.touches.length === 0) this.touchState = null;
    }, { passive: false });

    // Korean / CJK IME (with Android/iOS sentinel-space Backspace + Enter + replacement text handling)
    this.ime.addEventListener('focus', () => {
      this.isComposing = false;
      this._resetImeSentinel();
    });
    this.ime.addEventListener('compositionstart', () => { this.isComposing = true; });
    this.ime.addEventListener('compositionend', (ev) => {
      this.isComposing = false;
      const raw = ev.data || (this.ime.value.startsWith(IME_SENTINEL) ? this.ime.value.slice(1) : this.ime.value);
      this._resetImeSentinel();
      if (this.controlling && raw) this._sendTextWithNewlines(raw);
    });
    this.ime.addEventListener('input', (ev) => {
      if (!this.controlling) { if (!this.isComposing) this._resetImeSentinel(); return; }
      const it = ev.inputType || '';
      if (it === 'insertLineBreak' || it === 'insertParagraph') {
        this.isComposing = false;
        this._resetImeSentinel();
        this.sendKeyTap(MAC_KEY_CODES.Enter, 'Enter');
        return;
      }
      if (it === 'deleteContentBackward' || it === 'deleteWordBackward') {
        if (!this.isComposing) {
          this._resetImeSentinel();
          this.sendKeyTap(MAC_KEY_CODES.Backspace, 'Backspace');
        }
        return;
      }
      if (this.isComposing || it === 'insertCompositionText') return;
      if ((it === 'insertText' || it === 'insertReplacementText' || it === 'insertFromPaste' || !it) && ev.data) {
        this._resetImeSentinel();
        this._sendTextWithNewlines(ev.data);
        return;
      }
      const leftover = this.ime.value.startsWith(IME_SENTINEL) ? this.ime.value.slice(1) : this.ime.value;
      if (this.ime.value.length === 0) {
        this._resetImeSentinel();
        this.sendKeyTap(MAC_KEY_CODES.Backspace, 'Backspace');
        return;
      }
      this._resetImeSentinel();
      if (leftover) this._sendTextWithNewlines(leftover);
    });
    this.ime.addEventListener('paste', (ev) => {
      if (!this.controlling) return;
      ev.preventDefault();
      const text = ev.clipboardData?.getData('text/plain') || '';
      if (text) this._sendTextWithNewlines(text);
    });
    this.ime.addEventListener('keydown', (ev) => {
      if (!this.controlling) return;
      if ((ev.key === 'Enter' || ev.key === 'Backspace' || ev.key === 'Tab') && ev.keyCode !== 229) {
        const kcode = MAC_KEY_CODES[ev.code] ?? MAC_KEY_BY_KEY[ev.key];
        if (kcode !== undefined) {
          ev.preventDefault();
          this.isComposing = false;
          this.sendInput({ cmd: 'key', code: kcode, key: ev.key, codeName: ev.code || ev.key, down: true });
          return;
        }
      }
      if (this.isComposing || ev.isComposing || ev.keyCode === 229) return;
      const hasMod = ev.ctrlKey || ev.metaKey || ev.altKey;
      if (!hasMod && ev.key && ev.key.length === 1) return;
      if (ev.key === 'HangulMode' || ev.code === 'Lang1') {
        ev.preventDefault();
        this.triggerHanEng();
        return;
      }
      const code = MAC_KEY_CODES[ev.code] ?? MAC_KEY_BY_KEY[ev.key];
      if (code !== undefined) {
        ev.preventDefault();
        this.sendInput({ cmd: 'key', code, key: ev.key, codeName: ev.code || ev.key, down: true });
      }
    });
    this.ime.addEventListener('keyup', (ev) => {
      if (!this.controlling || this.isComposing || ev.isComposing) return;
      const hasMod = ev.ctrlKey || ev.metaKey || ev.altKey;
      if (!hasMod && ev.key && ev.key.length === 1) return;
      const code = MAC_KEY_CODES[ev.code] ?? MAC_KEY_BY_KEY[ev.key];
      if (code !== undefined) {
        ev.preventDefault();
        this.sendInput({ cmd: 'key', code, key: ev.key, codeName: ev.code || ev.key, down: false });
      }
    });
    this.ime.addEventListener('blur', () => {
      this.isComposing = false;
      this._resetImeSentinel();
      if (this.isCoarse) this.ime.setAttribute('inputmode', 'none');
      if (this.controlling) this.sendInput({ cmd: 'panic_release' }).catch(() => {});
    });
  }

  disconnect() {
    if (this.closed) return;
    if (this.controlling) {
      this.sendInput({ cmd: 'panic_release' }).catch(() => {});
      this._api('/api/leases/release', {
        method: 'POST',
        body: JSON.stringify({ nodeId: this.nodeId, actorId: this.actorId }),
      }).catch(() => {});
    }
    this.closed = true;
    clearTimeout(this._bannerTimer);
    if (this.renewTimer) { clearInterval(this.renewTimer); this.renewTimer = null; }
    try { this.resizeObs?.disconnect(); } catch {}
    this._stopMedia();
    this._closeInputWs();
  }
}
