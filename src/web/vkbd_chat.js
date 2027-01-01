// Zero-dependency Virtual Special Keypad dock & AI Remote Assistant drawer.
// Unified across AGENT (WebRTC/relay), VNC, RDP, and SSH tiles.

const AI_MODE_KEY = 'kh_ai_mode';

export function initVkbdAndChat(bridge) {
  const {
    base = '',
    getActiveTile,
    listHostsSummary,
    openHostByKey,
    setPreset,
    sendToTile,
    toggleTileTouchMode,
    openOsKeyboard,
    topStatus = () => {},
  } = bridge;

  // ---------------------------------------------------------------- Virtual Special Keypad
  const vkbd = document.getElementById('vkbd');
  const btnVkbd = document.getElementById('btn-vkbd');
  const vkbdFrow = document.getElementById('vkbd-frow');
  const vkbdInput = document.getElementById('vkbd-text-input');
  const vkbdSend = document.getElementById('vkbd-text-send');
  const vkbdSendEnter = document.getElementById('vkbd-text-enter');
  const vkbdTouchBtn = document.getElementById('vkbd-touch');
  const vkbdFnBtn = document.getElementById('vkbd-fn');
  const vkbdTarget = document.getElementById('vkbd-target');

  // 0 = off, 1 = latched (one-shot), 2 = locked
  const mods = { ctrl: 0, alt: 0, meta: 0, shift: 0 };
  let lastModTap = { ctrl: 0, alt: 0, meta: 0, shift: 0 };

  function updateModButtons() {
    if (!vkbd) return;
    for (const m of Object.keys(mods)) {
      const btn = vkbd.querySelector(`[data-mod="${m}"]`);
      if (!btn) continue;
      btn.classList.toggle('latched', mods[m] === 1);
      btn.classList.toggle('locked', mods[m] === 2);
      btn.setAttribute('aria-pressed', mods[m] > 0 ? 'true' : 'false');
    }
  }

  function clearLatchedMods() {
    let changed = false;
    for (const m of Object.keys(mods)) {
      if (mods[m] === 1) { mods[m] = 0; changed = true; }
    }
    if (changed) updateModButtons();
  }

  function activeModList() {
    return Object.keys(mods).filter((m) => mods[m] > 0);
  }

  function refreshTargetLabel() {
    const rt = getActiveTile?.();
    if (vkbdTarget) {
      if (!rt) vkbdTarget.textContent = '대상 없음';
      else {
        const name = rt.conn?.label || rt.conn?.name || rt.conn?.host || rt.conn?.nodeId || 'host';
        vkbdTarget.textContent = `${name} [${rt.kind.toUpperCase()}]${rt.kind !== 'ssh' && rt.state.viewOnly ? ' · 읽기전용' : ''}`;
      }
    }
    if (vkbdTouchBtn && rt) {
      const isTouch = rt.kind === 'agent'
        ? rt.client?.inputMode === 'touch'
        : Boolean(rt.touchMode);
      vkbdTouchBtn.textContent = isTouch ? '👆 터치' : '🖱️ 마우스';
      vkbdTouchBtn.hidden = rt.kind === 'ssh';
    }
    if (chatTargetEl) {
      if (!rt) chatTargetEl.textContent = '대상: 없음 (전체 컨텍스트)';
      else {
        const name = rt.conn?.label || rt.conn?.name || rt.conn?.host || rt.conn?.nodeId || 'host';
        chatTargetEl.textContent = `대상: ${name} (${rt.kind.toUpperCase()})`;
      }
    }
  }

  function setVkbdOpen(open) {
    if (!vkbd) return;
    vkbd.hidden = !open;
    document.body.classList.toggle('vkbd-open', open);
    btnVkbd?.classList.toggle('active', open);
    if (open) refreshTargetLabel();
  }

  btnVkbd?.addEventListener('click', () => setVkbdOpen(Boolean(vkbd?.hidden)));
  document.getElementById('vkbd-close')?.addEventListener('click', () => setVkbdOpen(false));
  document.getElementById('vkbd-oskbd')?.addEventListener('click', () => {
    const rt = getActiveTile?.();
    if (!rt) { topStatus('먼저 원격 타일을 선택하세요'); return; }
    openOsKeyboard?.(rt);
  });
  document.getElementById('vkbd-blur')?.addEventListener('click', () => {
    vkbdInput?.blur?.();
    const rt = getActiveTile?.();
    if (rt?.kind === 'agent') rt.client?.setNativeKeyboard?.(false);
    document.activeElement?.blur?.();
  });
  document.getElementById('chat-kbd-close')?.addEventListener('click', () => {
    chatInput?.blur?.();
    document.activeElement?.blur?.();
  });

  vkbd?.querySelectorAll('[data-mod]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.mod;
      if (!m || !(m in mods)) return;
      const now = Date.now();
      if (mods[m] === 0) mods[m] = 1;
      else if (mods[m] === 1 && now - lastModTap[m] < 450) mods[m] = 2;
      else mods[m] = 0;
      lastModTap[m] = now;
      updateModButtons();
    });
  });

  vkbd?.querySelectorAll('[data-vkey]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rt = getActiveTile?.();
      if (!rt) { topStatus('먼저 원격 타일을 선택하세요'); return; }
      const key = btn.dataset.vkey;
      const modList = activeModList();
      if (key === 'CAD') {
        sendToTile(rt, { action: 'send_key', mods: ['ctrl', 'alt'], key: 'Delete' });
      } else {
        sendToTile(rt, { action: 'send_key', mods: modList, key });
      }
      clearLatchedMods();
    });
  });

  vkbdFnBtn?.addEventListener('click', () => {
    if (!vkbdFrow) return;
    const nextOpen = vkbdFrow.hidden;
    vkbdFrow.hidden = !nextOpen;
    vkbdFnBtn.classList.toggle('active', nextOpen);
  });

  vkbdTouchBtn?.addEventListener('click', () => {
    const rt = getActiveTile?.();
    if (!rt) { topStatus('먼저 원격 타일을 선택하세요'); return; }
    const isTouch = toggleTileTouchMode(rt);
    vkbdTouchBtn.textContent = isTouch ? '👆 터치' : '🖱️ 마우스';
    topStatus(isTouch ? '👆 터치 트랙패드 모드' : '🖱️ 직접 마우스 모드');
  });

  function dispatchVkbdText(withEnter) {
    const rt = getActiveTile?.();
    if (!rt) { topStatus('먼저 원격 타일을 선택하세요'); return; }
    const text = vkbdInput?.value || '';
    if (!text && !withEnter) return;
    sendToTile(rt, { action: 'type_text', text, enter: withEnter });
    if (vkbdInput) vkbdInput.value = '';
  }

  vkbdSend?.addEventListener('click', () => dispatchVkbdText(false));
  vkbdSendEnter?.addEventListener('click', () => dispatchVkbdText(true));
  vkbdInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      dispatchVkbdText(true);
    }
  });

  // ---------------------------------------------------------------- AI Assistant Chat Drawer
  const chatDrawer = document.getElementById('chat-drawer');
  const btnChat = document.getElementById('btn-chat');
  const chatClose = document.getElementById('chat-close');
  const chatMsgsEl = document.getElementById('chat-messages');
  const chatForm = document.getElementById('chat-form');
  const chatInput = document.getElementById('chat-input');
  const chatSendBtn = document.getElementById('chat-send');
  const chatModeSel = document.getElementById('chat-mode');
  const chatBrandEl = document.getElementById('chat-brand');
  const chatTargetEl = document.getElementById('chat-target');
  const chatClearBtn = document.getElementById('chat-clear');

  let statusLoaded = false;
  let assistantEnabled = true;
  let history = [];
  let busy = false;

  async function ensureStatus() {
    if (statusLoaded) return;
    try {
      const r = await fetch(`${base}/api/assistant/status`);
      if (!r.ok) throw new Error(`http_${r.status}`);
      const d = await r.json();
      statusLoaded = true;
      if (d?.brand) {
        if (chatBrandEl) chatBrandEl.textContent = d.brand;
        if (btnChat) { btnChat.textContent = `💬 ${d.brand}`; btnChat.title = `${d.brand} 원격 어시스턴트 열기/닫기`; }
        if (chatDrawer) chatDrawer.setAttribute('aria-label', `${d.brand} 원격 어시스턴트`);
        if (chatInput) chatInput.placeholder = `${d.brand}에게 원격 제어 질문…`;
      }
      assistantEnabled = Boolean(d?.enabled);
      if (chatModeSel && Array.isArray(d?.modes) && d.modes.length) {
        const saved = (() => { try { return localStorage.getItem(AI_MODE_KEY); } catch { return ''; } })();
        chatModeSel.innerHTML = '';
        for (const m of d.modes) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.label;
          opt.title = m.desc || '';
          chatModeSel.appendChild(opt);
        }
        if (saved && d.modes.some((m) => m.id === saved)) chatModeSel.value = saved;
      }
      if (!assistantEnabled) {
        appendMsg('assistant', '어시스턴트 엔드포인트가 아직 설정되지 않았습니다. 관리자에게 `KEYHELM_LLM_BASE_URL` 설정을 확인해 주세요.');
      }
    } catch {
      appendMsg('assistant', '어시스턴트 상태를 확인하지 못했습니다.');
    }
  }

  function appendMsg(role, text, actions = []) {
    if (!chatMsgsEl) return null;
    const wrap = document.createElement('div');
    wrap.className = `chat-msg ${role}`;
    const body = document.createElement('div');
    body.className = 'chat-msg-body';
    body.textContent = text;
    wrap.appendChild(body);

    if (Array.isArray(actions) && actions.length) {
      const actRow = document.createElement('div');
      actRow.className = 'chat-actions';
      for (const act of actions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chat-act-btn';
        b.textContent = `▶️ ${act.label || act.action}`;
        b.addEventListener('click', () => executeAssistantAction(act));
        actRow.appendChild(b);
      }
      wrap.appendChild(actRow);
    }
    chatMsgsEl.appendChild(wrap);
    chatMsgsEl.scrollTop = chatMsgsEl.scrollHeight;
    return wrap;
  }

  function executeAssistantAction(act) {
    if (!act) return;
    if (act.action === 'open_host') {
      openHostByKey(act.hostKey);
      return;
    }
    if (act.action === 'set_preset') {
      setPreset(act.preset);
      return;
    }
    const rt = getActiveTile?.();
    if (!rt) {
      topStatus('먼저 실행할 원격 타일을 선택하세요');
      return;
    }
    sendToTile(rt, act);
    topStatus(`실행: ${act.label || act.action}`);
  }

  function collectContext() {
    const rt = getActiveTile?.();
    const hosts = (listHostsSummary?.() || []).slice(0, 20);
    return {
      activeHost: rt ? {
        name: rt.conn?.label || rt.conn?.name || rt.conn?.host || rt.conn?.nodeId || '',
        kind: rt.kind,
        os: rt.conn?.os || '',
        resolution: rt.state.mediaW && rt.state.mediaH ? `${rt.state.mediaW}x${rt.state.mediaH}` : '',
        viewOnly: Boolean(rt.state.viewOnly),
      } : null,
      hosts,
    };
  }

  async function sendChat(text) {
    const prompt = String(text || '').trim();
    if (!prompt || busy) return;
    await ensureStatus();
    if (!assistantEnabled) return;
    busy = true;
    if (chatSendBtn) chatSendBtn.disabled = true;
    history.push({ role: 'user', content: prompt });
    appendMsg('user', prompt);
    if (chatInput) chatInput.value = '';
    const pending = appendMsg('assistant', '생각 중…');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 45_000);
    try {
      const mode = chatModeSel?.value || chatModeSel?.options?.[0]?.value || 'default';
      const r = await fetch(`${base}/api/assistant/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({
          mode,
          messages: history.slice(-12),
          context: collectContext(),
        }),
      });
      const d = await r.json().catch(() => ({}));
      pending?.remove();
      if (!r.ok || !d.ok) {
        appendMsg('assistant', `요청 실패 (${d.error || r.status}). 잠시 후 다시 시도해 주세요.`);
      } else {
        const reply = d.reply || '응답 없음';
        history.push({ role: 'assistant', content: reply });
        appendMsg('assistant', reply, d.actions || []);
      }
    } catch (err) {
      pending?.remove();
      appendMsg('assistant', err?.name === 'AbortError'
        ? '응답 시간이 초과되었습니다(45초). 잠시 후 다시 시도해 주세요.'
        : '네트워크 오류로 응답을 받지 못했습니다.');
    } finally {
      clearTimeout(timer);
      busy = false;
      if (chatSendBtn) chatSendBtn.disabled = false;
      chatInput?.focus?.();
    }
  }

  function setChatOpen(open) {
    if (!chatDrawer) return;
    chatDrawer.hidden = !open;
    btnChat?.classList.toggle('active', open);
    if (open) {
      refreshTargetLabel();
      ensureStatus();
      setTimeout(() => chatInput?.focus?.(), 60);
    }
  }

  btnChat?.addEventListener('click', () => setChatOpen(Boolean(chatDrawer?.hidden)));
  chatClose?.addEventListener('click', () => setChatOpen(false));
  chatModeSel?.addEventListener('change', () => {
    try { localStorage.setItem(AI_MODE_KEY, chatModeSel.value); } catch {}
  });
  chatClearBtn?.addEventListener('click', () => {
    history = [];
    if (chatMsgsEl) chatMsgsEl.innerHTML = '';
    appendMsg('assistant', '대화를 초기화했습니다. 원격 제어 명령·단축키·화면 배치를 무엇이든 물어보세요.');
  });
  chatDrawer?.querySelectorAll('[data-quick]').forEach((b) => {
    b.addEventListener('click', () => sendChat(b.dataset.quick));
  });
  chatForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    sendChat(chatInput?.value || '');
  });

  // Initial welcome bubble
  appendMsg('assistant', '원격 호스트 요약, SSH 명령어/단축키 추천, 가로·세로 자동 배치까지 도와드릴게요. 추천 실행 버튼은 직접 눌러야 동작합니다.');

  return { refreshTargetLabel, setVkbdOpen, setChatOpen };
}
