// KeyHelm 통합 원격 콘솔 — VNC · SSH · RDP 연결 관리 + 다중 화면 자유 레이아웃 월 + 뷰온리 제어.
// 외부 의존성 없음.
import { RfbClient, keysymForEvent, RFB_BUTTON } from './rfb_client.js';
import { SshTermClient } from './ssh_term.js';

const BASE = location.pathname.startsWith('/remote') ? '/remote' : '';
const DEFAULT_PORTS = { vnc: 5900, ssh: 22, rdp: 3389 };

const STORAGE_KEY = 'keyhelm.wall.v1';
const DEFAULT_WALL = () => ({ preset: '2x2', tiles: [], z: 1, maxTileId: null });

const $ = (sel, root = document) => root.querySelector(sel);

const wallEl = $('#wall');
const wallEmptyEl = $('#wall-empty');
const sidebarEl = $('#sidebar');
const streamListEl = $('#stream-list');
const streamCountEl = $('#stream-count');
const connListEl = $('#conn-list');
const connCountEl = $('#conn-count');
const emptyConnEl = $('#empty-connections');
const topStatusEl = $('#top-status');
const globalVoBtn = $('#btn-global-viewonly');
const dialogEl = $('#conn-dialog');
const formEl = $('#conn-form');
const dialogErrorEl = $('#dialog-error');
const field = (name) => formEl.elements.namedItem(name);

let connections = [];
let streamHosts = [];
let wallState = DEFAULT_WALL();
const tiles = new Map(); // tileId -> runtime
let editingId = null;
let serverSaveTimer = null;
let statusTimer = null;

// ---------------------------------------------------------------- utilities

async function apiFetch(url, opts = {}) {
  const init = { method: opts.method || 'GET', headers: { ...(opts.headers || {}) } };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = opts.body;
  }
  const res = await fetch(url, init);
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error((data && data.error) || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data || {};
}

function topStatus(text) {
  topStatusEl.textContent = text || '';
  clearTimeout(statusTimer);
  if (text) statusTimer = setTimeout(() => { topStatusEl.textContent = ''; }, 4000);
}

function errorLabel(code, message) {
  switch (code) {
    case 'authentication_failed': return '인증 실패 — 암호를 확인하세요';
    case 'password_required': return '암호 필요 — 연결 수정에서 암호를 입력하세요';
    case 'ECONNREFUSED': return '대상 VNC 서버에 연결할 수 없습니다 (연결 거부)';
    case 'ENOTFOUND': return '호스트를 찾을 수 없습니다';
    case 'EHOSTUNREACH': case 'ENETUNREACH': return '대상 호스트에 도달할 수 없습니다';
    case 'connect_timeout': case 'upstream_timeout': return '연결 시간 초과 — 대상 서버 응답 없음';
    case 'upstream_closed': case 'disconnected_before_connect': return '연결이 끊어졌습니다';
    case 'bad_rfb_banner': return 'VNC(RFB) 서버가 아닙니다';
    case 'unsupported_security_types': case 'unsupported_security_type': return '지원하지 않는 VNC 인증 방식입니다';
    case 'server_refused': return `VNC 서버가 연결을 거부했습니다${message ? ` (${message})` : ''}`;
    case 'ssh_username_required': return 'SSH 사용자명을 입력하세요';
    case 'ssh_credentials_required': return 'SSH 비밀번호 또는 개인키가 필요합니다';
    case 'rdp_capacity_full': return '동시 RDP 세션 한도를 초과했습니다';
    case 'rdp_closed': return 'RDP 세션이 종료되었습니다 (주소·포트·계정 확인)';
    default: return message || code || '연결 오류';
  }
}

// ---------------------------------------------------------------- connections

async function loadStreams() {
  try {
    const data = await apiFetch(`${BASE}/api/streams`);
    streamHosts = Array.isArray(data.hosts || data.streams) ? (data.hosts || data.streams) : [];
  } catch {
    streamHosts = [];
  }
  renderStreams();
}

function renderStreams() {
  if (!streamListEl || !streamCountEl) return;
  streamCountEl.textContent = String(streamHosts.length);
  streamListEl.innerHTML = '';
  if (!streamHosts.length) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.style.cssText = 'font-size:12px;padding:6px 4px;';
    empty.textContent = '등록된 실시간 호스트 없음';
    streamListEl.appendChild(empty);
    return;
  }
  for (const h of streamHosts) {
    const online = h.status ? h.status === 'online' : (h.online !== false);
    const item = document.createElement('div');
    item.className = 'conn-item';
    item.dataset.streamId = h.nodeId;

    const nameRow = document.createElement('div');
    nameRow.className = 'conn-name';
    const dot = document.createElement('span');
    dot.className = `led-dot${online ? ' on' : ''}`;
    nameRow.appendChild(dot);
    const nameSpan = document.createElement('span');
    nameSpan.textContent = h.label || h.nodeId;
    nameRow.appendChild(nameSpan);
    const badge = document.createElement('span');
    badge.className = 'badge stream';
    badge.textContent = h.mode === 'webrtc-avfoundation' ? `${h.fps || 30}FPS` : 'LIVE';
    nameRow.appendChild(badge);

    const meta = document.createElement('div');
    meta.className = 'conn-meta';
    meta.textContent = `${h.os || 'host'} · ${h.resolution || '-'} · SC:${h.screenCaptureReady ? 'OK' : 'X'} AX:${h.accessibilityReady ? 'OK' : 'X'}`;

    const actions = document.createElement('div');
    actions.className = 'conn-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'primary';
    openBtn.textContent = '열기';
    openBtn.addEventListener('click', () => openStreamHost(h));
    const pop = document.createElement('a');
    pop.href = `${BASE}/stream?nodeId=${encodeURIComponent(h.nodeId)}&autoconnect=1`;
    pop.target = '_blank';
    pop.rel = 'noopener';
    pop.className = 'nav-link';
    pop.style.cssText = 'padding:3px 8px;font-size:11px;';
    pop.textContent = '새 창';
    actions.append(openBtn, pop);

    item.append(nameRow, meta, actions);
    streamListEl.appendChild(item);
  }
}

