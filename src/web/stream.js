(() => {
  const qs = new URLSearchParams(location.search);
  if (qs.get('embed') === '1') document.body.classList.add('embed');
  const inferredBase = location.pathname.startsWith('/remote') ? '/remote' : '';
  const apiBase = (qs.get('apiBase') || inferredBase).replace(/\/+$/, '');
  const actorId = qs.get('actorId') || `browser-${Math.random().toString(36).slice(2, 8)}`;

  const el = (id) => document.getElementById(id);
  const hostSelect = el('hostSelect');
  const modeSelect = el('modeSelect');
  const btnMulti = el('btnMulti');
  const btnInputMode = el('btnInputMode');
  const vCursor = el('vCursor');
  const touchBar = el('touchBar');
  const btnConnect = el('btnConnect');
  const btnLease = el('btnLease');
  const btnTakeover = el('btnTakeover');
  const btnRelease = el('btnRelease');
  const btnPanic = el('btnPanic');
  const btnFullscreen = el('btnFullscreen');
  const btnAgentDoc = el('btnAgentDoc');
  const stage = el('stage');
  const multiGrid = el('multiGrid');
  const imeSink = el('imeSink');
  const video = el('video');
  const snap = el('snap');
  const banner = el('banner');
  const clickHint = el('clickHint');
  const hostBadge = el('hostBadge');
  const modeBadge = el('modeBadge');
  const leaseBadge = el('leaseBadge');
  const takeoverBadge = el('takeoverBadge');
  const tccBadge = el('tccBadge');
  const statusText = el('statusText');
  const statsText = el('statsText');
  const typeBar = el('typeBar');
  const typeInput = el('typeInput');
  const agentDrawer = el('agentDrawer');
  const agentSnippet = el('agentSnippet');

  let hosts = [];
  let activeHost = null;
  let ticket = null;
  let ticketExpiresAt = 0;
  let fencingToken = 0;
  let controlling = false;
  let multiMode = false;
  let multiTickets = new Map(); // nodeId -> { ticket, exp }
  let multiTimer = null;
  let pc = null;
  let whepResourceUrl = null;
  let snapTimer = null;
  let inputWs = null;
  let renewTimer = null;
  let isComposing = false;
  let lastMove = 0;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  const btnZoom = el('btnZoom');
  const mDockZoom = el('mDockZoom');
  const clampPan = () => {
    const bw = stage.clientWidth || 1;
    const bh = stage.clientHeight || 1;
    if (zoom <= 1.01) { panX = 0; panY = 0; return; }
    const mx = Math.max(0, (bw * (zoom - 1)) / 2);
    const my = Math.max(0, (bh * (zoom - 1)) / 2);
    panX = Math.max(-mx, Math.min(mx, panX));
    panY = Math.max(-my, Math.min(my, panY));
  };
  const applyZoomTransform = () => {
    clampPan();
    const tr = zoom <= 1.01 ? '' : `translate(${panX.toFixed(1)}px, ${panY.toFixed(1)}px) scale(${zoom.toFixed(3)})`;
    video.style.transform = tr;
    snap.style.transform = tr;
    const lbl = `🔍 ${zoom > 1.02 ? `${zoom.toFixed(1)}×` : '1×'}`;
    if (btnZoom) { btnZoom.textContent = lbl; btnZoom.classList.toggle('active', zoom > 1.02); }
    if (mDockZoom) { mDockZoom.textContent = lbl; mDockZoom.classList.toggle('active', zoom > 1.02); }
    placeVirtualCursor();
  };
  const setZoom = (nz, px, py) => {
    const z = Math.max(1, Math.min(4, Number(nz) || 1));
    zoom = z < 1.03 ? 1 : z;
    if (typeof px === 'number') panX = px;
    if (typeof py === 'number') panY = py;
    applyZoomTransform();
  };
  const cycleZoom = () => setZoom(zoom < 1.5 ? 2 : (zoom < 2.5 ? 3 : 1), 0, 0);
  if (btnZoom) btnZoom.onclick = cycleZoom;
  if (mDockZoom) mDockZoom.onclick = cycleZoom;
  let activeTransport = 'idle';
  const isCoarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
  if (isCoarse && imeSink) imeSink.setAttribute('inputmode', 'none');
  // Mouse vs Touch/Trackpad mode (persisted, auto-selects touch on coarse-pointer mobile)
  let inputMode = (() => {
    try {
      const saved = localStorage.getItem('kh_input_mode');
      if (saved === 'mouse' || saved === 'touch') return saved;
    } catch {}
    return isCoarse ? 'touch' : 'mouse';
  })();
  let vCur = { x: 0.5, y: 0.5 };
  let dragLock = false;
  let touchState = null;
  let lastTapAt = 0;

  const MAC_KEY_CODES = {
    KeyA:0, KeyS:1, KeyD:2, KeyF:3, KeyH:4, KeyG:5, KeyZ:6, KeyX:7, KeyC:8, KeyV:9, KeyB:11,
    KeyQ:12, KeyW:13, KeyE:14, KeyR:15, KeyY:16, KeyT:17, Digit1:18, Digit2:19, Digit3:20, Digit4:21,
    Digit6:22, Digit5:23, Equal:24, Digit9:25, Digit7:26, Minus:27, Digit8:28, Digit0:29,
    BracketRight:30, KeyO:31, KeyU:32, BracketLeft:33, KeyI:34, KeyP:35, Enter:36, KeyL:37, KeyJ:38,
    Quote:39, KeyK:40, Semicolon:41, Backslash:42, Comma:43, Slash:44, KeyN:45, KeyM:46, Period:47,
    Tab:48, Space:49, Backquote:50, Backspace:51, Escape:53, MetaRight:54, MetaLeft:55,
    ShiftLeft:56, CapsLock:57, AltLeft:58, ControlLeft:59, ShiftRight:60, AltRight:61, ControlRight:62,
    F1:122, F2:120, F3:99, F4:118, F5:96, F6:97, F7:98, F8:100, F9:101, F10:109, F11:103, F12:111,
    Delete:117, Home:115, End:119, PageUp:116, PageDown:121,
    ArrowLeft:123, ArrowRight:124, ArrowDown:125, ArrowUp:126,
  };

  function setBanner(msg, amber = false) {
    if (!msg) { banner.className = 'banner'; banner.textContent = ''; return; }
    banner.textContent = msg;
    banner.className = `banner show${amber ? ' amber' : ''}`;
  }

  function setStatus(msg) { statusText.textContent = msg; }

  function effectiveMode(host) {
    const sel = modeSelect.value;
    if (sel !== 'auto') return sel;
    // On HTTPS portal (outside LAN), use relay so Cloudflare/mixed-content never breaks video.
    if (location.protocol === 'https:') return host?.relayAvailable ? 'relay' : 'snapshot';
    if (host?.whepUrl) return 'webrtc';
    if (host?.snapshotUrl) return 'snapshot';
    return 'relay';
  }

  function isMac(host) { return (host?.os || '').toLowerCase().includes('mac') || (host?.nodeId || '').startsWith('m1'); }

  async function api(path, opts = {}) {
    const r = await fetch(`${apiBase}${path}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const d = await r.json().catch(() => ({}));
    return { status: r.status, data: d };
  }

  function updateAgentDoc() {
    const nid = activeHost?.nodeId || 'm1-macbook';
    const base = `${location.origin}${apiBase}`;
    agentSnippet.textContent =
`# 1) 제어 임대 획득 (호스트별 독립)
POST ${base}/api/leases/acquire  {"nodeId":"${nid}","actorId":"agent-1","role":"agent","ttlMs":30000}
# 2) 단기 티켓 발급 (60~300s HMAC-SHA256)
POST ${base}/api/streams/tickets  {"nodeId":"${nid}","actorId":"agent-1","role":"agent"}
# 3) 화면 캡처 / 한글 입력 / 클릭 / 패닉 (Authorization: Bearer <ticket>)
POST ${base}/api/streams/${nid}/action  {"cmd":"capture"}
POST ${base}/api/streams/${nid}/action  {"cmd":"type","text":"안녕하세요"}
POST ${base}/api/streams/${nid}/action  {"cmd":"click","x":0.5,"y":0.5,"button":"left"}
POST ${base}/api/streams/${nid}/action  {"cmd":"panic_release"}`;
  }

  function renderState(h) {
    if (!h) return;
    activeHost = h;
    hostBadge.textContent = `${h.label || h.nodeId} (${h.status})`;
    hostBadge.className = `pill ${h.status === 'online' ? 'ok' : h.status === 'stale' ? 'warn' : 'err'}`;
    const lease = h.lease || {};
    leaseBadge.textContent = `lease: ${lease.state || 'IDLE'}${lease.fencingToken ? ` #${lease.fencingToken}` : ''}`;
    leaseBadge.className = `pill ${lease.state === 'LOCKED_BY_CONTROLLER' ? 'ok' : ''}`;
    const tk = h.takeover || {};
    takeoverBadge.textContent = `state: ${tk.state || 'AGENT'}`;
    takeoverBadge.className = `pill ${tk.state === 'HUMAN' || tk.state === 'COUNTDOWN' ? 'warn' : ''}`;
    stage.classList.toggle('amber', tk.border === 'amber');
    stage.classList.toggle('control', controlling && tk.border !== 'amber');
    btnRelease.disabled = tk.state !== 'HUMAN';
    btnLease.textContent = controlling ? '임대 해제' : '제어 임대';

    const sc = h.screenCaptureReady ? 'SC:OK' : 'SC:NO';
    const ax = h.accessibilityReady ? 'AX:OK' : 'AX:권한필요';
    tccBadge.textContent = `${sc} · ${ax}`;
    tccBadge.className = `pill ${h.screenCaptureReady && h.accessibilityReady ? 'ok' : h.screenCaptureReady ? 'warn' : 'err'}`;

    clickHint.textContent = controlling
      ? (h.accessibilityReady ? '직접 한글/영문/마우스 제어 중 (탭 전환 시 자동 키 해제)' : '보기 전용 — 권한 허용 필요')
      : '보기 모드 · 상단 [제어 임대] 또는 [인간 인계] 클릭 시 조작 가능';

    if (tk.state === 'COUNTDOWN') {
      setBanner(`인간 인계 카운트다운… ${Math.ceil((tk.remaining_ms || 0) / 1000)}s`, true);
    } else if (tk.state === 'HUMAN' && !h.accessibilityReady) {
      setBanner(h.accessibilityHint || 'M1 시스템 설정 → 개인정보 보호 → 손쉬운 사용에서 cgevent-helper 허용 필요 (Finder: Cmd+Shift+G)', true);
    } else if (tk.state === 'HUMAN') {
      setBanner('인간 제어 중 (에이전트 펜스 아웃됨)', true);
    } else if (!h.accessibilityReady && controlling) {
      setBanner(h.accessibilityHint || '보기 전용: M1 손쉬운 사용(Accessibility)에서 cgevent-helper 허용 필요', true);
    } else {
      setBanner('');
    }
    updateAgentDoc();
  }

  const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const multiImgs = new Map();

  async function refreshHosts() {
    const { status, data } = await api('/api/streams');
    if (status !== 200 || !data.ok) return;
    hosts = data.hosts || [];
    const want = hostSelect.value || qs.get('nodeId') || (hosts[0]?.nodeId || '');
    hostSelect.innerHTML = hosts.map((h) => `<option value="${escHtml(h.nodeId)}">${escHtml(h.label || h.nodeId)} [${escHtml(h.os || '')}] (${escHtml(h.status)})</option>`).join('');
    if (want && hosts.some((h) => h.nodeId === want)) hostSelect.value = want;
    const sel = hosts.find((h) => h.nodeId === hostSelect.value) || hosts[0];
    if (sel) renderState(sel);
    if (multiMode) renderMultiGrid();
  }

  function renderMultiGrid() {
    multiGrid.innerHTML = '';
    multiImgs.clear();
    for (const h of hosts) {
      const card = document.createElement('div');
      const isSel = activeHost && activeHost.nodeId === h.nodeId;
      const tk = h.takeover || {};
      const ls = h.lease || {};
      const statusCls = h.status === 'online' ? 'ok' : h.status === 'stale' ? 'warn' : 'err';
      card.className = `tile${isSel ? ' selected' : ''}${tk.border === 'amber' ? ' amber' : ls.state === 'LOCKED_BY_CONTROLLER' ? ' control' : ''}`;
      card.innerHTML =
        `<div class="tile-head"><strong>${escHtml(h.label || h.nodeId)}</strong>` +
        `<span class="pill ${statusCls}">${escHtml(h.status)}</span>` +
        `<span class="pill">${ls.state === 'LOCKED_BY_CONTROLLER' ? `#${escHtml(ls.fencingToken)}` : 'IDLE'}</span>` +
        `<span class="pill" style="margin-left:auto">${escHtml(h.os || '')}</span></div>` +
        `<div class="tile-body"><img alt="${escHtml(h.label || h.nodeId)}"></div>` +
        `<div class="tile-foot"><span>${escHtml(h.mode || h.transport || '')}</span><span>${h.accessibilityReady ? '제어가능' : '보기전용'}</span></div>`;
      const img = card.querySelector('img');
      if (img) multiImgs.set(h.nodeId, img);
      card.onclick = () => {
        hostSelect.value = h.nodeId;
        toggleMulti(false);
        issueAndConnect('viewer');
      };
      multiGrid.appendChild(card);
    }
  }

  async function refreshMultiFrames() {
    if (!multiMode || document.hidden) return;
    for (const h of hosts) {
      if (h.status === 'offline') continue;
      let rec = multiTickets.get(h.nodeId);
      if (!rec || Date.now() > rec.exp - 15_000) {
        const { status, data } = await api('/api/streams/tickets', {
          method: 'POST',
          body: JSON.stringify({ nodeId: h.nodeId, actorId, role: 'viewer', ttlMs: 120_000 }),
        });
        if (status === 200 && data.ok) {
          rec = { ticket: data.ticket, exp: data.expiresAt, host: data.host };
          multiTickets.set(h.nodeId, rec);
        } else continue;
      }
      const img = multiImgs.get(h.nodeId);
      if (!img) continue;
      const baseSnap = (location.protocol === 'https:' || !rec.host.snapshotUrl)
        ? `${apiBase}/api/streams/${encodeURIComponent(h.nodeId)}/frame.jpg`
        : rec.host.snapshotUrl;
      const sep = baseSnap.includes('?') ? '&' : '?';
      img.src = `${baseSnap}${sep}ticket=${encodeURIComponent(rec.ticket)}&_=${Date.now()}`;
    }
  }

  function toggleMulti(on = !multiMode) {
    multiMode = on;
    btnMulti.classList.toggle('active', multiMode);
    stage.style.display = multiMode ? 'none' : 'flex';
    multiGrid.classList.toggle('show', multiMode);
    if (multiTimer) { clearInterval(multiTimer); multiTimer = null; }
    if (multiMode) {
      stopMedia();
      closeInputWs();
      renderMultiGrid();
      refreshMultiFrames();
      multiTimer = setInterval(refreshMultiFrames, 1200);
      setStatus('멀티뷰: 모든 호스트 동시 시청 중 (타일 클릭 시 단일 제어 전환)');
    }
  }

  function stopMedia() {
    startFramePolling._gen = (startFramePolling._gen || 0) + 1;
    if (snapTimer) { clearTimeout(snapTimer); clearInterval(snapTimer); snapTimer = null; }
    if (pc) { try { pc.close(); } catch {} pc = null; }
    if (whepResourceUrl) { fetch(whepResourceUrl, { method: 'DELETE' }).catch(() => {}); whepResourceUrl = null; }
    video.srcObject = null;
  }

  function closeInputWs() {
    if (inputWs) { try { inputWs.close(); } catch {} inputWs = null; }
  }

  function startFramePolling(host, tk, isRelay) {
    stopMedia();
    activeTransport = isRelay ? 'relay' : 'snapshot';
    modeBadge.textContent = isRelay ? 'HTTPS relay' : 'snapshot';
    modeBadge.className = `pill ${isRelay ? 'ok' : 'warn'}`;
    video.style.display = 'none';
    snap.style.display = 'block';
    const urlBase = isRelay
      ? `${apiBase}/api/streams/${host.nodeId}/frame.jpg`
      : (host.snapshotUrl || `${apiBase}/api/streams/${host.nodeId}/frame.jpg`);
    const myGen = (startFramePolling._gen = (startFramePolling._gen || 0) + 1);
    let inFlight = false;
    // Double-buffered sequential frame loader: eliminates tearing/blinking/flicker ("지지직")!
    const pump = () => {
      if (myGen !== startFramePolling._gen || activeTransport !== (isRelay ? 'relay' : 'snapshot') || inFlight) return;
      inFlight = true;
      const t0 = performance.now();
      const pre = new Image();
      const sep = urlBase.includes('?') ? '&' : '?';
      const curTk = ticket || tk;
      pre.onload = () => {
        inFlight = false;
        if (myGen !== startFramePolling._gen) return;
        snap.src = pre.src;
        const elapsed = performance.now() - t0;
        const delay = Math.max(isRelay ? 140 : 100, Math.min(400, (isRelay ? 220 : 180) - elapsed));
        snapTimer = setTimeout(pump, delay);
      };
      pre.onerror = () => {
        inFlight = false;
        if (myGen !== startFramePolling._gen) return;
        snapTimer = setTimeout(pump, 700);
      };
      pre.src = `${urlBase}${sep}ticket=${encodeURIComponent(curTk)}&_=${Date.now()}`;
    };
    pump();
    setStatus(isRelay ? 'HTTPS 릴레이 연결됨 (무깜빡임 더블버퍼 · 외부 어디서나)' : '저fps 스냅샷 폴백 동작 중 (무깜빡임 더블버퍼)');
  }

  async function startWebRtc(host, tk) {
    stopMedia();
    activeTransport = 'webrtc';
    snap.style.display = 'none';
    video.style.display = 'block';
    modeBadge.textContent = 'webrtc connecting…';
    modeBadge.className = 'pill';
    if (!host.whepUrl) {
      startFramePolling(host, tk, Boolean(host.relayAvailable));
      return;
    }
    try {
      pc = new RTCPeerConnection({ iceServers: [] });
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.ontrack = (ev) => {
        video.srcObject = (ev.streams && ev.streams[0]) ? ev.streams[0] : new MediaStream([ev.track]);
      };
      pc.onconnectionstatechange = () => {
        if (!pc) return;
        const st = pc.connectionState;
        modeBadge.textContent = `webrtc: ${st}`;
        modeBadge.className = `pill ${st === 'connected' ? 'ok' : st === 'failed' ? 'warn' : ''}`;
        if (st === 'connected') setStatus('WebRTC H.264 직결 연결됨 (브라우저↔호스트, 서버 무경유)');
        if (st === 'failed') startFramePolling(host, tk, Boolean(host.relayAvailable));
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
      const sep = host.whepUrl.includes('?') ? '&' : '?';
      const whepResp = await fetch(`${host.whepUrl}${sep}ticket=${encodeURIComponent(tk)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });
      if (!whepResp.ok) throw new Error(`WHEP HTTP ${whepResp.status}`);
      const loc = whepResp.headers.get('Location');
      if (loc) whepResourceUrl = new URL(loc, host.whepUrl).toString();
      const answerSdp = await whepResp.text();
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch (err) {
      setStatus(`WebRTC 불가(${err.message}) → 자동 폴백`);
      startFramePolling(host, tk, Boolean(host.relayAvailable));
    }
  }

  function openInputWs(host, tk) {
    closeInputWs();
    if (location.protocol === 'https:' || !host.inputWsUrl) return; // HTTPS portal uses POST /api/streams/:id/action seamlessly
    const sep = host.inputWsUrl.includes('?') ? '&' : '?';
    inputWs = new WebSocket(`${host.inputWsUrl}${sep}ticket=${encodeURIComponent(tk)}&fencingToken=${fencingToken}`);
    inputWs.onmessage = (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (!d.ok && d.error === 'accessibility_not_trusted') {
          setBanner(activeHost?.accessibilityHint || 'M1 손쉬운 사용(Accessibility) 허용 필요', true);
        } else if (!d.ok && (d.error === 'stale_fencing_token' || d.error === 'human_takeover_active')) {
          setBanner(`입력 차단: ${d.error}`, true);
        }
      } catch {}
    };
    inputWs.onclose = () => { inputWs = null; };
  }

  async function sendInput(payload) {
    if (!controlling || !activeHost || !ticket) return null;
    if (inputWs && inputWs.readyState === 1) {
      inputWs.send(JSON.stringify({ ...payload, fencingToken }));
      return { ok: true };
    }
    const r = await api(`/api/streams/${activeHost.nodeId}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ticket}` },
      body: JSON.stringify({ ...payload, fencingToken }),
    });
    if (r.status === 403 && (r.data?.error === 'human_takeover_active' || r.data?.error === 'stale_fencing_token')) {
      setBanner(`입력 차단: ${r.data.error}`, true);
    } else if (r.data?.error === 'accessibility_not_trusted') {
      setBanner(activeHost.accessibilityHint || '보기 전용: 접근성 권한 필요', true);
    }
    return r.data;
  }

  async function issueAndConnect(role = 'viewer') {
    await refreshHosts();
    const nodeId = hostSelect.value;
    if (!nodeId) { setStatus('등록된 호스트가 없습니다'); return; }
    const { status, data } = await api('/api/streams/tickets', {
      method: 'POST',
      body: JSON.stringify({ nodeId, actorId, role, ttlMs: 120_000 }),
    });
    if (status !== 200 || !data.ok) {
      setStatus(`티켓 발급 실패: ${data.error || status}`);
      return;
    }
    ticket = data.ticket;
    ticketExpiresAt = data.expiresAt;
    fencingToken = data.claims?.fencingToken || 0;
    controlling = role === 'human' || role === 'controller';
    renderState({ ...activeHost, ...data.host, lease: data.lease, takeover: data.takeover, status: activeHost?.status || 'online' });

    const m = effectiveMode(data.host);
    if (m === 'webrtc') await startWebRtc(data.host, ticket);
    else if (m === 'relay') startFramePolling(data.host, ticket, true);
    else startFramePolling(data.host, ticket, false);

    if (controlling) {
      openInputWs(data.host, ticket);
      if (!isCoarse) imeSink.focus({ preventScroll: true });
    } else {
      closeInputWs();
    }

    if (renewTimer) clearInterval(renewTimer);
    renewTimer = setInterval(() => {
      if (Date.now() > ticketExpiresAt - 25_000) {
        issueAndConnect(controlling ? 'human' : 'viewer').catch(() => {});
      }
      if (controlling) {
        api('/api/leases/heartbeat', {
          method: 'POST',
          body: JSON.stringify({ nodeId, actorId, fencingToken, ttlMs: 30_000 }),
        }).catch(() => {});
      }
    }, 10_000);
  }

  function normalizedCoords(ev) {
    const target = activeTransport === 'webrtc' ? video : snap;
    const rect = target.getBoundingClientRect();
    const mediaW = target === video ? (video.videoWidth || rect.width) : (snap.naturalWidth || rect.width);
    const mediaH = target === video ? (video.videoHeight || rect.height) : (snap.naturalHeight || rect.height);
    const mediaRatio = mediaW / Math.max(1, mediaH);
    const boxRatio = rect.width / Math.max(1, rect.height);
    let rw = rect.width, rh = rect.height, ox = rect.left, oy = rect.top;
    if (mediaRatio > boxRatio) { rh = rect.width / mediaRatio; oy += (rect.height - rh) / 2; }
    else { rw = rect.height * mediaRatio; ox += (rect.width - rw) / 2; }
    return {
      x: Math.max(0, Math.min(1, (ev.clientX - ox) / Math.max(1, rw))),
      y: Math.max(0, Math.min(1, (ev.clientY - oy) / Math.max(1, rh))),
    };
  }

  function placeVirtualCursor() {
    if (inputMode !== 'touch' || !controlling) { vCursor.style.display = 'none'; return; }
    const target = activeTransport === 'webrtc' ? video : snap;
    const rect = target.getBoundingClientRect();
    const sRect = stage.getBoundingClientRect();
    const mediaW = target === video ? (video.videoWidth || rect.width) : (snap.naturalWidth || rect.width);
    const mediaH = target === video ? (video.videoHeight || rect.height) : (snap.naturalHeight || rect.height);
    const mr = mediaW / Math.max(1, mediaH), br = rect.width / Math.max(1, rect.height);
    let rw = rect.width, rh = rect.height, ox = rect.left - sRect.left, oy = rect.top - sRect.top;
    if (mr > br) { rh = rect.width / mr; oy += (rect.height - rh) / 2; }
    else { rw = rect.height * mr; ox += (rect.width - rw) / 2; }
    vCursor.style.display = 'block';
    vCursor.classList.toggle('drag', dragLock);
    vCursor.style.left = `${ox + vCur.x * rw}px`;
    vCursor.style.top = `${oy + vCur.y * rh}px`;
  }

  function applyInputMode() {
    btnInputMode.textContent = inputMode === 'touch' ? '👆 터치' : '🖱️ 마우스';
    btnInputMode.classList.toggle('active', inputMode === 'touch');
    touchBar.classList.toggle('show', inputMode === 'touch');
    if (inputMode !== 'touch' && dragLock) {
      dragLock = false;
      sendInput({ cmd: 'up', x: vCur.x, y: vCur.y, button: 'left' });
    }
    placeVirtualCursor();
    if (controlling) {
      clickHint.textContent = inputMode === 'touch'
        ? '터치 모드: 1손가락 이동 · 탭=클릭 · 더블탭 · 길게=우클릭 · 2손가락=스크롤'
        : '마우스 모드: 직접 클릭·드래그·스크롤 · 한글 바로 입력';
    }
  }
  btnInputMode.onclick = () => {
    inputMode = inputMode === 'touch' ? 'mouse' : 'touch';
    try { localStorage.setItem('kh_input_mode', inputMode); } catch {}
    applyInputMode();
  };
  const btnOsKbd = el('btnOsKbd');
  if (btnOsKbd) {
    btnOsKbd.onclick = () => {
      if (document.activeElement === imeSink && imeSink.getAttribute('inputmode') !== 'none') {
        if (isCoarse) imeSink.setAttribute('inputmode', 'none');
        imeSink.blur();
        btnOsKbd.classList.remove('active');
        btnOsKbd.textContent = '⌨️↑ OS키보드';
        return;
      }
      if (!controlling) { setStatus('먼저 [제어 임대] 또는 [인간 인계]를 클릭하세요'); return; }
      imeSink.setAttribute('inputmode', 'text');
      try { imeSink.focus({ preventScroll: true }); } catch { imeSink.focus(); }
      btnOsKbd.classList.add('active');
      btnOsKbd.textContent = '⌨️↓ 닫기';
    };
  }
  imeSink.addEventListener('blur', () => {
    if (isCoarse) imeSink.setAttribute('inputmode', 'none');
    if (btnOsKbd) {
      btnOsKbd.classList.remove('active');
      btnOsKbd.textContent = '⌨️↑ OS키보드';
    }
  });
  el('tbLeft').onclick = () => sendInput({ cmd: 'click', x: vCur.x, y: vCur.y, button: 'left', clicks: 1 });
  el('tbDbl').onclick = () => sendInput({ cmd: 'click', x: vCur.x, y: vCur.y, button: 'left', clicks: 2 });
  el('tbRight').onclick = () => sendInput({ cmd: 'click', x: vCur.x, y: vCur.y, button: 'right', clicks: 1 });
  el('tbDrag').onclick = () => {
    dragLock = !dragLock;
    el('tbDrag').classList.toggle('active', dragLock);
    sendInput({ cmd: dragLock ? 'down' : 'up', x: vCur.x, y: vCur.y, button: 'left' });
    placeVirtualCursor();
  };
  el('tbUp').onclick = () => sendInput({ cmd: 'wheel', dx: 0, dy: 180 });
  el('tbDown').onclick = () => sendInput({ cmd: 'wheel', dx: 0, dy: -180 });

  const mouseBtnName = (b) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left');
  imeSink.addEventListener('pointermove', (ev) => {
    if (inputMode === 'touch' && ev.pointerType === 'touch') return;
    const now = performance.now();
    if (now - lastMove < 25) return;
    lastMove = now;
    const p = normalizedCoords(ev);
    vCur = p;
    sendInput({ cmd: 'move', x: p.x, y: p.y });
  });
  imeSink.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType !== 'touch' && !isCoarse) imeSink.focus({ preventScroll: true });
    if (!controlling || (inputMode === 'touch' && ev.pointerType === 'touch')) return;
    const p = normalizedCoords(ev);
    vCur = p;
    sendInput({ cmd: 'down', x: p.x, y: p.y, button: mouseBtnName(ev.button) });
  });
  imeSink.addEventListener('pointerup', (ev) => {
    if (!controlling || (inputMode === 'touch' && ev.pointerType === 'touch')) return;
    const p = normalizedCoords(ev);
    vCur = p;
    sendInput({ cmd: 'up', x: p.x, y: p.y, button: mouseBtnName(ev.button) });
  });
  imeSink.addEventListener('dblclick', (ev) => {
    if (!controlling || (inputMode === 'touch' && ev.pointerType === 'touch')) return;
    const p = normalizedCoords(ev);
    sendInput({ cmd: 'click', x: p.x, y: p.y, button: 'left', clicks: 2 });
  });

  // Trackpad touch gestures + in-app pinch-to-zoom/pan (works in BOTH view-only and control mode)
  imeSink.addEventListener('touchstart', (ev) => {
    const t0 = ev.touches[0];
    if (ev.touches.length === 2) {
      if (touchState?.lpTimer) clearTimeout(touchState.lpTimer);
      const t1 = ev.touches[1];
      const mx = (t0.clientX + t1.clientX) / 2, my = (t0.clientY + t1.clientY) / 2;
      const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      if (inputMode === 'touch' && controlling) ev.preventDefault();
      touchState = {
        count: 2, sx: mx, sy: my, lx: mx, ly: my,
        startDist: dist, startZoom: zoom, startPanX: panX, startPanY: panY,
        pinching: zoom > 1.02, moved: false, longPressed: false, lpTimer: null, startAt: Date.now(),
      };
      return;
    }
    if (!controlling && zoom > 1.02 && ev.touches.length === 1) {
      ev.preventDefault();
      touchState = { count: 1, panning: true, sx: t0.clientX, sy: t0.clientY, startPanX: panX, startPanY: panY, moved: true, lpTimer: null, startAt: Date.now() };
      return;
    }
    if (inputMode !== 'touch' || !controlling) return;
    ev.preventDefault();
    if (ev.touches.length === 1) {
      const lpTimer = setTimeout(() => {
        if (touchState && !touchState.moved && touchState.count === 1) {
          touchState.longPressed = true;
          sendInput({ cmd: 'click', x: vCur.x, y: vCur.y, button: 'right', clicks: 1 });
          navigator.vibrate?.(25);
        }
      }, 500);
      touchState = { count: 1, sx: t0.clientX, sy: t0.clientY, lx: t0.clientX, ly: t0.clientY, moved: false, longPressed: false, lpTimer, startAt: Date.now() };
    }
  }, { passive: false });

  imeSink.addEventListener('touchmove', (ev) => {
    if (!touchState) return;
    const now = performance.now();
    if (ev.touches.length === 2 && touchState.startDist) {
      const t0 = ev.touches[0], t1 = ev.touches[1];
      const mx = (t0.clientX + t1.clientX) / 2, my = (t0.clientY + t1.clientY) / 2;
      const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      if (!touchState.pinching && Math.abs(dist - touchState.startDist) > 10) touchState.pinching = true;
      if (touchState.pinching) {
        ev.preventDefault();
        touchState.moved = true;
        setZoom(touchState.startZoom * (dist / touchState.startDist), touchState.startPanX + (mx - touchState.sx), touchState.startPanY + (my - touchState.sy));
        return;
      }
      if (inputMode === 'touch' && controlling) {
        ev.preventDefault();
        const dx = mx - touchState.lx, dy = my - touchState.ly;
        if (Math.hypot(mx - touchState.sx, my - touchState.sy) > 8) touchState.moved = true;
        touchState.lx = mx; touchState.ly = my;
        if (now - lastMove >= 35) {
          lastMove = now;
          sendInput({ cmd: 'wheel', dx: Math.round(dx * 2), dy: Math.round(dy * 2) });
        }
      }
      return;
    }
    if (touchState.panning && ev.touches.length === 1) {
      ev.preventDefault();
      const t0 = ev.touches[0];
      setZoom(zoom, touchState.startPanX + (t0.clientX - touchState.sx), touchState.startPanY + (t0.clientY - touchState.sy));
      return;
    }
    if (inputMode !== 'touch' || !controlling) return;
    ev.preventDefault();
    if (touchState.count === 1 && ev.touches.length === 1) {
      const t0 = ev.touches[0];
      const dx = t0.clientX - touchState.lx, dy = t0.clientY - touchState.ly;
      if (Math.hypot(t0.clientX - touchState.sx, t0.clientY - touchState.sy) > 6) {
        touchState.moved = true;
        if (touchState.lpTimer) { clearTimeout(touchState.lpTimer); touchState.lpTimer = null; }
      }
      touchState.lx = t0.clientX; touchState.ly = t0.clientY;
      const sens = 1.35;
      const rect = stage.getBoundingClientRect();
      vCur.x = Math.max(0, Math.min(1, vCur.x + (dx * sens) / Math.max(1, rect.width * zoom)));
      vCur.y = Math.max(0, Math.min(1, vCur.y + (dy * sens) / Math.max(1, rect.height * zoom)));
      placeVirtualCursor();
      if (now - lastMove >= 22) {
        lastMove = now;
        sendInput({ cmd: 'move', x: vCur.x, y: vCur.y });
      }
    }
  }, { passive: false });

  imeSink.addEventListener('touchend', (ev) => {
    if (!touchState) return;
    if (touchState.lpTimer) clearTimeout(touchState.lpTimer);
    if (inputMode === 'touch' && controlling && !touchState.pinching && !touchState.panning) {
      ev.preventDefault();
      if (!touchState.moved && !touchState.longPressed) {
        if (touchState.count === 2) {
          sendInput({ cmd: 'click', x: vCur.x, y: vCur.y, button: 'right', clicks: 1 });
        } else if (Date.now() - touchState.startAt < 380) {
          const now = Date.now();
          const isDbl = now - lastTapAt < 320;
          lastTapAt = now;
          sendInput({ cmd: 'click', x: vCur.x, y: vCur.y, button: 'left', clicks: isDbl ? 2 : 1 });
        }
      }
    }
    if (ev.touches.length === 0) touchState = null;
  }, { passive: false });

  applyInputMode();
  window.addEventListener('resize', () => { applyZoomTransform(); placeVirtualCursor(); });
  imeSink.addEventListener('contextmenu', (ev) => { if (controlling) ev.preventDefault(); });
  imeSink.addEventListener('wheel', (ev) => {
    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      setZoom(zoom * (ev.deltaY < 0 ? 1.2 : 1 / 1.2));
      return;
    }
    if (!controlling) return;
    ev.preventDefault();
    sendInput({ cmd: 'wheel', dx: -Math.round(ev.deltaX), dy: -Math.round(ev.deltaY) });
  }, { passive: false });

  // Mobile ⋮ menu sheet & thumb bar wiring
  const mMenu = el('mMenu');
  const mMenuBd = el('mMenuBd');
  const headerControls = document.querySelector('header .controls');
  const footerEl = document.querySelector('footer');
  const headerEl = document.querySelector('header');
  const setMMenuOpen = (open) => {
    if (!mMenu || !mMenuBd) return;
    if (open) {
      if (headerControls) mMenu.appendChild(headerControls);
      if (footerEl) mMenu.appendChild(footerEl);
      mMenu.classList.add('open');
      mMenu.hidden = false;
      mMenuBd.hidden = false;
    } else {
      mMenu.classList.remove('open');
      mMenu.hidden = true;
      mMenuBd.hidden = true;
      if (headerControls && headerEl) headerEl.insertBefore(headerControls, el('btnMobileMore'));
      if (footerEl) document.body.insertBefore(footerEl, mMenuBd);
    }
  };
  el('btnMobileMore')?.addEventListener('click', () => setMMenuOpen(Boolean(mMenu?.hidden)));
  el('mDockMore')?.addEventListener('click', () => setMMenuOpen(Boolean(mMenu?.hidden)));
  mMenuBd?.addEventListener('click', () => setMMenuOpen(false));
  el('mDockCtrl')?.addEventListener('click', () => {
    if (controlling) btnRelease?.click();
    else btnLease?.click();
  });
  el('mDockOsKbd')?.addEventListener('click', () => el('btnOsKbd')?.click());
  el('mDockTouch')?.addEventListener('click', () => btnInputMode?.click());

  const MAC_KEY_BY_KEY = {
    Enter: 36, Backspace: 51, Tab: 48, Escape: 53, Delete: 117,
    Home: 115, End: 119, PageUp: 116, PageDown: 121,
    ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
    ' ': 49,
  };
  const IME_SENTINEL = ' ';
  const resetImeSentinel = () => {
    imeSink.value = IME_SENTINEL;
    try { imeSink.setSelectionRange(1, 1); } catch {}
  };
  const sendTextWithNewlines = (text) => {
    const parts = String(text || '').split(/\r?\n/);
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i]) sendInput({ cmd: 'type', text: parts[i] });
      if (i < parts.length - 1) {
        sendInput({ cmd: 'key', code: MAC_KEY_CODES.Enter, key: 'Enter', down: true });
        sendInput({ cmd: 'key', code: MAC_KEY_CODES.Enter, key: 'Enter', down: false });
      }
    }
  };
  resetImeSentinel();

  // --- Direct Korean / CJK IME Composition Capture (Android/iOS sentinel-space safe) ---
  imeSink.addEventListener('focus', () => { isComposing = false; resetImeSentinel(); });
  imeSink.addEventListener('blur', () => { isComposing = false; resetImeSentinel(); });
  imeSink.addEventListener('compositionstart', () => { isComposing = true; });
  imeSink.addEventListener('compositionend', (ev) => {
    isComposing = false;
    const raw = ev.data || (imeSink.value.startsWith(IME_SENTINEL) ? imeSink.value.slice(1) : imeSink.value);
    resetImeSentinel();
    if (controlling && raw) sendTextWithNewlines(raw);
  });
  imeSink.addEventListener('input', (ev) => {
    if (!controlling) { if (!isComposing) resetImeSentinel(); return; }
    const it = ev.inputType || '';
    if (it === 'insertLineBreak' || it === 'insertParagraph') {
      isComposing = false;
      resetImeSentinel();
      sendInput({ cmd: 'key', code: MAC_KEY_CODES.Enter, key: 'Enter', down: true });
      sendInput({ cmd: 'key', code: MAC_KEY_CODES.Enter, key: 'Enter', down: false });
      return;
    }
    if (it === 'deleteContentBackward' || it === 'deleteWordBackward') {
      if (!isComposing) {
        resetImeSentinel();
        sendInput({ cmd: 'key', code: MAC_KEY_CODES.Backspace, key: 'Backspace', down: true });
        sendInput({ cmd: 'key', code: MAC_KEY_CODES.Backspace, key: 'Backspace', down: false });
      }
      return;
    }
    if (isComposing || it === 'insertCompositionText') return;
    if ((it === 'insertText' || it === 'insertReplacementText' || it === 'insertFromPaste' || !it) && ev.data) {
      resetImeSentinel();
      sendTextWithNewlines(ev.data);
      return;
    }
    const leftover = imeSink.value.startsWith(IME_SENTINEL) ? imeSink.value.slice(1) : imeSink.value;
    if (imeSink.value.length === 0) {
      resetImeSentinel();
      sendInput({ cmd: 'key', code: MAC_KEY_CODES.Backspace, key: 'Backspace', down: true });
      sendInput({ cmd: 'key', code: MAC_KEY_CODES.Backspace, key: 'Backspace', down: false });
      return;
    }
    resetImeSentinel();
    if (leftover) sendTextWithNewlines(leftover);
  });
  imeSink.addEventListener('paste', (ev) => {
    if (!controlling) return;
    ev.preventDefault();
    const text = ev.clipboardData?.getData('text/plain') || '';
    if (text) sendTextWithNewlines(text);
  });
  imeSink.addEventListener('keydown', (ev) => {
    if (!controlling) return;
    if ((ev.key === 'Enter' || ev.key === 'Backspace' || ev.key === 'Tab') && ev.keyCode !== 229) {
      const kcode = MAC_KEY_CODES[ev.code] ?? MAC_KEY_BY_KEY[ev.key];
      if (kcode !== undefined) {
        ev.preventDefault();
        isComposing = false;
        sendInput({ cmd: 'key', code: kcode, key: ev.key, codeName: ev.code || ev.key, down: true });
        return;
      }
    }
    if (isComposing || ev.isComposing || ev.keyCode === 229) return;
    // Allow printable characters without Ctrl/Meta/Alt to go through `input`/`compositionend` for perfect Korean IME!
    const hasMod = ev.ctrlKey || ev.metaKey || ev.altKey;
    if (!hasMod && ev.key && ev.key.length === 1) return;
    if (ev.key === 'HangulMode' || ev.code === 'Lang1' || ev.code === 'AltRight') {
      if (ev.key === 'HangulMode' || ev.code === 'Lang1') {
        ev.preventDefault();
        triggerHanEng();
        return;
      }
    }
    const code = MAC_KEY_CODES[ev.code] ?? MAC_KEY_BY_KEY[ev.key];
    if (code !== undefined) {
      ev.preventDefault();
      sendInput({ cmd: 'key', code, key: ev.key, codeName: ev.code || ev.key, down: true });
    }
  });
  imeSink.addEventListener('keyup', (ev) => {
    if (!controlling || isComposing || ev.isComposing) return;
    const hasMod = ev.ctrlKey || ev.metaKey || ev.altKey;
    if (!hasMod && ev.key && ev.key.length === 1) return;
    const code = MAC_KEY_CODES[ev.code] ?? MAC_KEY_BY_KEY[ev.key];
    if (code !== undefined) {
      ev.preventDefault();
      sendInput({ cmd: 'key', code, key: ev.key, codeName: ev.code || ev.key, down: false });
    }
  });

  // Safety: never leave Ctrl/Cmd/Shift/Alt stuck when switching tabs or minimizing!
  window.addEventListener('blur', () => { if (controlling) sendInput({ cmd: 'panic_release' }); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && controlling) sendInput({ cmd: 'panic_release' }); });

  async function triggerHanEng() {
    if (isMac(activeHost)) await sendInput({ cmd: 'combo', mods: ['ctrl'], code: 49, key: 'haneng' });
    else await sendInput({ cmd: 'key', key: 'Hangul', codeName: 'HangulMode', down: true });
  }

  document.querySelectorAll('.quick-keys button').forEach((b) => {
    b.onclick = async () => {
      if (!controlling) { setStatus('먼저 [제어 임대] 또는 [인간 인계]를 클릭하세요'); return; }
      const act = b.dataset.action;
      const combo = b.dataset.combo;
      const key = b.dataset.key;
      const mod = isMac(activeHost) ? 'cmd' : 'ctrl';
      if (act === 'haneng') await triggerHanEng();
      else if (act === 'paste') {
        try {
          const text = await navigator.clipboard.readText();
          if (text) await sendInput({ cmd: 'type', text });
        } catch { setStatus('브라우저 클립보드 권한 필요 — 하단 입력창을 사용하세요'); }
      } else if (act === 'copy') {
        const res = await api(`/api/streams/${activeHost.nodeId}/action`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ticket}` },
          body: JSON.stringify({ cmd: 'clipboard_get', fencingToken }),
        });
        if (res.data?.ok && res.data.text !== undefined) {
          try { await navigator.clipboard.writeText(res.data.text); setStatus(`클립보드 복사됨 (${res.data.text.length}자)`); } catch { typeInput.value = res.data.text; }
        }
      } else if (combo === 'copy') await sendInput({ cmd: 'combo', mods: [mod], code: 8, key: 'c' });
      else if (combo === 'paste') await sendInput({ cmd: 'combo', mods: [mod], code: 9, key: 'v' });
      else if (combo === 'undo') await sendInput({ cmd: 'combo', mods: [mod], code: 6, key: 'z' });
      else if (combo === 'alttab') await sendInput({ cmd: 'combo', mods: [isMac(activeHost) ? 'cmd' : 'alt'], code: 48, key: 'Tab' });
      else if (key === 'esc') { await sendInput({ cmd: 'key', code: 53, key: 'Escape', down: true }); await sendInput({ cmd: 'key', code: 53, key: 'Escape', down: false }); }
      else if (key === 'enter') { await sendInput({ cmd: 'key', code: 36, key: 'Enter', down: true }); await sendInput({ cmd: 'key', code: 36, key: 'Enter', down: false }); }
      imeSink.focus({ preventScroll: true });
    };
  });

  typeBar.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = typeInput.value;
    if (!text) return;
    if (!controlling) { setStatus('먼저 [제어 임대] 또는 [인간 인계]를 클릭하세요'); return; }
    sendInput({ cmd: 'type', text });
    typeInput.value = '';
    imeSink.focus({ preventScroll: true });
  });

  btnMulti.onclick = () => toggleMulti(!multiMode);
  btnConnect.onclick = () => { if (multiMode) toggleMulti(false); issueAndConnect(controlling ? 'human' : 'viewer'); };
  hostSelect.onchange = () => { if (!multiMode) issueAndConnect('viewer'); };
  modeSelect.onchange = () => {
    if (!activeHost || !ticket) return;
    const m = effectiveMode(activeHost);
    if (m === 'webrtc') startWebRtc(activeHost, ticket);
    else if (m === 'relay') startFramePolling(activeHost, ticket, true);
    else startFramePolling(activeHost, ticket, false);
  };
  btnFullscreen.onclick = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  };
  btnAgentDoc.onclick = () => { updateAgentDoc(); agentDrawer.classList.toggle('show'); };

  btnLease.onclick = async () => {
    const nodeId = hostSelect.value;
    if (!nodeId) return;
    if (controlling) {
      await api('/api/leases/release', { method: 'POST', body: JSON.stringify({ nodeId, actorId, fencingToken }) });
      controlling = false;
      closeInputWs();
      await issueAndConnect('viewer');
    } else {
      const r = await api('/api/leases/acquire', { method: 'POST', body: JSON.stringify({ nodeId, actorId, role: 'controller', ttlMs: 30_000 }) });
      if (r.status === 200 && r.data.ok) await issueAndConnect('human');
      else setStatus(`임대 실패: ${r.data.error || r.status}`);
    }
  };
  btnTakeover.onclick = async () => {
    const nodeId = hostSelect.value;
    if (!nodeId) return;
    const r = await api('/api/streams/takeover', { method: 'POST', body: JSON.stringify({ nodeId, action: 'human', actorId, reason: 'manual_button' }) });
    if (r.status === 200 && r.data.ok) await issueAndConnect('human');
  };
  btnRelease.onclick = async () => {
    const nodeId = hostSelect.value;
    if (!nodeId) return;
    await api('/api/streams/takeover', { method: 'POST', body: JSON.stringify({ nodeId, action: 'release', actorId }) });
    controlling = false;
    closeInputWs();
    await refreshHosts();
  };
  btnPanic.onclick = async () => {
    const nodeId = hostSelect.value;
    if (!nodeId) return;
    await api('/api/streams/takeover', { method: 'POST', body: JSON.stringify({ nodeId, action: 'panic', actorId }) });
    controlling = false;
    closeInputWs();
    setBanner('에이전트 중지 · 모든 키/마우스 해제(All-Zeros HID) 및 토큰 펜싱 완료', true);
    await refreshHosts();
  };

  const statsTimer = setInterval(async () => {
    if (document.hidden || !pc || pc.connectionState !== 'connected') { if (!pc || pc.connectionState !== 'connected') statsText.textContent = ''; return; }
    try {
      const rep = await pc.getStats();
      rep.forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          statsText.textContent = `${s.frameWidth || '?'}×${s.frameHeight || '?'} · ${s.framesPerSecond || 0}fps · ${(s.bytesReceived / 1e6).toFixed(1)}MB`;
        }
      });
    } catch {}
  }, 1500);

  refreshHosts().then(() => {
    if (qs.get('view') === 'multi') toggleMulti(true);
    else if (qs.get('autoconnect') === '1' && hosts.length) issueAndConnect('viewer');
  });
  const hostPollTimer = setInterval(() => {
    if (!document.hidden) refreshHosts().catch(() => {});
  }, 4000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshHosts().catch(() => {});
  });
  window.addEventListener('beforeunload', () => {
    clearInterval(statsTimer);
    clearInterval(hostPollTimer);
    if (multiTimer) clearInterval(multiTimer);
  });
})();
