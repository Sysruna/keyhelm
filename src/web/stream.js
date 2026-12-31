(() => {
  const qs = new URLSearchParams(location.search);
  const apiBase = (qs.get('apiBase') || '').replace(/\/+$/, '');
  const actorId = qs.get('actorId') || `browser-${Math.random().toString(36).slice(2, 8)}`;

  const el = (id) => document.getElementById(id);
  const hostSelect = el('hostSelect');
  const modeSelect = el('modeSelect');
  const btnConnect = el('btnConnect');
  const btnLease = el('btnLease');
  const btnTakeover = el('btnTakeover');
  const btnRelease = el('btnRelease');
  const btnPanic = el('btnPanic');
  const stage = el('stage');
  const video = el('video');
  const snap = el('snap');
  const banner = el('banner');
  const hostBadge = el('hostBadge');
  const modeBadge = el('modeBadge');
  const leaseBadge = el('leaseBadge');
  const takeoverBadge = el('takeoverBadge');
  const tccBadge = el('tccBadge');
  const statusText = el('statusText');
  const statsText = el('statsText');
  const typeBar = el('typeBar');
  const typeInput = el('typeInput');

  let hosts = [];
  let activeHost = null;
  let ticket = null;
  let ticketExpiresAt = 0;
  let fencingToken = 0;
  let controlling = false;
  let pc = null;
  let whepResourceUrl = null;
  let snapTimer = null;
  let inputWs = null;
  let pollTimer = null;
  let renewTimer = null;

  // Browser KeyboardEvent.code -> macOS virtual keyCode
  const MAC_KEY_CODES = {
    KeyA:0, KeyS:1, KeyD:2, KeyF:3, KeyH:4, KeyG:5, KeyZ:6, KeyX:7, KeyC:8, KeyV:9, KeyB:11,
    KeyQ:12, KeyW:13, KeyE:14, KeyR:15, KeyY:16, KeyT:17, Digit1:18, Digit2:19, Digit3:20, Digit4:21,
    Digit6:22, Digit5:23, Equal:24, Digit9:25, Digit7:26, Minus:27, Digit8:28, Digit0:29,
    BracketRight:30, KeyO:31, KeyU:32, BracketLeft:33, KeyI:34, KeyP:35, Enter:36, KeyL:37, KeyJ:38,
    Quote:39, KeyK:40, Semicolon:41, Backslash:42, Comma:43, Slash:44, KeyN:45, KeyM:46, Period:47,
    Tab:48, Space:49, Backquote:50, Backspace:51, Escape:53, MetaRight:54, MetaLeft:55,
    ShiftLeft:56, CapsLock:57, AltLeft:58, ControlLeft:59, ShiftRight:60, AltRight:61, ControlRight:62,
    Delete:117, Home:115, End:119, PageUp:116, PageDown:121,
    ArrowLeft:123, ArrowRight:124, ArrowDown:125, ArrowUp:126,
  };

  function setBanner(msg, amber = false) {
    if (!msg) { banner.className = 'banner'; banner.textContent = ''; return; }
    banner.textContent = msg;
    banner.className = `banner show${amber ? ' amber' : ''}`;
  }

  function setStatus(msg) { statusText.textContent = msg; }

  async function api(path, opts = {}) {
    const r = await fetch(`${apiBase}${path}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const d = await r.json().catch(() => ({}));
    return { status: r.status, data: d };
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
    takeoverBadge.className = `pill ${tk.state === 'HUMAN' ? 'warn' : tk.state === 'COUNTDOWN' ? 'warn' : ''}`;
    stage.classList.toggle('amber', tk.border === 'amber');
    stage.classList.toggle('control', controlling && tk.border !== 'amber');
    btnRelease.disabled = tk.state !== 'HUMAN';
    btnLease.textContent = controlling ? '임대 해제' : '제어 임대';

    const sc = h.screenCaptureReady ? 'SC:OK' : 'SC:NO';
    const ax = h.accessibilityReady ? 'AX:OK' : 'AX:권한필요(보기전용)';
    tccBadge.textContent = `${sc} · ${ax}`;
    tccBadge.className = `pill ${h.screenCaptureReady && h.accessibilityReady ? 'ok' : h.screenCaptureReady ? 'warn' : 'err'}`;

    if (tk.state === 'COUNTDOWN') {
      setBanner(`인간 인계 카운트다운… ${Math.ceil((tk.remaining_ms || 0) / 1000)}s (클릭 시 즉시 인계)`, true);
    } else if (tk.state === 'HUMAN') {
      setBanner(h.accessibilityReady ? '인간 제어 중 (에이전트 펜스 아웃됨)' : '인간 인계됨 · macOS 손쉬운 사용(Accessibility) 허용 시 입력 가능', true);
    } else if (!h.accessibilityReady && controlling) {
      setBanner('보기 전용: M1 시스템 설정 → 개인정보 보호 → 손쉬운 사용에서 cgevent-helper 허용 필요', false);
    } else {
      setBanner('');
    }
  }

  async function refreshHosts() {
    const { status, data } = await api('/api/streams');
    if (status !== 200 || !data.ok) return;
    hosts = data.hosts || [];
    const want = hostSelect.value || qs.get('nodeId') || (hosts[0]?.nodeId || '');
    hostSelect.innerHTML = hosts.map((h) => `<option value="${h.nodeId}">${h.label || h.nodeId} (${h.status})</option>`).join('');
    if (want && hosts.some((h) => h.nodeId === want)) hostSelect.value = want;
    const sel = hosts.find((h) => h.nodeId === hostSelect.value) || hosts[0];
    if (sel) renderState(sel);
  }

  function stopMedia() {
    if (snapTimer) { clearInterval(snapTimer); snapTimer = null; }
    if (pc) { try { pc.close(); } catch {} pc = null; }
    if (whepResourceUrl) { fetch(whepResourceUrl, { method: 'DELETE' }).catch(() => {}); whepResourceUrl = null; }
    video.srcObject = null;
  }

  function closeInputWs() {
    if (inputWs) { try { inputWs.close(); } catch {} inputWs = null; }
  }

  function startSnapshotFallback(host, tk) {
    stopMedia();
    modeBadge.textContent = 'snapshot fallback';
    modeBadge.className = 'pill warn';
    video.style.display = 'none';
    snap.style.display = 'block';
    if (!host.snapshotUrl) { setStatus('스냅샷 폴백 URL 없음'); return; }
    const loadOne = () => {
      const sep = host.snapshotUrl.includes('?') ? '&' : '?';
      snap.src = `${host.snapshotUrl}${sep}ticket=${encodeURIComponent(tk)}&_=${Date.now()}`;
    };
    loadOne();
    snapTimer = setInterval(loadOne, 700);
    setStatus('저fps 스냅샷 폴백 동작 중 (WebRTC 불가 시 자동 전환)');
  }

  async function startWebRtc(host, tk) {
    stopMedia();
    snap.style.display = 'none';
    video.style.display = 'block';
    modeBadge.textContent = 'webrtc connecting…';
    modeBadge.className = 'pill';
    if (!host.whepUrl) {
      startSnapshotFallback(host, tk);
      return;
    }
    try {
      pc = new RTCPeerConnection({ iceServers: [] });
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.ontrack = (ev) => {
        if (ev.streams && ev.streams[0]) video.srcObject = ev.streams[0];
        else video.srcObject = new MediaStream([ev.track]);
      };
      pc.onconnectionstatechange = () => {
        if (!pc) return;
        const st = pc.connectionState;
        modeBadge.textContent = `webrtc: ${st}`;
        modeBadge.className = `pill ${st === 'connected' ? 'ok' : st === 'failed' || st === 'disconnected' ? 'warn' : ''}`;
        if (st === 'connected') setStatus('WebRTC H.264 직결 연결됨 (브라우저↔M1, 서버 무경유)');
        if (st === 'failed') {
          setStatus('WebRTC 연결 실패 → 스냅샷 폴백 자동 전환');
          startSnapshotFallback(host, tk);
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
      setStatus('WHEP 시그널링 완료 · ICE 협상 중…');
    } catch (err) {
      setStatus(`WebRTC 실패(${err.message}) → 스냅샷 폴백 전환`);
      startSnapshotFallback(host, tk);
    }
  }

  function openInputWs(host, tk) {
    closeInputWs();
    if (!host.inputWsUrl) return;
    const sep = host.inputWsUrl.includes('?') ? '&' : '?';
    inputWs = new WebSocket(`${host.inputWsUrl}${sep}ticket=${encodeURIComponent(tk)}&fencingToken=${fencingToken}`);
    inputWs.onopen = () => setStatus('제어 채널 연결됨 (입력 임대 활성)');
    inputWs.onmessage = (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (!d.ok && d.error === 'accessibility_not_trusted') {
          setBanner('보기 전용: M1 시스템 설정 → 개인정보 보호 → 손쉬운 사용 허용 필요', true);
        } else if (!d.ok && (d.error === 'stale_fencing_token' || d.error === 'human_takeover_active')) {
          setBanner(`입력 차단: ${d.error}`, true);
        }
      } catch {}
    };
    inputWs.onclose = () => { inputWs = null; };
  }

  function sendInput(payload) {
    if (!controlling || !inputWs || inputWs.readyState !== 1) return;
    inputWs.send(JSON.stringify({ ...payload, fencingToken }));
  }

  async function issueAndConnect(role = 'viewer') {
    await refreshHosts();
    const nodeId = hostSelect.value;
    if (!nodeId) { setStatus('등록된 스트림 호스트가 없습니다'); return; }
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

    if (modeSelect.value === 'snapshot') startSnapshotFallback(data.host, ticket);
    else await startWebRtc(data.host, ticket);

    if (controlling) openInputWs(data.host, ticket);
    else closeInputWs();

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
    const target = modeSelect.value === 'snapshot' ? snap : video;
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

  const mouseBtnName = (b) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left');
  let lastMove = 0;
  stage.addEventListener('pointermove', (ev) => {
    const now = performance.now();
    if (now - lastMove < 20) return;
    lastMove = now;
    const p = normalizedCoords(ev);
    sendInput({ cmd: 'move', x: p.x, y: p.y });
  });
  stage.addEventListener('pointerdown', (ev) => {
    stage.focus();
    const p = normalizedCoords(ev);
    sendInput({ cmd: 'down', x: p.x, y: p.y, button: mouseBtnName(ev.button) });
  });
  stage.addEventListener('pointerup', (ev) => {
    const p = normalizedCoords(ev);
    sendInput({ cmd: 'up', x: p.x, y: p.y, button: mouseBtnName(ev.button) });
  });
  stage.addEventListener('contextmenu', (ev) => { if (controlling) ev.preventDefault(); });
  stage.addEventListener('wheel', (ev) => {
    if (!controlling) return;
    ev.preventDefault();
    sendInput({ cmd: 'wheel', dx: -Math.round(ev.deltaX), dy: -Math.round(ev.deltaY) });
  }, { passive: false });
  stage.addEventListener('keydown', (ev) => {
    if (!controlling) return;
    const code = MAC_KEY_CODES[ev.code];
    if (code !== undefined) {
      ev.preventDefault();
      sendInput({ cmd: 'key', code, down: true });
    }
  });
  stage.addEventListener('keyup', (ev) => {
    if (!controlling) return;
    const code = MAC_KEY_CODES[ev.code];
    if (code !== undefined) {
      ev.preventDefault();
      sendInput({ cmd: 'key', code, down: false });
    }
  });
  typeBar.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = typeInput.value;
    if (!text) return;
    sendInput({ cmd: 'type', text });
    typeInput.value = '';
    stage.focus();
  });

  btnConnect.onclick = () => issueAndConnect(controlling ? 'human' : 'viewer');
  modeSelect.onchange = () => { if (activeHost && ticket) { if (modeSelect.value === 'snapshot') startSnapshotFallback(activeHost, ticket); else startWebRtc(activeHost, ticket); } };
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

  setInterval(async () => {
    if (!pc || pc.connectionState !== 'connected') { statsText.textContent = ''; return; }
    try {
      const rep = await pc.getStats();
      rep.forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          statsText.textContent = `${s.frameWidth || '?'}×${s.frameHeight || '?'} · ${s.framesPerSecond || 0}fps · ${(s.bytesReceived / 1e6).toFixed(1)}MB`;
        }
      });
    } catch {}
  }, 1500);

  refreshHosts().then(() => { if (qs.get('autoconnect') === '1' && hosts.length) issueAndConnect('viewer'); });
  pollTimer = setInterval(refreshHosts, 4000);
})();