function openStreamHost(h) {
  if (!h) return;
  const key = `stream:${h.nodeId}`;
  const existing = [...tiles.values()].find((rt) => rt.state.connectionId === key);
  if (existing) {
    existing.state.z = ++wallState.z;
    existing.el.style.zIndex = String(existing.state.z);
    topStatus(`이미 열려 있음: ${h.label || h.nodeId}`);
    return;
  }
  const n = wallState.tiles.length;
  const state = {
    id: `t_${Math.random().toString(36).slice(2, 9)}`,
    connectionId: key,
    x: Math.min(0.5, 0.05 + (n % 5) * 0.04),
    y: Math.min(0.5, 0.05 + (n % 5) * 0.04),
    w: 0.48,
    h: 0.48,
    viewOnly: true,
    z: ++wallState.z,
  };
  wallState.tiles.push(state);
  if (wallState.preset !== 'free') applyGridPositions();
  createTileEl(state, { id: key, name: h.label || h.nodeId, protocol: 'stream', host: h.nodeId, port: 0, nodeId: h.nodeId, os: h.os, fps: h.fps });
  applyAllTileGeometry();
  saveLayoutLocal();
}

function openAllStreams() {
  for (const h of streamHosts) openStreamHost(h);
}

async function loadConnections() {
  try {
    const data = await apiFetch(`${BASE}/api/connections`);
    connections = Array.isArray(data.connections) ? data.connections : [];
  } catch (e) {
    connections = [];
    topStatus(`연결 목록을 불러오지 못했습니다: ${e.message}`);
  }
  renderConnections();
}

function renderConnections() {
  connCountEl.textContent = String(connections.length);
  connListEl.innerHTML = '';
  emptyConnEl.hidden = connections.length > 0;
  connListEl.hidden = connections.length === 0;

  for (const conn of connections) {
    const item = document.createElement('div');
    item.className = 'conn-item';
    item.dataset.id = conn.id;

    const nameRow = document.createElement('div');
    nameRow.className = 'conn-name';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = conn.name || `${conn.host}:${conn.port}`;
    nameRow.appendChild(nameSpan);
    const badge = document.createElement('span');
    const proto = (conn.protocol || 'vnc').toLowerCase();
    badge.className = `badge ${proto}`;
    badge.textContent = proto.toUpperCase();
    nameRow.appendChild(badge);

    const addr = document.createElement('div');
    addr.className = 'conn-addr';
    addr.textContent = `${conn.username ? `${conn.username}@` : ''}${conn.host}:${conn.port}`;

    const meta = document.createElement('div');
    meta.className = 'conn-meta';
    if (proto !== 'ssh') {
      const voSpan = document.createElement('span');
      voSpan.textContent = conn.viewOnly ? '👁️ 기본 읽기 전용' : '🖱️ 기본 제어 가능';
      meta.appendChild(voSpan);
    }
    const authSpan = document.createElement('span');
    authSpan.textContent = conn.hasPrivateKey
      ? '🗝️ 개인키 저장됨'
      : (conn.hasPassword ? '🔒 암호 저장됨' : '인증 정보 없음');
    meta.appendChild(authSpan);
    if (conn.group) {
      const g = document.createElement('span');
      g.textContent = `📁 ${conn.group}`;
      meta.appendChild(g);
    }
    if (conn.note) {
      const n = document.createElement('span');
      n.textContent = `📝 ${conn.note}`;
      meta.appendChild(n);
    }

    const actions = document.createElement('div');
    actions.className = 'conn-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'primary';
    openBtn.textContent = '열기';
    openBtn.title = '관제 월에 이 연결을 타일로 엽니다';
    openBtn.addEventListener('click', () => openConnection(conn));
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = '수정';
    editBtn.addEventListener('click', () => openDialog(conn));
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger';
    delBtn.textContent = '삭제';
    delBtn.addEventListener('click', () => deleteConnection(conn));
    actions.append(openBtn, editBtn, delBtn);
    if (proto === 'rdp') {
      const rdpDl = document.createElement('a');
      rdpDl.href = `${BASE}/api/connections/${encodeURIComponent(conn.id)}/rdp-file`;
      rdpDl.className = 'nav-link';
      rdpDl.style.padding = '3px 7px';
      rdpDl.style.fontSize = '11px';
      rdpDl.textContent = '.rdp';
      rdpDl.title = '로컬 Windows/Mac RDP 클라이언트 파일 다운로드';
      actions.appendChild(rdpDl);
    }

    item.append(nameRow, addr, meta, actions);
    connListEl.appendChild(item);
  }
}

function syncDialogFields(isEdit = false, conn = null) {
  const proto = (field('protocol').value || 'vnc').toLowerCase();
  const isSsh = proto === 'ssh';
  const isRdp = proto === 'rdp';
  const authType = field('authType').value || 'password';
  $('#user-row').hidden = !(isSsh || isRdp);
  $('#domain-wrap').hidden = !isRdp;
  $('#auth-type-row').hidden = !isSsh;
  $('#key-row').hidden = !(isSsh && authType === 'key');
  $('#pw-row').hidden = (isSsh && authType === 'key');
  $('#ignore-cert-row').hidden = !isRdp;
  $('#vo-row').hidden = isSsh;
  $('#clear-pw-row').hidden = !(isEdit && conn && conn.hasPassword && !(isSsh && authType === 'key'));
  $('#clear-key-row').hidden = !(isEdit && conn && conn.hasPrivateKey && isSsh && authType === 'key');
}

function openDialog(conn = null) {
  editingId = conn ? conn.id : null;
  $('#dialog-title').textContent = conn ? '원격 연결 수정' : '원격 연결 추가';
  formEl.reset();
  const proto = (conn?.protocol || 'vnc').toLowerCase();
  field('name').value = conn?.name || '';
  field('host').value = conn?.host || '';
  field('protocol').value = proto;
  field('port').value = conn?.port || DEFAULT_PORTS[proto] || 5900;
  field('username').value = conn?.username || '';
  field('domain').value = conn?.domain || '';
  field('authType').value = conn?.authType || 'password';
  field('ignoreCert').checked = conn ? conn.ignoreCert !== false : true;
  field('group').value = conn?.group || '';
  field('note').value = conn?.note || '';
  field('viewOnly').checked = conn ? Boolean(conn.viewOnly) : (proto !== 'ssh');
  field('password').value = '';
  field('password').placeholder = conn && conn.hasPassword ? '비워두면 기존 암호 유지' : '선택';
  field('privateKey').value = '';
  field('privateKey').placeholder = conn && conn.hasPrivateKey ? '비워두면 기존 개인키 유지' : '-----BEGIN OPENSSH PRIVATE KEY-----';
  field('clearPassword').checked = false;
  field('clearPrivateKey').checked = false;
  syncDialogFields(Boolean(conn), conn);
  dialogErrorEl.hidden = true;
  dialogEl.showModal();
  field('host').focus();
}

function showDialogError(msg) {
  dialogErrorEl.textContent = msg;
  dialogErrorEl.hidden = false;
}

async function submitDialog(ev) {
  ev.preventDefault();
  const host = field('host').value.trim();
  if (!host) { showDialogError('주소를 입력하세요.'); return; }
  const protocol = (field('protocol').value || 'vnc').toLowerCase();
  const port = Number(field('port').value || DEFAULT_PORTS[protocol] || 5900);
  if (!Number.isInteger(port) || port < 1 || port > 65535) { showDialogError('포트는 1–65535 사이의 정수여야 합니다.'); return; }
  const payload = {
    name: field('name').value.trim(),
    host,
    port,
    protocol,
    username: field('username').value.trim(),
    domain: field('domain').value.trim(),
    authType: field('authType').value || 'password',
    ignoreCert: field('ignoreCert').checked,
    group: field('group').value.trim(),
    note: field('note').value.trim(),
    viewOnly: protocol === 'ssh' ? false : field('viewOnly').checked,
  };
  const pw = field('password').value;
  const pk = field('privateKey').value;
  if (editingId) {
    if (field('clearPassword').checked) payload.clearPassword = true;
    else if (pw.length > 0) payload.password = pw;
    if (field('clearPrivateKey').checked) payload.clearPrivateKey = true;
    else if (pk.trim().length > 0) payload.privateKey = pk;
  } else {
    if (pw.length > 0) payload.password = pw;
    if (pk.trim().length > 0) payload.privateKey = pk;
  }
  try {
    const res = editingId
      ? await apiFetch(`${BASE}/api/connections/${encodeURIComponent(editingId)}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await apiFetch(`${BASE}/api/connections`, { method: 'POST', body: JSON.stringify(payload) });
    const saved = res.connection;
    dialogEl.close();
    await loadConnections();
    topStatus(editingId ? `연결 수정됨: ${saved.name}` : `연결 추가됨: ${saved.name}`);
    // 적용 대상 타일이 있으면 새 설정으로 재연결
    if (editingId) {
      for (const rt of tiles.values()) {
        if (rt.state.connectionId === saved.id) {
          rt.conn = saved;
          renderTileHeader(rt, rt.state);
          connectTile(rt);
        }
      }
    }
  } catch (e) {
    showDialogError(`저장 실패: ${errorLabel(e.message, e.message)}`);
  }
}

async function deleteConnection(conn) {
  const openCount = wallState.tiles.filter((t) => t.connectionId === conn.id).length;
  const msg = openCount > 0
    ? `'${conn.name || conn.host}' 연결을 삭제할까요? 열려 있는 타일 ${openCount}개도 닫힙니다.`
    : `'${conn.name || conn.host}' 연결을 삭제할까요?`;
  if (!window.confirm(msg)) return;
  try {
    await apiFetch(`${BASE}/api/connections/${encodeURIComponent(conn.id)}`, { method: 'DELETE' });
    for (const t of [...wallState.tiles]) {
      if (t.connectionId === conn.id) closeTile(t.id, { skipSave: true });
    }
    saveLayoutLocal();
    await loadConnections();
    topStatus(`연결 삭제됨: ${conn.name || conn.host}`);
  } catch (e) {
    topStatus(`삭제 실패: ${e.message}`);
  }
}

// ---------------------------------------------------------------- layout persistence

function saveLayoutLocal() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ wall: wallState })); } catch {}
  clearTimeout(serverSaveTimer);
  serverSaveTimer = setTimeout(() => {
    apiFetch(`${BASE}/api/layouts`, { method: 'PUT', body: JSON.stringify({ wall: wallState }) }).catch(() => {});
  }, 400);
}

function sanitizeLoadedWall(wall) {
  const out = DEFAULT_WALL();
  if (!wall || typeof wall !== 'object') return out;
  const presets = new Set(['1x1', '2x2', '3x3', 'free']);
  out.preset = presets.has(wall.preset) ? wall.preset : 'free';
  out.z = Number.isFinite(Number(wall.z)) ? Number(wall.z) : 1;
  out.maxTileId = typeof wall.maxTileId === 'string' ? wall.maxTileId : null;
  const seen = new Set();
  const list = Array.isArray(wall.tiles) ? wall.tiles : [];
  for (const t of list.slice(0, 64)) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.id !== 'string' || typeof t.connectionId !== 'string') continue;
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : d);
    const x = clamp(t.x, 0, 1, 0.05);
    const y = clamp(t.y, 0, 1, 0.05);
    const w = clamp(t.w, 0.05, 1 - x, 0.45);
    const h = clamp(t.h, 0.05, 1 - y, 0.45);
    out.tiles.push({
      id: t.id,
      connectionId: t.connectionId,
      x, y, w, h,
      viewOnly: t.viewOnly !== false,
      z: Number.isFinite(Number(t.z)) ? Number(t.z) : (++out.z),
    });
  }
  return out;
}

async function loadLayout() {
  let wall = null;
  try {
    const data = await apiFetch(`${BASE}/api/layouts`);
    if (data.layout && data.layout.wall) wall = data.layout.wall;
  } catch {}
  if (!wall) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) wall = JSON.parse(raw)?.wall;
    } catch {}
  }
  wallState = sanitizeLoadedWall(wall);
}

// ---------------------------------------------------------------- wall geometry

function updatePresetButtons() {
  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === wallState.preset);
  });
}

function applyGridPositions() {
  const n = wallState.tiles.length;
  if (!n) return;
  const cols = Number(String(wallState.preset)[0]) || 1;
  const rows = Math.max(cols, Math.ceil(n / cols));
  const cw = 1 / cols;
  const ch = 1 / rows;
  wallState.tiles.forEach((t, i) => {
    t.x = (i % cols) * cw;
    t.y = Math.floor(i / cols) * ch;
    t.w = cw;
    t.h = ch;
  });
}

function applyAllTileGeometry() {
  for (const t of wallState.tiles) {
    const rt = tiles.get(t.id);
    if (!rt) continue;
    const maximized = wallState.maxTileId === t.id;
    rt.el.classList.toggle('maximized', maximized);
    if (!maximized) {
      rt.el.style.left = `${t.x * 100}%`;
      rt.el.style.top = `${t.y * 100}%`;
      rt.el.style.width = `${t.w * 100}%`;
      rt.el.style.height = `${t.h * 100}%`;
    }
    rt.el.style.zIndex = String(maximized ? 1000 : (t.z || 1));
    renderTileHeader(rt, t);
  }
  wallEmptyEl.hidden = wallState.tiles.length > 0;
  updateGlobalViewOnlyButton();
}

function setPreset(preset) {
  wallState.preset = preset;
  if (preset === 'free') {
    // 현재 배치를 그대로 유지한 채 자유 편집 모드로 전환
  } else {
    wallState.maxTileId = null;
    applyGridPositions();
  }
  updatePresetButtons();
  applyAllTileGeometry();
  saveLayoutLocal();
  topStatus(preset === 'free' ? '자유 배치 — 제목줄을 드래그해 이동, 모서리를 끌어 크기 조절' : `레이아웃 프리셋: ${preset.replace('x', '×')}`);
}

// ---------------------------------------------------------------- tile runtime

function renderTileHeader(rt, t) {
  const conn = rt.conn;
  const nameEl = rt.el.querySelector('.tile-name');
  nameEl.textContent = conn ? `${conn.name || conn.host}` : '(삭제된 연결)';
  nameEl.title = conn ? `${conn.host}:${conn.port}` : '';
  const voBtn = rt.el.querySelector('.tile-vo');
  voBtn.textContent = t.viewOnly ? '👁️ 읽기 전용' : '🖱️ 제어 가능';
  voBtn.title = t.viewOnly ? '읽기 전용 — 클릭하면 제어 허용으로 전환' : '제어 가능 — 클릭하면 읽기 전용으로 전환';
  rt.el.classList.toggle('view-only', t.viewOnly);
  rt.el.classList.toggle('control', !t.viewOnly);
  rt.el.classList.toggle('vo-blocked', t.viewOnly);
}

function createTileEl(state, conn, opts = {}) {
  const el = document.createElement('div');
  el.className = 'tile';
  el.dataset.tileId = state.id;
  el.innerHTML = `
    <div class="tile-bar">
      <span class="tile-led" data-state="connecting" title="연결 상태"></span>
      <span class="tile-name"></span>
      <span class="tile-size"></span>
      <button type="button" class="tile-btn tile-vo" title="뷰온리 전환"></button>
      <button type="button" class="tile-btn tile-max" title="최대화 / 복원 (제목줄 더블클릭)">⛶</button>
      <button type="button" class="tile-btn tile-close" title="타일 닫기">✕</button>
    </div>
    <div class="tile-body">
      <canvas tabindex="0"></canvas>
      <div class="ssh-host" hidden></div>
      <iframe class="stream-frame" hidden allow="clipboard-read; clipboard-write; fullscreen"></iframe>
      <div class="tile-msg" hidden></div>
    </div>
    <div class="tile-resize" title="가로·세로 크기 조절"></div>`;

  const canvas = el.querySelector('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  canvas.width = 640;
  canvas.height = 360;

  const renderer = {
    resize(w, h) {
      if (!w || !h) return;
      canvas.width = w;
      canvas.height = h;
      ctx.imageSmoothingEnabled = false;
    },
    update(u) {
      try { ctx.putImageData(new ImageData(u.pixels, u.width, u.height), u.x, u.y); } catch {}
    },
    copyRect(c) {
      try { ctx.drawImage(canvas, c.srcX, c.srcY, c.width, c.height, c.x, c.y, c.width, c.height); } catch {}
    },
  };

  const rt = {
    id: state.id,
    state,
    conn,
    el,
    canvas,
    ctx,
    renderer,
    client: null,
    heldKeys: new Map(),
    mask: 0,
    lastPointer: { x: 0, y: 0 },
    status: 'connecting',
    reconnectTimer: null,
    reconnectAttempt: 0,
  };
  tiles.set(state.id, rt);
  wallEl.appendChild(el);

  el.querySelector('.tile-vo').addEventListener('click', (e) => { e.stopPropagation(); toggleTileViewOnly(rt.id); });
  el.querySelector('.tile-max').addEventListener('click', (e) => { e.stopPropagation(); toggleMaximize(rt.id); });
  el.querySelector('.tile-close').addEventListener('click', (e) => { e.stopPropagation(); closeTile(rt.id); });
  el.addEventListener('pointerdown', () => {
    if (wallState.maxTileId === state.id) return;
    state.z = ++wallState.z;
    el.style.zIndex = String(state.z);
  }, true);

  setupDrag(rt);
  setupResize(rt);
  setupInput(rt);
  connectTile(rt);
  if (!opts.skipSave) saveLayoutLocal();
  return rt;
}

function openConnection(conn) {
  if (!conn) return;
  const n = wallState.tiles.length;
  const state = {
    id: `t_${Math.random().toString(36).slice(2, 9)}`,
    connectionId: conn.id,
    x: Math.min(0.5, 0.05 + (n % 5) * 0.04),
    y: Math.min(0.5, 0.05 + (n % 5) * 0.04),
    w: 0.45,
    h: 0.45,
    viewOnly: conn.viewOnly !== false,
    z: ++wallState.z,
  };
  wallState.tiles.push(state);
  if (wallState.preset !== 'free') applyGridPositions();
  createTileEl(state, conn);
  applyAllTileGeometry();
  saveLayoutLocal();
}

function closeTile(tileId, opts = {}) {
  const rt = tiles.get(tileId);
  if (!rt) return;
  if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
  disconnectClient(rt);
  rt.el.remove();
  tiles.delete(tileId);
  wallState.tiles = wallState.tiles.filter((t) => t.id !== tileId);
  if (wallState.maxTileId === tileId) wallState.maxTileId = null;
  if (wallState.preset !== 'free') applyGridPositions();
  applyAllTileGeometry();
  if (!opts.skipSave) saveLayoutLocal();
}

function toggleMaximize(tileId) {
  wallState.maxTileId = wallState.maxTileId === tileId ? null : tileId;
  applyAllTileGeometry();
  saveLayoutLocal();
}

const FATAL_CONNECT_ERRORS = new Set([
  'authentication_failed', 'password_required', 'unsupported_security_types', 'unsupported_security_type',
  'unsupported_protocol', 'server_refused', 'bad_rfb_banner', 'bad_server_init',
  'ssh_username_required', 'ssh_credentials_required', 'invalid_ssh_host', 'invalid_rdp_host',
  'rdp_capacity_full', 'rdp_closed',
]);

function disconnectClient(rt) {
  const old = rt.client;
  rt.client = null;
  if (!old) return;
  old.onStatus = () => {};
  old.onEvent = () => {};
  try { old.disconnect(); } catch {}
}

function connectTile(rt) {
  if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
  disconnectClient(rt);
  rt.heldKeys.clear();
  rt.mask = 0;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const kind = (rt.conn.protocol || 'vnc').toLowerCase();
  const sshHost = rt.el.querySelector('.ssh-host');
  const streamFrame = rt.el.querySelector('.stream-frame');
  if (kind === 'stream') {
    rt.el.classList.add('stream');
    rt.el.classList.remove('view-only', 'control', 'vo-blocked');
    rt.canvas.hidden = true;
    sshHost.hidden = true;
    streamFrame.hidden = false;
    const voBtn = rt.el.querySelector('.tile-vo');
    if (voBtn) voBtn.hidden = true;
    const sizeEl = rt.el.querySelector('.tile-size');
    if (sizeEl) sizeEl.textContent = rt.conn.fps ? `${rt.conn.os || ''} ${rt.conn.fps}fps` : (rt.conn.os || 'LIVE');
    const led = rt.el.querySelector('.tile-led');
    if (led) led.dataset.state = 'connected';
    const src = `${BASE}/stream?nodeId=${encodeURIComponent(rt.conn.nodeId)}&embed=1&autoconnect=1`;
    if (streamFrame.getAttribute('src') !== src) streamFrame.setAttribute('src', src);
    rt.client = { disconnect: () => { try { streamFrame.src = 'about:blank'; } catch {} }, onStatus: () => {}, onEvent: () => {} };
    return;
  }
  streamFrame.hidden = true;
  if (kind === 'ssh') {
    rt.canvas.hidden = true;
    sshHost.hidden = false;
    const voBtn = rt.el.querySelector('.tile-vo');
    if (voBtn) voBtn.hidden = true;
    const url = `${proto}//${location.host}${BASE}/api/ssh-proxy?id=${encodeURIComponent(rt.conn.id)}`;
    const client = new SshTermClient({
      url,
      container: sshHost,
      onStatus: (s) => { if (rt.client === client) updateTileStatus(rt, s); },
    });
    rt.client = client;
    client.connect();
    return;
  }
  rt.canvas.hidden = false;
  sshHost.hidden = true;
  const voBtn = rt.el.querySelector('.tile-vo');
  if (voBtn) voBtn.hidden = false;
  const endpoint = kind === 'rdp' ? 'rdp-proxy' : 'vnc-proxy';
  const url = `${proto}//${location.host}${BASE}/api/${endpoint}?id=${encodeURIComponent(rt.conn.id)}&viewOnly=${rt.state.viewOnly ? 1 : 0}`;
  let client;
  client = new RfbClient({
    url,
    renderer: rt.renderer,
    viewOnly: rt.state.viewOnly,
    onStatus: (s) => { if (rt.client === client) updateTileStatus(rt, s); },
    onEvent: (ev) => { if (rt.client === client) handleClientEvent(rt, ev); },
  });
  rt.client = client;
  updateTileStatus(rt, { state: 'connecting', width: rt.canvas.width, height: rt.canvas.height });
  client.connect().catch((e) => {
    if (rt.client === client) updateTileStatus(rt, { state: 'error', code: e.code, message: e.message });
  });
}

function scheduleReconnect(rt) {
  if (rt.reconnectTimer) return;
  if (!tiles.has(rt.id)) return;
  const delay = Math.min(10000, 1000 * (2 ** Math.min(rt.reconnectAttempt, 4)));
  rt.reconnectAttempt += 1;
  const detail = rt.el.querySelector('.tile-msg .msg-detail');
  if (detail) detail.textContent = `${Math.round(delay / 1000)}초 후 자동 재연결…`;
  rt.reconnectTimer = setTimeout(() => {
    rt.reconnectTimer = null;
    if (tiles.has(rt.id)) connectTile(rt);
  }, delay);
}

function updateTileStatus(rt, s) {
  rt.status = s.state;
  const led = rt.el.querySelector('.tile-led');
  const msgEl = rt.el.querySelector('.tile-msg');
  const sizeEl = rt.el.querySelector('.tile-size');
  if (led) led.dataset.state = s.state;

  if (s.state === 'connected') {
    rt.reconnectAttempt = 0;
    if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
    if (sizeEl) sizeEl.textContent = `${s.width}×${s.height}`;
    if (msgEl) msgEl.hidden = true;
    return;
  }
  if (s.state === 'connecting') {
    if (sizeEl) sizeEl.textContent = '연결 중…';
    if (msgEl) msgEl.hidden = true;
    return;
  }
  if (s.state === 'error' || s.state === 'disconnected') {
    if (sizeEl) sizeEl.textContent = s.state === 'error' ? '오류' : '연결 끊김';
    if (!msgEl) return;
    msgEl.hidden = false;
    msgEl.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'msg-title';
    title.textContent = s.state === 'error' ? errorLabel(s.code, s.message) : '연결이 끊어졌습니다';
    const detail = document.createElement('div');
    detail.className = 'msg-detail';
    detail.textContent = s.state === 'error' && s.code ? `code: ${s.code}` : '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary';
    btn.textContent = '지금 다시 연결';
    btn.addEventListener('click', (e) => { e.stopPropagation(); rt.reconnectAttempt = 0; connectTile(rt); });
    msgEl.append(title, detail, btn);
    const fatal = s.state === 'error' && FATAL_CONNECT_ERRORS.has(s.code);
    if (!fatal) scheduleReconnect(rt);
    else if (detail) detail.textContent = `code: ${s.code || ''} — 자동 재연결하지 않습니다`;
  }
}

function handleClientEvent(rt, ev) {
  if (!ev) return;
  if (ev.type === 'resize') {
    const sizeEl = rt.el.querySelector('.tile-size');
    if (sizeEl && rt.status === 'connected') sizeEl.textContent = `${ev.width}×${ev.height}`;
  }
}

function toggleTileViewOnly(tileId, force) {
  const rt = tiles.get(tileId);
  if (!rt) return;
  applyTileViewOnly(rt, force !== undefined ? Boolean(force) : !rt.state.viewOnly);
  applyAllTileGeometry();
  saveLayoutLocal();
}

function applyTileViewOnly(rt, next) {
  const v = Boolean(next);
  rt.state.viewOnly = v;
  rt.client?.setViewOnly(v);
  // 전환 시 로컬 입력 상태 초기화 (제어→읽기 전용 전환 때 서버 프록시가 눌린 키/버튼을 자동 해제)
  rt.heldKeys.clear();
  rt.mask = 0;
}

function updateGlobalViewOnlyButton() {
  if (!globalVoBtn) return;
  const n = wallState.tiles.length;
  const allVO = n > 0 && wallState.tiles.every((t) => t.viewOnly);
  globalVoBtn.classList.toggle('active', allVO);
  globalVoBtn.textContent = allVO ? '👁️ 전체 읽기 전용' : '🖱️ 전체 제어 가능';
  globalVoBtn.title = allVO ? '클릭하면 모든 타일을 제어 가능으로 전환' : '클릭하면 모든 타일을 읽기 전용으로 전환';
}

function toggleGlobalViewOnly() {
  const n = wallState.tiles.length;
  if (n === 0) { topStatus('열려 있는 타일이 없습니다'); return; }
  const allVO = wallState.tiles.every((t) => t.viewOnly);
  const target = !allVO;
  for (const t of wallState.tiles) {
    const rt = tiles.get(t.id);
    if (rt) applyTileViewOnly(rt, target);
  }
  applyAllTileGeometry();
  saveLayoutLocal();
  topStatus(`모든 타일: ${target ? '👁️ 읽기 전용' : '🖱️ 제어 가능'}`);
}

function flashViewOnly(rt) {
  rt.el.classList.remove('vo-flash');
  void rt.el.offsetWidth;
  rt.el.classList.add('vo-flash');
  topStatus('읽기 전용 모드입니다 — 제어하려면 타일의 👁️ 버튼을 누르세요');
}

// ---------------------------------------------------------------- drag & resize

function setupDrag(rt) {
  const bar = rt.el.querySelector('.tile-bar');
  bar.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    if (wallState.maxTileId === rt.id) return;
    e.preventDefault();
    if (wallState.preset !== 'free') {
      wallState.preset = 'free';
      updatePresetButtons();
    }
    const rect = wallEl.getBoundingClientRect();
    const start = { px: e.clientX, py: e.clientY, x: rt.state.x, y: rt.state.y };
    try { bar.setPointerCapture(e.pointerId); } catch {}
    wallEl.classList.add('dragging');
    const onMove = (ev) => {
      const dx = (ev.clientX - start.px) / rect.width;
      const dy = (ev.clientY - start.py) / rect.height;
      rt.state.x = Math.max(0, Math.min(1 - rt.state.w, start.x + dx));
      rt.state.y = Math.max(0, Math.min(1 - rt.state.h, start.y + dy));
      applyAllTileGeometry();
    };
    const onUp = () => {
      wallEl.classList.remove('dragging');
      bar.removeEventListener('pointermove', onMove);
      bar.removeEventListener('pointerup', onUp);
      bar.removeEventListener('pointercancel', onUp);
      rt.state.z = ++wallState.z;
      rt.el.style.zIndex = String(rt.state.z);
      saveLayoutLocal();
    };
    bar.addEventListener('pointermove', onMove);
    bar.addEventListener('pointerup', onUp);
    bar.addEventListener('pointercancel', onUp);
  });
  bar.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    toggleMaximize(rt.id);
  });
}

function setupResize(rt) {
  const handle = rt.el.querySelector('.tile-resize');
  handle.addEventListener('pointerdown', (e) => {
    if (wallState.maxTileId === rt.id) return;
    e.preventDefault();
    e.stopPropagation();
    if (wallState.preset !== 'free') {
      wallState.preset = 'free';
      updatePresetButtons();
    }
    const rect = wallEl.getBoundingClientRect();
    const start = { px: e.clientX, py: e.clientY, w: rt.state.w, h: rt.state.h };
    const minW = Math.min(220 / rect.width, 0.45);
    const minH = Math.min(140 / rect.height, 0.45);
    try { handle.setPointerCapture(e.pointerId); } catch {}
    wallEl.classList.add('dragging');
    const onMove = (ev) => {
      const dw = (ev.clientX - start.px) / rect.width;
      const dh = (ev.clientY - start.py) / rect.height;
      rt.state.w = Math.max(minW, Math.min(1 - rt.state.x, start.w + dw));
      rt.state.h = Math.max(minH, Math.min(1 - rt.state.y, start.h + dh));
      applyAllTileGeometry();
    };
    const onUp = () => {
      wallEl.classList.remove('dragging');
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      saveLayoutLocal();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
}

// ---------------------------------------------------------------- RFB input wiring

function mapPointer(rt, ev) {
  const { canvas } = rt;
  if (!canvas.width || !canvas.height) return null;
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const scale = Math.min(r.width / canvas.width, r.height / canvas.height);
  if (!scale) return null;
  const dw = canvas.width * scale;
  const dh = canvas.height * scale;
  const ox = r.left + (r.width - dw) / 2;
  const oy = r.top + (r.height - dh) / 2;
  const x = Math.max(0, Math.min(canvas.width - 1, Math.floor((ev.clientX - ox) / scale)));
  const y = Math.max(0, Math.min(canvas.height - 1, Math.floor((ev.clientY - oy) / scale)));
  return { x, y };
}

function mouseBit(button) {
  if (button === 0) return RFB_BUTTON.LEFT;
  if (button === 1) return RFB_BUTTON.MIDDLE;
  if (button === 2) return RFB_BUTTON.RIGHT;
  return 0;
}

function releaseInputs(rt) {
  const client = rt.client;
  if (!client) { rt.heldKeys.clear(); rt.mask = 0; return; }
  if (!rt.state.viewOnly) {
    for (const keysym of rt.heldKeys.values()) {
      try { client.sendKey(false, keysym); } catch {}
    }
    if (rt.mask !== 0) {
      try { client.sendPointer(0, rt.lastPointer.x, rt.lastPointer.y); } catch {}
    }
  }
  rt.heldKeys.clear();
  rt.mask = 0;
}

function setupInput(rt) {
  const { canvas } = rt;

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { canvas.focus({ preventScroll: true }); } catch { canvas.focus(); }
    if (rt.state.viewOnly) { flashViewOnly(rt); return; }
    const bit = mouseBit(e.button);
    if (!bit) return;
    rt.mask |= bit;
    const p = mapPointer(rt, e);
    if (p) { rt.lastPointer = p; rt.client?.sendPointer(rt.mask, p.x, p.y); }
  });

  canvas.addEventListener('pointerup', (e) => {
    e.preventDefault();
    const bit = mouseBit(e.button);
    if (bit) rt.mask &= ~bit;
    if (rt.state.viewOnly) return;
    const p = mapPointer(rt, e);
    if (p) { rt.lastPointer = p; rt.client?.sendPointer(rt.mask, p.x, p.y); }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (rt.state.viewOnly) return;
    const p = mapPointer(rt, e);
    if (p) { rt.lastPointer = p; rt.client?.sendPointer(rt.mask, p.x, p.y); }
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (rt.state.viewOnly) { flashViewOnly(rt); return; }
    const p = mapPointer(rt, e);
    if (!p) return;
    rt.lastPointer = p;
    const bit = e.deltaY < 0 ? RFB_BUTTON.WHEEL_UP : RFB_BUTTON.WHEEL_DOWN;
    const notches = Math.min(3, Math.max(1, Math.round(Math.abs(e.deltaY || 0) / 100)));
    for (let i = 0; i < notches; i += 1) {
      rt.client?.sendPointer(rt.mask | bit, p.x, p.y);
      rt.client?.sendPointer(rt.mask, p.x, p.y);
    }
  }, { passive: false });

  canvas.addEventListener('keydown', (e) => {
    e.preventDefault();
    if (e.isComposing) return;
    if (rt.state.viewOnly) { flashViewOnly(rt); return; }
    const keysym = keysymForEvent(e);
    if (!keysym) return;
    const keyId = e.code || e.key;
    rt.heldKeys.set(keyId, keysym);
    rt.client?.sendKey(true, keysym);
  });

  canvas.addEventListener('keyup', (e) => {
    e.preventDefault();
    const keyId = e.code || e.key;
    const keysym = rt.heldKeys.get(keyId) ?? keysymForEvent(e);
    rt.heldKeys.delete(keyId);
    if (rt.state.viewOnly) return;
    if (keysym) rt.client?.sendKey(false, keysym);
  });

  canvas.addEventListener('blur', () => releaseInputs(rt));
}

// ---------------------------------------------------------------- init & bindings

function bindUI() {
  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => setPreset(btn.dataset.preset));
  });
  $('#btn-add-connection').addEventListener('click', () => openDialog(null));
  $('#btn-empty-add').addEventListener('click', () => openDialog(null));
  $('#btn-wall-add')?.addEventListener('click', () => openDialog(null));
  $('#btn-open-all-streams')?.addEventListener('click', () => openAllStreams());
  $('#btn-toggle-sidebar')?.addEventListener('click', () => sidebarEl?.classList.toggle('collapsed'));
  $('#btn-dialog-cancel').addEventListener('click', () => dialogEl.close());
  field('protocol').addEventListener('change', () => {
    if (!editingId) field('port').value = DEFAULT_PORTS[field('protocol').value] || 5900;
    syncDialogFields(Boolean(editingId), editingId ? connections.find((c) => c.id === editingId) : null);
  });
  field('authType').addEventListener('change', () => {
    syncDialogFields(Boolean(editingId), editingId ? connections.find((c) => c.id === editingId) : null);
  });
  formEl.addEventListener('submit', submitDialog);
  globalVoBtn.addEventListener('click', toggleGlobalViewOnly);
  window.addEventListener('beforeunload', () => {
    for (const rt of tiles.values()) {
      if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
      disconnectClient(rt);
    }
  });
}

async function init() {
  bindUI();
  await Promise.all([loadStreams(), loadConnections()]);
  await loadLayout();
  setInterval(() => { loadStreams().catch(() => {}); }, 10000);

  const known = new Set(connections.map((c) => c.id));
  const knownStreams = new Map(streamHosts.map((h) => [`stream:${h.nodeId}`, h]));
  wallState.tiles = wallState.tiles.filter((t) => known.has(t.connectionId) || knownStreams.has(t.connectionId));
  if (wallState.maxTileId && !wallState.tiles.some((t) => t.id === wallState.maxTileId)) wallState.maxTileId = null;

  for (const t of wallState.tiles) {
    const sh = knownStreams.get(t.connectionId);
    if (sh) {
      createTileEl(t, { id: t.connectionId, name: sh.label || sh.nodeId, protocol: 'stream', host: sh.nodeId, port: 0, nodeId: sh.nodeId, os: sh.os, fps: sh.fps }, { skipSave: true });
      continue;
    }
    const conn = connections.find((c) => c.id === t.connectionId);
    if (conn) createTileEl(t, conn, { skipSave: true });
  }
  if (wallState.preset !== 'free' && wallState.tiles.length > 0) applyGridPositions();
  updatePresetButtons();
  applyAllTileGeometry();
  if (new URLSearchParams(location.search).get('add') === '1') openDialog(null);
}

init();
