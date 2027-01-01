// KeyHelm 통합 원격 제어 콘솔 — AGENT(WebRTC/릴레이) · VNC · SSH · RDP 단일 모델 + 비율 자동 맞춤 + 회전.
// 외부 의존성 없음.
import { RfbClient, keysymForEvent, RFB_BUTTON } from './rfb_client.js';
import { SshTermClient } from './ssh_term.js';
import { AgentStreamClient } from './stream_tile.js';
import { initVkbdAndChat } from './vkbd_chat.js';

const BASE = location.pathname.startsWith('/remote') ? '/remote' : '';
const STORAGE_KEY = 'keyhelm.wall.v2';
const DIMS_CACHE_KEY = 'keyhelm.dims.v1';
const DEFAULT_PORTS = { vnc: 5900, ssh: 22, rdp: 3389 };
const DEFAULT_WALL = () => ({ preset: 'auto', tiles: [], z: 1, maxTileId: null });
const BAR_H = 26;
const EFF_BAR_H = BAR_H + 2; // 26px tile-bar + 2px top/bottom 1px tiled border

const $ = (sel, root = document) => root.querySelector(sel);

const wallEl = $('#wall');
const wallEmptyEl = $('#wall-empty');
const sidebarEl = $('#sidebar');
const sidebarBackdropEl = $('#sidebar-backdrop');
const mobileTabsEl = $('#mobile-tabs');
const connListEl = $('#conn-list');
const connCountEl = $('#conn-count');
const emptyConnEl = $('#empty-connections');
const searchInputEl = $('#conn-search');
const topStatusEl = $('#top-status');
const globalVoBtn = $('#btn-global-viewonly');
const dialogEl = $('#conn-dialog');
const formEl = $('#conn-form');
const dialogErrorEl = $('#dialog-error');
const field = (name) => formEl.elements.namedItem(name);

const isMobileViewport = () => window.innerWidth <= 820;
const isCoarsePointer = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);

let connections = [];
let streamHosts = [];
let activeFilter = 'all';
let searchQuery = '';
let wallState = DEFAULT_WALL();
const tiles = new Map(); // tileId -> runtime
let activeTileId = null;
let mobileStack = false;
let vkbdChat = null;
let editingId = null;
let serverSaveTimer = null;
let statusTimer = null;
let resizeRelayoutTimer = null;

// Cached last-known framebuffer dims per hostKey so portrait kiosks open upright immediately
let dimsCache = (() => {
  try { return JSON.parse(localStorage.getItem(DIMS_CACHE_KEY) || '{}') || {}; } catch { return {}; }
})();

function saveDimsCache(key, w, h) {
  if (!key || !w || !h) return;
  dimsCache[key] = { w: Number(w), h: Number(h) };
  try { localStorage.setItem(DIMS_CACHE_KEY, JSON.stringify(dimsCache)); } catch {}
}

function parseDimsString(str) {
  const m = /^(\d{2,5})x(\d{2,5})$/i.exec(String(str || '').trim());
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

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
    case 'ECONNREFUSED': return '대상 서버에 연결할 수 없습니다 (연결 거부)';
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

// ---------------------------------------------------------------- unified host model

function buildUnifiedHosts() {
  const out = [];
  for (const h of streamHosts) {
    const online = h.status ? h.status === 'online' : (h.online !== false);
    const key = `agent:${h.nodeId}`;
    const parsed = parseDimsString(h.resolution);
    if (parsed) saveDimsCache(key, parsed.w, parsed.h);
    const dims = parsed || dimsCache[key] || null;
    out.push({
      key,
      kind: 'agent',
      nodeId: h.nodeId,
      name: h.label || h.nodeId,
      online,
      os: h.os || 'host',
      fps: h.fps || null,
      mode: h.mode || '',
      resolution: h.resolution || (dims ? `${dims.w}×${dims.h}` : ''),
      dims,
      screenCaptureReady: Boolean(h.screenCaptureReady),
      accessibilityReady: Boolean(h.accessibilityReady),
      raw: h,
      searchText: `${h.label || ''} ${h.nodeId || ''} ${h.os || ''} agent webrtc`.toLowerCase(),
    });
  }
  for (const c of connections) {
    const proto = (c.protocol || 'vnc').toLowerCase();
    const dims = dimsCache[c.id] || null;
    out.push({
      key: c.id,
      kind: proto,
      id: c.id,
      name: c.name || `${c.host}:${c.port}`,
      host: c.host,
      port: c.port,
      username: c.username || '',
      group: c.group || '',
      note: c.note || '',
      viewOnly: c.viewOnly !== false,
      hasPassword: Boolean(c.hasPassword),
      hasPrivateKey: Boolean(c.hasPrivateKey),
      dims,
      raw: c,
      searchText: `${c.name || ''} ${c.host || ''} ${c.port || ''} ${c.username || ''} ${c.group || ''} ${c.note || ''} ${proto}`.toLowerCase(),
    });
  }
  return out;
}

function getFilteredHosts() {
  const q = searchQuery.trim().toLowerCase();
  return buildUnifiedHosts().filter((h) => {
    if (activeFilter !== 'all' && h.kind !== activeFilter) return false;
    if (q && !h.searchText.includes(q)) return false;
    return true;
  });
}

function findTileByConnectionKey(key) {
  for (const rt of tiles.values()) {
    if (rt.state.connectionId === key) return rt;
  }
  return null;
}

async function loadStreams() {
  try {
    const data = await apiFetch(`${BASE}/api/streams`);
    streamHosts = Array.isArray(data.hosts || data.streams) ? (data.hosts || data.streams) : [];
  } catch {
    streamHosts = [];
  }
  renderHosts();
}

async function loadConnections() {
  try {
    const data = await apiFetch(`${BASE}/api/connections`);
    connections = Array.isArray(data.connections) ? data.connections : [];
  } catch (e) {
    connections = [];
    topStatus(`연결 목록을 불러오지 못했습니다: ${e.message}`);
  }
  renderHosts();
}

function renderHosts() {
  const list = getFilteredHosts();
  connCountEl.textContent = String(list.length);
  connListEl.innerHTML = '';
  emptyConnEl.hidden = list.length > 0;
  connListEl.hidden = list.length === 0;

  for (const h of list) {
    const openRt = findTileByConnectionKey(h.key);
    const item = document.createElement('div');
    item.className = `conn-item${openRt ? ' is-open' : ''}`;
    item.dataset.id = h.key;

    const nameRow = document.createElement('div');
    nameRow.className = 'conn-name';
    const dot = document.createElement('span');
    dot.className = `led-dot${h.kind === 'agent' ? (h.online ? ' on' : '') : (openRt?.status === 'connected' ? ' on' : '')}`;
    nameRow.appendChild(dot);

    const nameSpan = document.createElement('span');
    nameSpan.textContent = h.name;
    nameRow.appendChild(nameSpan);

    const badge = document.createElement('span');
    badge.className = `badge ${h.kind}`;
    badge.textContent = h.kind === 'agent' ? (h.mode === 'webrtc-avfoundation' ? `AGENT ${h.fps || 30}FPS` : 'AGENT') : h.kind.toUpperCase();
    nameRow.appendChild(badge);

    if (h.dims && h.dims.h > h.dims.w) {
      const ob = document.createElement('span');
      ob.className = 'badge orient';
      ob.textContent = '📱 세로';
      nameRow.appendChild(ob);
    }

    const addr = document.createElement('div');
    addr.className = 'conn-addr';
    addr.textContent = h.kind === 'agent'
      ? `${h.os} · ${h.resolution || '-'} · SC:${h.screenCaptureReady ? 'OK' : 'X'} AX:${h.accessibilityReady ? 'OK' : 'X'}`
      : `${h.username ? `${h.username}@` : ''}${h.host}:${h.port}`;

    const meta = document.createElement('div');
    meta.className = 'conn-meta';
    if (h.kind !== 'agent') {
      if (h.kind !== 'ssh') {
        const voSpan = document.createElement('span');
        voSpan.textContent = h.viewOnly ? '👁️ 읽기 전용' : '🖱️ 제어 가능';
        meta.appendChild(voSpan);
      }
      const authSpan = document.createElement('span');
      authSpan.textContent = h.hasPrivateKey ? '🗝️ 개인키' : (h.hasPassword ? '🔒 암호' : '인증 없음');
      meta.appendChild(authSpan);
      if (h.group) {
        const g = document.createElement('span');
        g.textContent = `📁 ${h.group}`;
        meta.appendChild(g);
      }
      if (h.note) {
        const n = document.createElement('span');
        n.textContent = `📝 ${h.note}`;
        meta.appendChild(n);
      }
    }

    const actions = document.createElement('div');
    actions.className = 'conn-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = openRt ? '' : 'primary';
    openBtn.textContent = openRt ? '닫기' : '열기';
    openBtn.addEventListener('click', () => {
      if (openRt) closeTile(openRt.id);
      else openHost(h);
    });
    actions.appendChild(openBtn);

    if (h.kind === 'agent') {
      const pop = document.createElement('a');
      pop.href = `${BASE}/stream?nodeId=${encodeURIComponent(h.nodeId)}&autoconnect=1`;
      pop.target = '_blank';
      pop.rel = 'noopener';
      pop.className = 'nav-link';
      pop.textContent = '단독 창';
      actions.appendChild(pop);
    } else {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.textContent = '수정';
      editBtn.addEventListener('click', () => openDialog(h.raw));
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.textContent = '삭제';
      delBtn.addEventListener('click', () => deleteConnection(h.raw));
      actions.append(editBtn, delBtn);
      if (h.kind === 'rdp') {
        const rdpDl = document.createElement('a');
        rdpDl.href = `${BASE}/api/connections/${encodeURIComponent(h.id)}/rdp-file`;
        rdpDl.className = 'nav-link';
        rdpDl.textContent = '.rdp';
        rdpDl.title = '로컬 Windows/Mac RDP 클라이언트 파일 다운로드';
        actions.appendChild(rdpDl);
      }
    }

    item.append(nameRow, addr);
    if (meta.childNodes.length) item.appendChild(meta);
    item.appendChild(actions);
    connListEl.appendChild(item);
  }
}

// ---------------------------------------------------------------- connection dialog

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

// ---------------------------------------------------------------- layout persistence & smart aspect layout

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
  const presets = new Set(['auto', '1x1', '2x2', '3x3', 'cols', 'free']);
  out.preset = presets.has(wall.preset) ? wall.preset : 'auto';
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
    const rot = [0, 90, 180, 270].includes(Number(t.rotation)) ? Number(t.rotation) : 0;
    const cid = t.connectionId.startsWith('stream:') ? `agent:${t.connectionId.slice(7)}` : t.connectionId;
    const cached = dimsCache[cid];
    out.tiles.push({
      id: t.id,
      connectionId: cid,
      x, y, w, h,
      viewOnly: t.viewOnly !== false,
      rotation: rot,
      mediaW: Number(t.mediaW) || cached?.w || 0,
      mediaH: Number(t.mediaH) || cached?.h || 0,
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
      const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem('keyhelm.wall.v1');
      if (raw) wall = JSON.parse(raw)?.wall;
    } catch {}
  }
  wallState = sanitizeLoadedWall(wall);
}

function getEffectiveAspect(t) {
  const mw = Number(t.mediaW) || dimsCache[t.connectionId]?.w || 0;
  const mh = Number(t.mediaH) || dimsCache[t.connectionId]?.h || 0;
  if (!mw || !mh) return 16 / 9;
  const rot = Number(t.rotation) || 0;
  return (rot === 90 || rot === 270) ? (mh / mw) : (mw / mh);
}

function pickBestGrid(count, zoneW, zoneH, targetAspect) {
  let bestCols = 1;
  let bestRows = count;
  let bestArea = -1;
  for (let cols = 1; cols <= count; cols += 1) {
    const rows = Math.ceil(count / cols);
    const cellW = zoneW / cols;
    const cellH = Math.max(40, zoneH / rows - BAR_H);
    const drawW = Math.min(cellW, cellH * targetAspect);
    const drawH = drawW / targetAspect;
    const area = drawW * drawH;
    if (area > bestArea) {
      bestArea = area;
      bestCols = cols;
      bestRows = rows;
    }
  }
  return { cols: bestCols, rows: bestRows };
}

function packWeightedZone(zx, zy, zw, zh, group, cols, barH, alignX = 'center', alignY = 'center') {
  const n = group.length;
  if (!n || zw <= 0 || zh <= 0) return { rects: [], area: -1 };
  const safeCols = Math.max(1, Math.min(cols, n));
  const rows = [];
  for (let i = 0; i < n; i += safeCols) rows.push(group.slice(i, i + safeCols));
  if (zh <= (barH + 40) * rows.length) return { rects: [], area: -1 };

  const natH = rows.map((r) => zw / Math.max(0.05, r.reduce((s, it) => s + it.asp, 0)));
  const totalNatH = natH.reduce((s, h) => s + h, 0) || 1;
  const availH = zh - barH * rows.length;
  const scale = Math.min(1, availH / totalNatH);
  const blockH = totalNatH * scale + barH * rows.length;

  let curY = alignY === 'bottom' ? (zy + zh - blockH)
    : (alignY === 'top' ? zy : (zy + (zh - blockH) / 2));
  const rects = [];
  let area = 0;
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const r = rows[rIdx];
    const dh = natH[rIdx] * scale;
    const dw = zw * scale;
    let curX = alignX === 'right' ? (zx + zw - dw)
      : (alignX === 'left' ? zx : (zx + (zw - dw) / 2));
    const sumAsp = r.reduce((s, it) => s + it.asp, 0) || 1;
    const th = dh + barH;
    for (const it of r) {
      const tw = dw * (it.asp / sumAsp);
      rects.push({ t: it.t, x: curX, y: curY, w: tw, h: th });
      area += tw * dh;
      curX += tw;
    }
    curY += th;
  }
  return { rects, area };
}

function applySmartAutoLayout() {
  const n = wallState.tiles.length;
  if (!n) return;
  const wallW = wallEl.clientWidth || window.innerWidth - 300 || 1280;
  const wallH = wallEl.clientHeight || window.innerHeight - 50 || 780;

  const items = wallState.tiles.map((t) => ({ t, asp: Math.max(0.2, Math.min(5, getEffectiveAspect(t))) }));
  const portraits = items.filter((it) => it.asp < 0.85);
  const landscapes = items.filter((it) => it.asp >= 0.85);

  let bestArea = -1;
  let bestRects = null;
  const consider = (rects, area) => {
    if (area > bestArea && rects.length === n) {
      bestArea = area;
      bestRects = rects;
    }
  };

  const desc = [...items].sort((a, b) => b.asp - a.asp);
  for (const arr of [items, desc]) {
    for (let cols = 1; cols <= n; cols += 1) {
      const r = packWeightedZone(0, 0, wallW, wallH, arr, cols, EFF_BAR_H, 'center', 'center');
      consider(r.rects, r.area);
    }
  }

  if (portraits.length > 0 && landscapes.length > 0) {
    // Side-by-side: landscapes flush right | portraits flush left
    for (let lc = 1; lc <= landscapes.length; lc += 1) {
      for (let pc = 1; pc <= portraits.length; pc += 1) {
        for (let pct = 16; pct <= 84; pct += 2) {
          const pw = wallW * (pct / 100);
          const lw = wallW - pw;
          const r1 = packWeightedZone(0, 0, lw, wallH, landscapes, lc, EFF_BAR_H, 'right', 'center');
          if (r1.area <= 0) continue;
          const r2 = packWeightedZone(lw, 0, pw, wallH, portraits, pc, EFF_BAR_H, 'left', 'center');
          if (r2.area <= 0) continue;
          consider(r1.rects.concat(r2.rects), r1.area + r2.area);
        }
      }
    }
    // Top-bottom: landscapes flush bottom / portraits flush top (ideal for portrait tablets)
    for (let lc = 1; lc <= landscapes.length; lc += 1) {
      for (let pc = 1; pc <= portraits.length; pc += 1) {
        for (let pct = 18; pct <= 84; pct += 2) {
          const ph = wallH * (pct / 100);
          const lh = wallH - ph;
          const r1 = packWeightedZone(0, 0, wallW, lh, landscapes, lc, EFF_BAR_H, 'center', 'bottom');
          if (r1.area <= 0) continue;
          const r2 = packWeightedZone(0, lh, wallW, ph, portraits, pc, EFF_BAR_H, 'center', 'top');
          if (r2.area <= 0) continue;
          consider(r1.rects.concat(r2.rects), r1.area + r2.area);
        }
      }
    }
  }

  if (bestRects) {
    for (const r of bestRects) {
      r.t.x = Math.max(0, Math.min(1, r.x / wallW));
      r.t.y = Math.max(0, Math.min(1, r.y / wallH));
      r.t.w = Math.max(0.05, Math.min(1 - r.t.x, r.w / wallW));
      r.t.h = Math.max(0.05, Math.min(1 - r.t.y, r.h / wallH));
    }
    return;
  }

  // Fallback equal grid if viewport is too tiny for exact solver
  const grid = pickBestGrid(n, wallW, wallH, 16 / 9);
  const cw = 1 / grid.cols;
  const ch = 1 / grid.rows;
  wallState.tiles.forEach((t, i) => {
    t.x = (i % grid.cols) * cw;
    t.y = Math.floor(i / grid.cols) * ch;
    t.w = cw;
    t.h = ch;
  });
}

function updatePresetButtons() {
  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === wallState.preset);
  });
}

function tightFitInCell(t, cx, cy, cw, ch, wallW, wallH, barH) {
  const asp = Math.max(0.2, Math.min(5, getEffectiveAspect(t)));
  const cellW = cw * wallW;
  const cellH = ch * wallH;
  const availH = Math.max(40, cellH - barH);
  const drawW = Math.min(cellW, availH * asp);
  const drawH = drawW / asp;
  const tw = drawW;
  const th = drawH + barH;
  t.x = Math.max(0, Math.min(1, cx + (cellW - tw) / (2 * Math.max(1, wallW))));
  t.y = Math.max(0, Math.min(1, cy + (cellH - th) / (2 * Math.max(1, wallH))));
  t.w = Math.max(0.05, Math.min(1 - t.x, tw / Math.max(1, wallW)));
  t.h = Math.max(0.05, Math.min(1 - t.y, th / Math.max(1, wallH)));
}

function applyGridPositions() {
  const n = wallState.tiles.length;
  if (!n) return;
  if (wallState.preset === 'auto') {
    applySmartAutoLayout();
    return;
  }
  const wallW = wallEl.clientWidth || window.innerWidth || 1280;
  const wallH = wallEl.clientHeight || window.innerHeight || 720;
  if (wallState.preset === 'cols') {
    const cw = 1 / n;
    wallState.tiles.forEach((t, i) => {
      tightFitInCell(t, i * cw, 0, cw, 1, wallW, wallH, EFF_BAR_H);
    });
    return;
  }
  const cols = Number(String(wallState.preset)[0]) || 1;
  const rows = Math.max(cols, Math.ceil(n / cols));
  const cw = 1 / cols;
  const ch = 1 / rows;
  wallState.tiles.forEach((t, i) => {
    tightFitInCell(t, (i % cols) * cw, Math.floor(i / cols) * ch, cw, ch, wallW, wallH, EFF_BAR_H);
  });
}

function clampTilePan(rt) {
  const body = rt.el.querySelector('.tile-body');
  const bw = body?.clientWidth || rt.el.clientWidth || 1;
  const bh = body?.clientHeight || (rt.el.clientHeight - BAR_H) || 1;
  if ((rt.zoom || 1) <= 1.01) { rt.panX = 0; rt.panY = 0; return { bw, bh }; }
  const maxX = Math.max(0, (bw * (rt.zoom - 1)) / 2);
  const maxY = Math.max(0, (bh * (rt.zoom - 1)) / 2);
  rt.panX = Math.max(-maxX, Math.min(maxX, rt.panX || 0));
  rt.panY = Math.max(-maxY, Math.min(maxY, rt.panY || 0));
  return { bw, bh };
}

function setTileZoom(rt, nextZoom, panX, panY) {
  if (!rt) return 1;
  if (rt.kind === 'agent') {
    rt.client?.setZoom?.(nextZoom, panX, panY);
    syncMobileDock();
    return rt.client?.getZoom?.() || 1;
  }
  if (rt.kind === 'ssh') return 1;
  const z = Math.max(1, Math.min(4, Number(nextZoom) || 1));
  rt.zoom = z < 1.03 ? 1 : z;
  if (typeof panX === 'number') rt.panX = panX;
  if (typeof panY === 'number') rt.panY = panY;
  clampTilePan(rt);
  applyCanvasRotation(rt);
  rt.placeRfbCursor?.();
  syncMobileDock();
  return rt.zoom;
}

function cycleTileZoom(rt) {
  if (!rt) return 1;
  if (rt.kind === 'agent') {
    const z = rt.client?.cycleZoom?.() || 1;
    syncMobileDock();
    return z;
  }
  if (rt.kind === 'ssh') return 1;
  const cur = rt.zoom || 1;
  return setTileZoom(rt, cur < 1.5 ? 2 : (cur < 2.5 ? 3 : 1), 0, 0);
}

function applyCanvasRotation(rt) {
  const rot = Number(rt.state.rotation) || 0;
  const { bw, bh } = clampTilePan(rt);
  const z = rt.zoom || 1;
  const px = rt.panX || 0;
  const py = rt.panY || 0;
  const tr = `translate(calc(-50% + ${px.toFixed(1)}px), calc(-50% + ${py.toFixed(1)}px)) scale(${z.toFixed(3)})`;
  if (rot === 90 || rot === 270) {
    rt.canvas.style.width = `${bh}px`;
    rt.canvas.style.height = `${bw}px`;
    rt.canvas.style.transform = `${tr} rotate(${rot}deg)`;
  } else if (rot === 180) {
    rt.canvas.style.width = '100%';
    rt.canvas.style.height = '100%';
    rt.canvas.style.transform = `${tr} rotate(180deg)`;
  } else {
    rt.canvas.style.width = '100%';
    rt.canvas.style.height = '100%';
    rt.canvas.style.transform = tr;
  }
}

function syncMobileDock() {
  const rt = (activeTileId ? tiles.get(activeTileId) : null) || tiles.values().next().value || null;
  const titleEl = document.getElementById('mobile-active-title');
  if (titleEl) {
    titleEl.textContent = rt ? (rt.conn?.label || rt.conn?.name || rt.conn?.host || rt.conn?.nodeId || '') : '';
  }
  const ctrlBtn = document.getElementById('mdock-ctrl');
  if (ctrlBtn) {
    const canCtrl = Boolean(rt && rt.kind !== 'ssh' && !rt.state.viewOnly);
    const isSsh = Boolean(rt && rt.kind === 'ssh');
    ctrlBtn.disabled = !rt || isSsh;
    ctrlBtn.classList.toggle('active', canCtrl);
    ctrlBtn.innerHTML = isSsh
      ? '<span class="mi">💻</span><span>SSH</span>'
      : (canCtrl ? '<span class="mi">🖱️</span><span>제어</span>' : '<span class="mi">👁️</span><span>보기</span>');
  }
  const zoomBtn = document.getElementById('mdock-zoom');
  if (zoomBtn) {
    const z = rt?.kind === 'agent' ? (rt.client?.getZoom?.() || 1) : (rt?.zoom || 1);
    zoomBtn.disabled = !rt || rt.kind === 'ssh';
    zoomBtn.classList.toggle('active', z > 1.02);
    zoomBtn.innerHTML = `<span class="mi">🔍</span><span>${z > 1.02 ? `${z.toFixed(1)}×` : '1×'}</span>`;
  }
}

function setActiveTile(tileId) {
  if (tileId && !tiles.has(tileId)) tileId = null;
  activeTileId = tileId;
  for (const [id, rt] of tiles.entries()) {
    rt.el.classList.toggle('focused', id === activeTileId);
    rt.el.classList.toggle('mobile-active', id === activeTileId);
  }
  renderMobileTabs();
  syncMobileDock();
  vkbdChat?.refreshTargetLabel?.();
}

function setSidebarOpen(open) {
  sidebarEl?.classList.toggle('collapsed', !open);
  if (sidebarBackdropEl) sidebarBackdropEl.hidden = !(open && isMobileViewport());
  if (!isMobileViewport() && wallState.preset === 'auto') {
    requestAnimationFrame(() => { applyGridPositions(); applyAllTileGeometry(); });
  }
}

function renderMobileTabs() {
  if (!mobileTabsEl) return;
  const mobile = isMobileViewport();
  const hasTiles = wallState.tiles.length > 0;
  mobileTabsEl.classList.toggle('show', mobile && wallState.tiles.length > 1);
  wallEl.classList.toggle('mobile-focus', mobile && hasTiles && !mobileStack);
  wallEl.classList.toggle('mobile-stack', mobile && hasTiles && mobileStack);
  if (!mobile || !hasTiles) return;
  if (!activeTileId || !tiles.has(activeTileId)) activeTileId = wallState.tiles[0].id;
  mobileTabsEl.innerHTML = '';
  for (const t of wallState.tiles) {
    const rt = tiles.get(t.id);
    if (!rt) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `mtab${!mobileStack && t.id === activeTileId ? ' active' : ''}`;
    const dot = document.createElement('span');
    dot.className = `led-dot${rt.status === 'connected' ? ' on' : ''}`;
    const lbl = document.createElement('span');
    lbl.textContent = rt.conn?.label || rt.conn?.name || rt.conn?.host || rt.conn?.nodeId || 'host';
    b.append(dot, lbl);
    b.addEventListener('click', () => {
      mobileStack = false;
      setActiveTile(t.id);
    });
    mobileTabsEl.appendChild(b);
  }
  const stBtn = document.createElement('button');
  stBtn.type = 'button';
  stBtn.className = `mtab${mobileStack ? ' active' : ''}`;
  stBtn.textContent = '📚 스택';
  stBtn.addEventListener('click', () => {
    mobileStack = !mobileStack;
    renderMobileTabs();
  });
  mobileTabsEl.appendChild(stBtn);
}

function applyAllTileGeometry() {
  const mobile = isMobileViewport();
  wallEl.classList.toggle('is-tiled', !mobile && wallState.preset !== 'free');
  for (const t of wallState.tiles) {
    const rt = tiles.get(t.id);
    if (!rt) continue;
    const maximized = wallState.maxTileId === t.id;
    const asp = getEffectiveAspect(t);
    rt.el.classList.toggle('maximized', maximized);
    rt.el.classList.toggle('is-portrait', asp < 0.85);
    rt.el.style.setProperty('--media-ar', asp.toFixed(4));
    rt.el.classList.toggle('focused', t.id === activeTileId);
    rt.el.classList.toggle('mobile-active', t.id === activeTileId);
    if (!maximized && !mobile) {
      rt.el.style.left = `${t.x * 100}%`;
      rt.el.style.top = `${t.y * 100}%`;
      rt.el.style.width = `${t.w * 100}%`;
      rt.el.style.height = `${t.h * 100}%`;
    }
    rt.el.style.zIndex = String(maximized ? 1000 : (t.z || 1));
    renderTileHeader(rt, t);
    if (rt.kind === 'vnc' || rt.kind === 'rdp') applyCanvasRotation(rt);
  }
  wallEmptyEl.hidden = wallState.tiles.length > 0;
  updateGlobalViewOnlyButton();
  renderMobileTabs();
  syncMobileDock();
}

function setPreset(preset) {
  wallState.preset = preset;
  if (preset !== 'free') {
    wallState.maxTileId = null;
    applyGridPositions();
  }
  updatePresetButtons();
  applyAllTileGeometry();
  saveLayoutLocal();
  const labels = {
    auto: '✨ 자동 맞춤 — 가로·세로(키오스크) 비율을 자동 감지해 배치했습니다',
    cols: '세로열 — 키오스크 전체 높이 비교 배치',
    free: '자유 배치 — 제목줄 드래그 이동, 모서리 크기 조절',
  };
  topStatus(labels[preset] || `레이아웃 프리셋: ${preset.replace('x', '×')}`);
}

function fitTileToAspect(rt) {
  const asp = getEffectiveAspect(rt.state);
  const wallW = wallEl.clientWidth || 1280;
  const wallH = wallEl.clientHeight || 720;
  if (wallState.preset !== 'free') {
    wallState.preset = 'free';
    updatePresetButtons();
  }
  const curH = rt.state.h * wallH;
  const mediaH = Math.max(120, curH - BAR_H);
  const idealW = mediaH * asp;
  let nw = Math.max(180 / wallW, Math.min(1, idealW / wallW));
  let nh = rt.state.h;
  if (nw > 1 - rt.state.x) rt.state.x = Math.max(0, 1 - nw);
  if (nh > 1 - rt.state.y) rt.state.y = Math.max(0, 1 - nh);
  rt.state.w = nw;
  rt.state.h = nh;
  applyAllTileGeometry();
  saveLayoutLocal();
  topStatus(`비율 맞춤 적용 (${asp < 0.85 ? '세로' : '가로'} ${asp.toFixed(2)}:1)`);
}

// ---------------------------------------------------------------- tile runtime

function renderTileHeader(rt, t) {
  const kind = rt.kind;
  const nameEl = rt.el.querySelector('.tile-name');
  nameEl.textContent = rt.conn ? (rt.conn.label || rt.conn.name || rt.conn.host || rt.conn.nodeId) : '(삭제된 연결)';
  const protoEl = rt.el.querySelector('.tile-proto');
  if (protoEl) {
    protoEl.className = `tile-proto ${kind}`;
    protoEl.textContent = kind.toUpperCase();
  }
  const voBtn = rt.el.querySelector('.tile-vo');
  if (voBtn) {
    voBtn.hidden = (kind === 'ssh');
    voBtn.textContent = t.viewOnly ? '👁️ 읽기 전용' : '🖱️ 제어 가능';
    voBtn.title = t.viewOnly ? '읽기 전용 — 클릭하면 제어 허용으로 전환' : '제어 가능 — 클릭하면 읽기 전용으로 전환';
  }
  const showDisplayTools = kind !== 'ssh';
  for (const sel of ['.tile-tools-btn', '.tile-rot', '.tile-fit']) {
    const b = rt.el.querySelector(sel);
    if (b) b.hidden = !showDisplayTools;
  }
  rt.el.classList.toggle('view-only', kind !== 'ssh' && t.viewOnly);
  rt.el.classList.toggle('control', kind === 'ssh' || !t.viewOnly);
  rt.el.classList.toggle('vo-blocked', kind !== 'ssh' && t.viewOnly);
}

function buildQuickToolsBar(rt) {
  const bar = rt.el.querySelector('.tile-tools');
  bar.innerHTML = '';
  if (rt.kind === 'agent') {
    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.textContent = rt.client?.inputMode === 'touch' ? '👆 터치' : '🖱️ 마우스';
    modeBtn.onclick = () => {
      const m = rt.client?.toggleInputMode?.();
      modeBtn.textContent = m === 'touch' ? '👆 터치' : '🖱️ 마우스';
    };
    const mk = (label, fn, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      if (cls) b.className = cls;
      b.textContent = label;
      b.onclick = fn;
      return b;
    };
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'tile-tools-input';
    inp.placeholder = '한글/문장 전송';
    const sendBtn = mk('전송', () => {
      if (inp.value) { rt.client?.sendText?.(inp.value); inp.value = ''; }
    }, 'primary');
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); sendBtn.click(); }
    });
    bar.append(
      modeBtn,
      mk('한/영', () => rt.client?.triggerHanEng?.()),
      mk('붙여넣기', () => rt.client?.pasteFromClipboard?.()),
      mk('복사', () => rt.client?.copyRemoteClipboard?.()),
      mk('⌘/Ctrl+C', () => rt.client?.sendCombo?.('copy')),
      mk('⌘/Ctrl+V', () => rt.client?.sendCombo?.('paste')),
      mk('Esc', () => rt.client?.sendKeyTap?.(53, 'Escape')),
      mk('Enter', () => rt.client?.sendKeyTap?.(36, 'Enter')),
      inp, sendBtn,
      mk('🚨 중지', () => rt.client?.panicStop?.(), 'danger'),
    );
  } else if (rt.kind === 'vnc' || rt.kind === 'rdp') {
    const sendKeyCombo = (keysyms) => {
      if (rt.state.viewOnly) { flashViewOnly(rt); return; }
      for (const k of keysyms) rt.client?.sendKey(true, k);
      for (const k of [...keysyms].reverse()) rt.client?.sendKey(false, k);
    };
    const mk = (label, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label; b.onclick = fn; return b;
    };
    bar.append(
      mk('Ctrl+Alt+Del', () => sendKeyCombo([0xffe3, 0xffe9, 0xffff])),
      mk('Alt+Tab', () => sendKeyCombo([0xffe9, 0xff09])),
      mk('Esc', () => sendKeyCombo([0xff1b])),
      mk('Enter', () => sendKeyCombo([0xff0d])),
    );
  }
}

function createTileEl(state, conn, kind, opts = {}) {
  const el = document.createElement('div');
  el.className = 'tile';
  el.dataset.tileId = state.id;
  el.dataset.kind = kind;
  el.innerHTML = `
    <div class="tile-bar">
      <span class="tile-led" data-state="connecting" title="연결 상태"></span>
      <span class="tile-proto"></span>
      <span class="tile-name"></span>
      <span class="tile-size"></span>
      <button type="button" class="tile-btn tile-oskbd" title="OS 키보드 열기/닫기">⌨️↑</button>
      <button type="button" class="tile-btn tile-tools-btn" title="빠른 도구 / 한글 전송 바 열기">🛠️</button>
      <button type="button" class="tile-btn tile-rot" title="화면 90° 회전">↻</button>
      <button type="button" class="tile-btn tile-fit" title="원본 가로·세로 비율에 타일 맞춤">📐</button>
      <button type="button" class="tile-btn tile-vo" title="뷰온리 전환"></button>
      <button type="button" class="tile-btn tile-max" title="최대화 / 복원 (제목줄 더블클릭)">⛶</button>
      <button type="button" class="tile-btn tile-close" title="타일 닫기">✕</button>
    </div>
    <div class="tile-tools" hidden></div>
    <div class="tile-body">
      <canvas tabindex="0"></canvas>
      <div class="rfb-vcursor"></div>
      <div class="ssh-host" hidden></div>
      <div class="agent-host" hidden></div>
      <div class="tile-msg" hidden></div>
    </div>
    <div class="tile-resize" title="가로·세로 크기 조절"></div>`;

  const canvas = el.querySelector('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  canvas.width = state.mediaW || 640;
  canvas.height = state.mediaH || 360;

  const renderer = {
    resize(w, h) {
      if (!w || !h) return;
      canvas.width = w;
      canvas.height = h;
      ctx.imageSmoothingEnabled = false;
      onTileMediaResize(rt, w, h);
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
    kind,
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
    touchMode: isCoarsePointer,
    rfbCur: { x: 0.5, y: 0.5 },
    zoom: 1,
    panX: 0,
    panY: 0,
    status: 'connecting',
    reconnectTimer: null,
    reconnectAttempt: 0,
  };
  tiles.set(state.id, rt);
  wallEl.appendChild(el);

  const toolsBar = el.querySelector('.tile-tools');
  el.querySelector('.tile-oskbd').addEventListener('pointerdown', (e) => {
    // Keep gesture inside the same tap frame for iOS Safari synchronous focus()
    e.stopPropagation();
  });
  el.querySelector('.tile-oskbd').addEventListener('click', (e) => {
    e.stopPropagation();
    setActiveTile(rt.id);
    toggleOsKeyboardForTile(rt);
  });
  el.querySelector('.tile-tools-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const open = toolsBar.hidden;
    if (open) buildQuickToolsBar(rt);
    toolsBar.hidden = !open;
    e.currentTarget.classList.toggle('active', open);
    if (rt.kind === 'vnc' || rt.kind === 'rdp') applyCanvasRotation(rt);
  });
  el.querySelector('.tile-rot').addEventListener('click', (e) => {
    e.stopPropagation();
    rt.state.rotation = ((Number(rt.state.rotation) || 0) + 90) % 360;
    if (rt.kind === 'agent') rt.client?.setRotation?.(rt.state.rotation);
    else applyCanvasRotation(rt);
    if (wallState.preset === 'auto') applyGridPositions();
    applyAllTileGeometry();
    saveLayoutLocal();
  });
  el.querySelector('.tile-fit').addEventListener('click', (e) => {
    e.stopPropagation();
    fitTileToAspect(rt);
  });
  el.querySelector('.tile-vo').addEventListener('click', (e) => { e.stopPropagation(); toggleTileViewOnly(rt.id); });
  el.querySelector('.tile-max').addEventListener('click', (e) => { e.stopPropagation(); toggleMaximize(rt.id); });
  el.querySelector('.tile-close').addEventListener('click', (e) => { e.stopPropagation(); closeTile(rt.id); });
  el.addEventListener('pointerdown', () => {
    setActiveTile(state.id);
    if (wallState.maxTileId === state.id) return;
    state.z = ++wallState.z;
    el.style.zIndex = String(state.z);
  }, true);

  setupDrag(rt);
  setupResize(rt);
  if (kind === 'vnc' || kind === 'rdp') setupInput(rt);
  connectTile(rt);
  if (!opts.skipSave) saveLayoutLocal();
  renderHosts();
  return rt;
}

function onTileMediaResize(rt, w, h) {
  if (!w || !h) return;
  const prevAsp = getEffectiveAspect(rt.state);
  const prevPortrait = prevAsp < 0.85;
  const hadDims = Boolean(rt.state.mediaW && rt.state.mediaH);
  rt.state.mediaW = w;
  rt.state.mediaH = h;
  saveDimsCache(rt.state.connectionId, w, h);
  const sizeEl = rt.el.querySelector('.tile-size');
  if (sizeEl && rt.status === 'connected') {
    sizeEl.textContent = `${w}×${h}${h > w ? ' 📱' : ''}`;
  }
  const newAsp = getEffectiveAspect(rt.state);
  rt.el.style.setProperty('--media-ar', newAsp.toFixed(4));
  const newPortrait = newAsp < 0.85;
  if ((!hadDims || prevPortrait !== newPortrait || Math.abs(prevAsp - newAsp) > 0.03) && wallState.preset === 'auto') {
    applyGridPositions();
    applyAllTileGeometry();
    saveLayoutLocal();
  }
  renderHosts();
}

function openHost(h) {
  if (!h) return;
  if (findTileByConnectionKey(h.key)) {
    topStatus(`이미 열려 있음: ${h.name}`);
    return;
  }
  const n = wallState.tiles.length;
  const dims = h.dims || dimsCache[h.key] || null;
  const state = {
    id: `t_${Math.random().toString(36).slice(2, 9)}`,
    connectionId: h.key,
    x: Math.min(0.5, 0.05 + (n % 5) * 0.04),
    y: Math.min(0.5, 0.05 + (n % 5) * 0.04),
    w: 0.45,
    h: 0.45,
    viewOnly: h.kind === 'ssh' ? false : (h.kind === 'agent' ? true : h.viewOnly !== false),
    rotation: 0,
    mediaW: dims?.w || 0,
    mediaH: dims?.h || 0,
    z: ++wallState.z,
  };
  wallState.tiles.push(state);
  if (wallState.preset !== 'free') applyGridPositions();
  createTileEl(state, h.raw, h.kind);
  setActiveTile(state.id);
  if (isMobileViewport()) setSidebarOpen(false);
  applyAllTileGeometry();
  saveLayoutLocal();
}

function openAllFiltered() {
  for (const h of getFilteredHosts()) {
    if (!findTileByConnectionKey(h.key)) openHost(h);
  }
}

function closeAllTiles() {
  for (const t of [...wallState.tiles]) closeTile(t.id, { skipSave: true });
  saveLayoutLocal();
  topStatus('모든 타일을 닫았습니다');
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
  if (activeTileId === tileId) setActiveTile(wallState.tiles[0]?.id || null);
  if (wallState.preset !== 'free') applyGridPositions();
  applyAllTileGeometry();
  if (!opts.skipSave) saveLayoutLocal();
  renderHosts();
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
  'rdp_capacity_full', 'rdp_closed', 'host_not_found', 'viewer_scope_forbidden',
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
  const sshHost = rt.el.querySelector('.ssh-host');
  const agentHost = rt.el.querySelector('.agent-host');

  if (rt.kind === 'agent') {
    rt.canvas.hidden = true;
    sshHost.hidden = true;
    agentHost.hidden = false;
    const client = new AgentStreamClient({
      base: BASE,
      host: rt.conn,
      container: agentHost,
      viewOnly: rt.state.viewOnly,
      rotation: rt.state.rotation || 0,
      onStatus: (s) => { if (rt.client === client) updateTileStatus(rt, s); },
      onEvent: (ev) => { if (rt.client === client) handleClientEvent(rt, ev); },
      onZoomChange: () => syncMobileDock(),
    });
    rt.client = client;
    client.connect();
    return;
  }

  agentHost.hidden = true;
  if (rt.kind === 'ssh') {
    rt.canvas.hidden = true;
    sshHost.hidden = false;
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
  const endpoint = rt.kind === 'rdp' ? 'rdp-proxy' : 'vnc-proxy';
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
  if (rt.reconnectTimer || !tiles.has(rt.id)) return;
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
    if (sizeEl && s.width && s.height) {
      sizeEl.textContent = `${s.width}×${s.height}${s.height > s.width ? ' 📱' : ''}`;
    }
    if (msgEl) msgEl.hidden = true;
    renderHosts();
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
    renderHosts();
  }
}

function handleClientEvent(rt, ev) {
  if (!ev) return;
  if (ev.type === 'resize' && ev.width && ev.height) {
    onTileMediaResize(rt, ev.width, ev.height);
  }
}

function toggleTileViewOnly(tileId, force) {
  const rt = tiles.get(tileId);
  if (!rt || rt.kind === 'ssh') return;
  applyTileViewOnly(rt, force !== undefined ? Boolean(force) : !rt.state.viewOnly);
  applyAllTileGeometry();
  saveLayoutLocal();
}

function applyTileViewOnly(rt, next) {
  if (rt.kind === 'ssh') return;
  const v = Boolean(next);
  rt.state.viewOnly = v;
  rt.client?.setViewOnly?.(v);
  rt.heldKeys.clear();
  rt.mask = 0;
}

function updateGlobalViewOnlyButton() {
  if (!globalVoBtn) return;
  const controllable = wallState.tiles.filter((t) => {
    const rt = tiles.get(t.id);
    return rt && rt.kind !== 'ssh';
  });
  const allVO = controllable.length > 0 && controllable.every((t) => t.viewOnly);
  globalVoBtn.classList.toggle('active', allVO);
  globalVoBtn.textContent = allVO ? '👁️ 전체 읽기 전용' : '🖱️ 전체 제어 가능';
  globalVoBtn.title = allVO ? '클릭하면 모든 타일을 제어 가능으로 전환' : '클릭하면 모든 타일을 읽기 전용으로 전환';
}

function toggleGlobalViewOnly() {
  const controllable = wallState.tiles.filter((t) => {
    const rt = tiles.get(t.id);
    return rt && rt.kind !== 'ssh';
  });
  if (!controllable.length) { topStatus('제어 전환 가능한 타일이 없습니다'); return; }
  const target = !controllable.every((t) => t.viewOnly);
  for (const t of controllable) {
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
    const onMove = (ev) => {
      const dx = (ev.clientX - start.px) / rect.width;
      const dy = (ev.clientY - start.py) / rect.height;
      rt.state.x = Math.max(0, Math.min(1 - rt.state.w, start.x + dx));
      rt.state.y = Math.max(0, Math.min(1 - rt.state.h, start.y + dy));
      applyAllTileGeometry();
    };
    const onUp = () => {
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
    const minW = Math.min(180 / rect.width, 0.45);
    const minH = Math.min(120 / rect.height, 0.45);
    try { handle.setPointerCapture(e.pointerId); } catch {}
    const onMove = (ev) => {
      const dw = (ev.clientX - start.px) / rect.width;
      const dh = (ev.clientY - start.py) / rect.height;
      rt.state.w = Math.max(minW, Math.min(1 - rt.state.x, start.w + dw));
      rt.state.h = Math.max(minH, Math.min(1 - rt.state.y, start.h + dh));
      applyAllTileGeometry();
    };
    const onUp = () => {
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

// ---------------------------------------------------------------- RFB input wiring (with rotation!)

function mapPointer(rt, ev) {
  const { canvas } = rt;
  if (!canvas.width || !canvas.height) return null;
  const body = rt.el.querySelector('.tile-body');
  const br = body.getBoundingClientRect();
  if (!br.width || !br.height) return null;
  const rot = Number(rt.state.rotation) || 0;
  const isSwapped = rot === 90 || rot === 270;
  const wrapW = isSwapped ? br.height : br.width;
  const wrapH = isSwapped ? br.width : br.height;

  const cx = (ev.clientX - br.left - br.width / 2 - (rt.panX || 0)) / Math.max(0.01, rt.zoom || 1);
  const cy = (ev.clientY - br.top - br.height / 2 - (rt.panY || 0)) / Math.max(0.01, rt.zoom || 1);
  let ux, uy;
  if (rot === 90) { ux = cy; uy = -cx; }
  else if (rot === 270) { ux = -cy; uy = cx; }
  else if (rot === 180) { ux = -cx; uy = -cy; }
  else { ux = cx; uy = cy; }

  const lx = ux + wrapW / 2;
  const ly = uy + wrapH / 2;
  const scale = Math.min(wrapW / canvas.width, wrapH / canvas.height);
  if (!scale) return null;
  const dw = canvas.width * scale;
  const dh = canvas.height * scale;
  const ox = (wrapW - dw) / 2;
  const oy = (wrapH - dh) / 2;
  return {
    x: Math.max(0, Math.min(canvas.width - 1, Math.floor((lx - ox) / scale))),
    y: Math.max(0, Math.min(canvas.height - 1, Math.floor((ly - oy) / scale))),
  };
}

function mouseBit(button) {
  if (button === 0) return RFB_BUTTON.LEFT;
  if (button === 1) return RFB_BUTTON.MIDDLE;
  if (button === 2) return RFB_BUTTON.RIGHT;
  return 0;
}

function releaseInputs(rt) {
  const client = rt.client;
  if (!client || rt.kind === 'agent') { rt.heldKeys.clear(); rt.mask = 0; return; }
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
    if (e.pointerType === 'touch' && (rt.state.viewOnly || rt.touchMode)) return;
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
    if (e.pointerType === 'touch' && (rt.state.viewOnly || rt.touchMode)) return;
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
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setTileZoom(rt, (rt.zoom || 1) * (e.deltaY < 0 ? 1.2 : 1 / 1.2));
      return;
    }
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

  // Touch trackpad + in-app pinch-to-zoom/pan for VNC/RDP (works in BOTH view-only and control mode)
  const vcur = rt.el.querySelector('.rfb-vcursor');
  const placeRfbCursor = () => {
    if (!vcur) return;
    if (!rt.touchMode || rt.state.viewOnly || !canvas.width || !canvas.height) { vcur.style.display = 'none'; return; }
    const body = rt.el.querySelector('.tile-body');
    const bw = body?.clientWidth || 1, bh = body?.clientHeight || 1;
    const rot = Number(rt.state.rotation) || 0;
    const isSwapped = rot === 90 || rot === 270;
    const wrapW = isSwapped ? bh : bw, wrapH = isSwapped ? bw : bh;
    const scale = Math.min(wrapW / canvas.width, wrapH / canvas.height) || 1;
    const dw = canvas.width * scale, dh = canvas.height * scale;
    const ox = (wrapW - dw) / 2, oy = (wrapH - dh) / 2;
    const ux = ox + rt.rfbCur.x * dw - wrapW / 2;
    const uy = oy + rt.rfbCur.y * dh - wrapH / 2;
    let dx, dy;
    if (rot === 90) { dx = -uy; dy = ux; }
    else if (rot === 270) { dx = uy; dy = -ux; }
    else if (rot === 180) { dx = -ux; dy = -uy; }
    else { dx = ux; dy = uy; }
    const z = rt.zoom || 1;
    vcur.style.display = 'block';
    vcur.style.left = `${bw / 2 + (rt.panX || 0) + dx * z}px`;
    vcur.style.top = `${bh / 2 + (rt.panY || 0) + dy * z}px`;
  };
  rt.placeRfbCursor = placeRfbCursor;
  let tState = null;
  let lastTap = 0;
  let lastMoveT = 0;
  canvas.addEventListener('touchstart', (e) => {
    const t0 = e.touches[0];
    if (e.touches.length === 2) {
      if (tState?.lp) clearTimeout(tState.lp);
      const t1 = e.touches[1];
      const mx = (t0.clientX + t1.clientX) / 2, my = (t0.clientY + t1.clientY) / 2;
      const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      if (rt.touchMode && !rt.state.viewOnly) e.preventDefault();
      tState = {
        count: 2, sx: mx, sy: my, lx: mx, ly: my,
        startDist: dist, startZoom: rt.zoom || 1, startPanX: rt.panX || 0, startPanY: rt.panY || 0,
        pinching: (rt.zoom || 1) > 1.02, moved: false, longPressed: false, lp: null, at: Date.now(),
      };
      return;
    }
    if (rt.state.viewOnly && (rt.zoom || 1) > 1.02 && e.touches.length === 1) {
      e.preventDefault();
      tState = { count: 1, panning: true, sx: t0.clientX, sy: t0.clientY, startPanX: rt.panX || 0, startPanY: rt.panY || 0, moved: true, lp: null, at: Date.now() };
      return;
    }
    if (!rt.touchMode || rt.state.viewOnly) return;
    e.preventDefault();
    if (e.touches.length === 1) {
      const lp = setTimeout(() => {
        if (tState && !tState.moved && tState.count === 1) {
          tState.longPressed = true;
          const px = Math.floor(rt.rfbCur.x * Math.max(1, canvas.width - 1));
          const py = Math.floor(rt.rfbCur.y * Math.max(1, canvas.height - 1));
          rt.client?.sendPointer(RFB_BUTTON.RIGHT, px, py);
          rt.client?.sendPointer(0, px, py);
        }
      }, 500);
      tState = { count: 1, sx: t0.clientX, sy: t0.clientY, lx: t0.clientX, ly: t0.clientY, moved: false, longPressed: false, lp, at: Date.now() };
    }
    placeRfbCursor();
  }, { passive: false });
  canvas.addEventListener('touchmove', (e) => {
    if (!tState) return;
    const now = performance.now();
    if (e.touches.length === 2 && tState.startDist) {
      const t0 = e.touches[0], t1 = e.touches[1];
      const mx = (t0.clientX + t1.clientX) / 2, my = (t0.clientY + t1.clientY) / 2;
      const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      if (!tState.pinching && Math.abs(dist - tState.startDist) > 10) tState.pinching = true;
      if (tState.pinching) {
        e.preventDefault();
        tState.moved = true;
        setTileZoom(rt, tState.startZoom * (dist / tState.startDist), tState.startPanX + (mx - tState.sx), tState.startPanY + (my - tState.sy));
        return;
      }
      if (rt.touchMode && !rt.state.viewOnly) {
        e.preventDefault();
        const dy = my - tState.ly;
        if (Math.abs(dy) > 12) {
          tState.moved = true;
          tState.ly = my;
          const bit = dy > 0 ? RFB_BUTTON.WHEEL_UP : RFB_BUTTON.WHEEL_DOWN;
          rt.client?.sendPointer(bit, rt.lastPointer.x, rt.lastPointer.y);
          rt.client?.sendPointer(0, rt.lastPointer.x, rt.lastPointer.y);
        }
      }
      return;
    }
    if (tState.panning && e.touches.length === 1) {
      e.preventDefault();
      const t0 = e.touches[0];
      setTileZoom(rt, rt.zoom || 1, tState.startPanX + (t0.clientX - tState.sx), tState.startPanY + (t0.clientY - tState.sy));
      return;
    }
    if (!rt.touchMode || rt.state.viewOnly) return;
    e.preventDefault();
    if (tState.count === 1 && e.touches.length === 1) {
      const t0 = e.touches[0];
      const dx = t0.clientX - tState.lx, dy = t0.clientY - tState.ly;
      if (Math.hypot(t0.clientX - tState.sx, t0.clientY - tState.sy) > 6) {
        tState.moved = true;
        if (tState.lp) { clearTimeout(tState.lp); tState.lp = null; }
      }
      tState.lx = t0.clientX; tState.ly = t0.clientY;
      const r = canvas.getBoundingClientRect();
      rt.rfbCur.x = Math.max(0, Math.min(1, rt.rfbCur.x + (dx * 1.25) / Math.max(1, r.width)));
      rt.rfbCur.y = Math.max(0, Math.min(1, rt.rfbCur.y + (dy * 1.25) / Math.max(1, r.height)));
      placeRfbCursor();
      if (now - lastMoveT >= 28) {
        lastMoveT = now;
        const px = Math.floor(rt.rfbCur.x * Math.max(1, canvas.width - 1));
        const py = Math.floor(rt.rfbCur.y * Math.max(1, canvas.height - 1));
        rt.lastPointer = { x: px, y: py };
        rt.client?.sendPointer(rt.mask, px, py);
      }
    }
  }, { passive: false });
  canvas.addEventListener('touchend', (e) => {
    if (!tState) return;
    if (tState.lp) clearTimeout(tState.lp);
    if (rt.touchMode && !rt.state.viewOnly && !tState.pinching && !tState.panning) {
      e.preventDefault();
      if (!tState.moved && !tState.longPressed) {
        const px = Math.floor(rt.rfbCur.x * Math.max(1, canvas.width - 1));
        const py = Math.floor(rt.rfbCur.y * Math.max(1, canvas.height - 1));
        if (tState.count === 2) {
          rt.client?.sendPointer(RFB_BUTTON.RIGHT, px, py);
          rt.client?.sendPointer(0, px, py);
        } else if (Date.now() - tState.at < 380) {
          const now = Date.now();
          const clicks = now - lastTap < 320 ? 2 : 1;
          lastTap = now;
          for (let i = 0; i < clicks; i += 1) {
            rt.client?.sendPointer(RFB_BUTTON.LEFT, px, py);
            rt.client?.sendPointer(0, px, py);
          }
        }
      }
    }
    if (e.touches.length === 0) tState = null;
  }, { passive: false });
}

// ---------------------------------------------------------------- unified key/text dispatch (vkbd + AI Assistant)

const SPECIAL_KEYSYM = {
  Escape: 0xff1b, Tab: 0xff09, Enter: 0xff0d, Backspace: 0xff08, Delete: 0xffff,
  Home: 0xff50, End: 0xff57, PageUp: 0xff55, PageDown: 0xff56,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  Hangul: 0xff31,
  F1: 0xffbe, F2: 0xffbf, F3: 0xffc0, F4: 0xffc1, F5: 0xffc2, F6: 0xffc3,
  F7: 0xffc4, F8: 0xffc5, F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
};
const MOD_KEYSYM = { ctrl: 0xffe3, alt: 0xffe9, meta: 0xffeb, shift: 0xffe1 };
const KEY_TO_MAC = {
  Escape: 53, Tab: 48, Enter: 36, Backspace: 51, Delete: 117,
  Home: 115, End: 119, PageUp: 116, PageDown: 121,
  ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97,
  F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111,
  c: 8, v: 9, z: 6, a: 0, s: 1, d: 2, f: 3, x: 7, q: 12, w: 13, r: 15, l: 37,
};
const KEY_TO_SSH = {
  Escape: '\x1b', Tab: '\t', Enter: '\r', Backspace: '\x7f', Delete: '\x1b[3~',
  Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
  ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS',
  F5: '\x1b[15~', F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~',
  F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
};

function sendActionToTile(rt, act) {
  if (!rt || !rt.client || !act) return;
  if (act.action === 'type_text') {
    const text = String(act.text || '');
    if (rt.kind === 'ssh') {
      rt.client.sendData(text + (act.enter ? '\r' : ''));
      rt.client.focus?.();
      return;
    }
    if (rt.state.viewOnly) { flashViewOnly(rt); return; }
    if (rt.kind === 'agent') {
      if (text) rt.client.sendText(text);
      if (act.enter) rt.client.sendKeyTap(36, 'Enter');
      return;
    }
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp >= 32 && cp <= 0xff) {
        rt.client.sendKey(true, cp);
        rt.client.sendKey(false, cp);
      } else if (cp > 0xff && cp <= 0x10ffff) {
        // Standard RFB/X11 Unicode keysym (0x01000000 | codepoint)
        const sym = 0x01000000 | cp;
        rt.client.sendKey(true, sym);
        rt.client.sendKey(false, sym);
      }
    }
    if (act.enter) {
      rt.client.sendKey(true, 0xff0d);
      rt.client.sendKey(false, 0xff0d);
    }
    return;
  }

  if (act.action === 'send_key') {
    const key = String(act.key || '');
    const mods = Array.isArray(act.mods) ? act.mods : [];
    if (rt.kind === 'ssh') {
      let seq = KEY_TO_SSH[key] || (key.length === 1 ? key : '');
      if (mods.includes('ctrl') && key.length === 1) {
        const code = key.toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) seq = String.fromCharCode(code - 64);
      }
      if (mods.includes('alt') && seq) seq = `\x1b${seq}`;
      if (seq) rt.client.sendData(seq);
      rt.client.focus?.();
      return;
    }
    if (rt.state.viewOnly) { flashViewOnly(rt); return; }
    if (rt.kind === 'agent') {
      if (key === 'Hangul') { rt.client.triggerHanEng(); return; }
      const code = KEY_TO_MAC[key] ?? KEY_TO_MAC[key.toLowerCase()];
      if (code !== undefined) {
        if (mods.length) rt.client.sendInput({ cmd: 'combo', mods, code, key });
        else rt.client.sendKeyTap(code, key);
      } else if (key.length === 1) {
        rt.client.sendText(key);
      }
      return;
    }
    // VNC / RDP
    const sym = SPECIAL_KEYSYM[key] ?? (key.length === 1 ? key.codePointAt(0) : null);
    if (!sym) return;
    const modSyms = mods.map((m) => MOD_KEYSYM[m]).filter(Boolean);
    for (const ms of modSyms) rt.client.sendKey(true, ms);
    rt.client.sendKey(true, sym);
    rt.client.sendKey(false, sym);
    for (const ms of [...modSyms].reverse()) rt.client.sendKey(false, ms);
  }
}

function toggleOsKeyboardForTile(rt) {
  if (!rt) { topStatus('먼저 원격 타일을 선택하세요'); return; }
  const ae = document.activeElement;
  const isAlreadyOpen = document.body.classList.contains('kbd-open')
    || ae === rt.client?.ime
    || ae === document.getElementById('vkbd-text-input');
  if (isAlreadyOpen) {
    if (rt.kind === 'agent') rt.client?.setNativeKeyboard?.(false);
    try { ae?.blur?.(); } catch {}
    return;
  }
  if (rt.kind === 'agent') {
    if (rt.state.viewOnly || !rt.client?.controlling) {
      topStatus('읽기 전용 또는 연결 중 — 👁️→🖱️ 제어 가능 전환 후 키보드를 여세요');
      return;
    }
    rt.client?.setNativeKeyboard?.(true);
    return;
  }
  if (rt.kind === 'ssh') {
    try { rt.client?.ime?.focus?.({ preventScroll: true }); } catch {}
    return;
  }
  // VNC / RDP: focus the unified UTF-8 input bar inside #vkbd so OS Korean IME works cleanly
  if (rt.state.viewOnly) { flashViewOnly(rt); return; }
  vkbdChat?.setVkbdOpen?.(true);
  const inp = document.getElementById('vkbd-text-input');
  try { inp?.focus?.({ preventScroll: true }); } catch {}
}

function toggleTileTouchMode(rt) {
  if (!rt) return false;
  if (rt.kind === 'agent') return rt.client?.toggleInputMode?.() === 'touch';
  rt.touchMode = !rt.touchMode;
  const vcur = rt.el.querySelector('.rfb-vcursor');
  if (vcur) vcur.style.display = rt.touchMode && !rt.state.viewOnly ? 'block' : 'none';
  return rt.touchMode;
}

// ---------------------------------------------------------------- init & bindings

function bindUI() {
  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => setPreset(btn.dataset.preset));
  });
  document.querySelectorAll('#proto-filters .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      activeFilter = chip.dataset.filter || 'all';
      document.querySelectorAll('#proto-filters .chip').forEach((c) => c.classList.toggle('active', c === chip));
      renderHosts();
    });
  });
  searchInputEl?.addEventListener('input', () => {
    searchQuery = searchInputEl.value || '';
    renderHosts();
  });
  $('#btn-add-connection').addEventListener('click', () => openDialog(null));
  $('#btn-empty-add').addEventListener('click', () => openDialog(null));
  $('#btn-wall-add')?.addEventListener('click', () => openDialog(null));
  $('#btn-open-all')?.addEventListener('click', openAllFiltered);
  $('#btn-open-all-empty')?.addEventListener('click', openAllFiltered);
  $('#btn-close-all')?.addEventListener('click', closeAllTiles);
  $('#btn-toggle-sidebar')?.addEventListener('click', () => {
    setSidebarOpen(sidebarEl?.classList.contains('collapsed'));
  });
  sidebarBackdropEl?.addEventListener('click', () => setSidebarOpen(false));
  // Mobile bottom dock & ⋮ action sheet
  const mSheet = document.getElementById('mobile-sheet');
  const mSheetBd = document.getElementById('mobile-sheet-backdrop');
  const setSheetOpen = (open) => {
    if (mSheet) mSheet.hidden = !open;
    if (mSheetBd) mSheetBd.hidden = !open;
  };
  document.getElementById('btn-mobile-more')?.addEventListener('click', () => setSheetOpen(Boolean(mSheet?.hidden)));
  document.getElementById('mdock-more')?.addEventListener('click', () => setSheetOpen(Boolean(mSheet?.hidden)));
  document.getElementById('msheet-close')?.addEventListener('click', () => setSheetOpen(false));
  mSheetBd?.addEventListener('click', () => setSheetOpen(false));
  const curActiveRt = () => (activeTileId ? tiles.get(activeTileId) : null) || tiles.values().next().value || null;
  document.getElementById('mdock-ctrl')?.addEventListener('click', () => {
    const rt = curActiveRt();
    if (!rt || rt.kind === 'ssh') return;
    toggleTileViewOnly(rt.id);
    syncMobileDock();
  });
  document.getElementById('mdock-oskbd')?.addEventListener('click', () => {
    const rt = curActiveRt();
    if (!rt) { topStatus('먼저 원격 타일을 선택하세요'); return; }
    toggleOsKeyboardForTile(rt);
  });
  document.getElementById('mdock-vkbd')?.addEventListener('click', () => {
    vkbdChat?.setVkbdOpen?.(Boolean(document.getElementById('vkbd')?.hidden));
  });
  document.getElementById('mdock-zoom')?.addEventListener('click', () => {
    const rt = curActiveRt();
    if (!rt) return;
    const z = cycleTileZoom(rt);
    topStatus(`확대 비율: ${z.toFixed(1)}×`);
  });
  document.getElementById('mdock-chat')?.addEventListener('click', () => {
    vkbdChat?.setChatOpen?.(Boolean(document.getElementById('chat-drawer')?.hidden));
  });
  document.querySelectorAll('[data-ms-preset]').forEach((b) => {
    b.addEventListener('click', () => {
      mobileStack = false;
      setPreset(b.dataset.msPreset);
      setSheetOpen(false);
    });
  });
  document.querySelectorAll('[data-ms-act]').forEach((b) => {
    b.addEventListener('click', () => {
      const act = b.dataset.msAct;
      const rt = curActiveRt();
      setSheetOpen(false);
      if (act === 'stack') { mobileStack = !mobileStack; renderMobileTabs(); }
      else if (act === 'zoom-reset' && rt) { setTileZoom(rt, 1, 0, 0); topStatus('확대 비율: 1.0×'); }
      else if (act === 'rot' && rt) rt.el.querySelector('.tile-rot')?.click();
      else if (act === 'fit' && rt) fitTileToAspect(rt);
      else if (act === 'tools' && rt) rt.el.querySelector('.tile-tools-btn')?.click();
      else if (act === 'max' && rt) toggleMaximize(rt.id);
      else if (act === 'touch' && rt) toggleTileTouchMode(rt);
      else if (act === 'close-tile' && rt) closeTile(rt.id);
      else if (act === 'global-vo') toggleGlobalViewOnly();
      else if (act === 'add') openDialog(null);
      else if (act === 'close-all') closeAllTiles();
    });
  });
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

  const relayoutNow = () => {
    clearTimeout(resizeRelayoutTimer);
    resizeRelayoutTimer = setTimeout(() => {
      if (wallState.preset === 'auto') {
        applyGridPositions();
        applyAllTileGeometry();
      } else {
        wallEl.classList.toggle('is-tiled', !isMobileViewport() && wallState.preset !== 'free');
        for (const rt of tiles.values()) {
          if (rt.kind === 'vnc' || rt.kind === 'rdp') applyCanvasRotation(rt);
        }
      }
    }, 80);
  };
  window.addEventListener('resize', relayoutNow);
  if (typeof ResizeObserver === 'function' && wallEl) {
    new ResizeObserver(relayoutNow).observe(wallEl);
  }
  let streamPollTimer = null;
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (dialogEl?.open) return;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'CANVAS' || ae.classList?.contains('agent-ime') || ae.classList?.contains('ssh-ime'))) return;
    const chatDrawer = document.getElementById('chat-drawer');
    if (chatDrawer && !chatDrawer.hidden) {
      document.getElementById('chat-close')?.click();
      return;
    }
    if (wallState.maxTileId) {
      wallState.maxTileId = null;
      applyAllTileGeometry();
      saveLayoutLocal();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) loadStreams().catch(() => {});
  });
  window.addEventListener('beforeunload', () => {
    if (streamPollTimer) clearInterval(streamPollTimer);
    for (const rt of tiles.values()) {
      if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
      disconnectClient(rt);
    }
  });
  streamPollTimer = setInterval(() => {
    if (!document.hidden) loadStreams().catch(() => {});
  }, 10000);
}

function setupVisualViewportSync() {
  const root = document.documentElement;
  let baselineH = window.innerHeight || 0;
  let lastOrientation = window.innerWidth > window.innerHeight ? 'land' : 'port';

  const isTextInputFocused = () => {
    const ae = document.activeElement;
    if (!ae) return false;
    const tag = ae.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
    if (ae.readOnly || ae.disabled) return false;
    if ((ae.getAttribute('inputmode') || '').toLowerCase() === 'none') return false;
    return true;
  };

  const apply = () => {
    const curOrientation = window.innerWidth > window.innerHeight ? 'land' : 'port';
    if (curOrientation !== lastOrientation) {
      lastOrientation = curOrientation;
      baselineH = window.innerHeight || 0;
    }
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    const isZoomed = Boolean(vv && vv.scale && vv.scale > 1.05);
    if (!isZoomed && h > baselineH) baselineH = h;
    if (!isZoomed) {
      root.style.setProperty('--vvh', `${Math.round(h)}px`);
      root.style.setProperty('--vvt', `${Math.round(top)}px`);
    }
    const mobile = isMobileViewport();
    const kbdOpen = mobile && !isZoomed && ((baselineH - h) > 110 || isTextInputFocused());
    const changed = document.body.classList.contains('kbd-open') !== kbdOpen;
    document.body.classList.toggle('kbd-open', kbdOpen);
    if (mobile && top > 0 && kbdOpen && !isZoomed) {
      try { window.scrollTo(0, 0); } catch {}
    }
    if (changed) {
      requestAnimationFrame(() => {
        for (const rt of tiles.values()) {
          if (rt.kind === 'vnc' || rt.kind === 'rdp') applyCanvasRotation(rt);
        }
      });
    }
  };

  apply();
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', apply);
    window.visualViewport.addEventListener('scroll', apply);
  }
  window.addEventListener('resize', apply);
  document.addEventListener('focusin', () => setTimeout(apply, 60));
  document.addEventListener('focusout', () => setTimeout(apply, 120));
}

async function init() {
  setupVisualViewportSync();
  bindUI();
  await Promise.all([loadStreams(), loadConnections()]);
  await loadLayout();

  const byKey = new Map(buildUnifiedHosts().map((h) => [h.key, h]));
  wallState.tiles = wallState.tiles.filter((t) => byKey.has(t.connectionId));
  if (wallState.maxTileId && !wallState.tiles.some((t) => t.id === wallState.maxTileId)) wallState.maxTileId = null;

  for (const t of wallState.tiles) {
    const h = byKey.get(t.connectionId);
    if (h) {
      if (!t.mediaW && h.dims?.w) { t.mediaW = h.dims.w; t.mediaH = h.dims.h; }
      createTileEl(t, h.raw, h.kind, { skipSave: true });
    }
  }
  if (wallState.preset !== 'free' && wallState.tiles.length > 0) applyGridPositions();
  if (isMobileViewport()) setSidebarOpen(false);
  updatePresetButtons();
  applyAllTileGeometry();
  renderHosts();

  vkbdChat = initVkbdAndChat({
    base: BASE,
    getActiveTile: () => (activeTileId ? tiles.get(activeTileId) : tiles.values().next().value || null),
    listHostsSummary: () => buildUnifiedHosts().map((h) => ({
      key: h.key,
      name: h.name,
      kind: h.kind,
      open: Boolean(findTileByConnectionKey(h.key)),
      portrait: Boolean(h.dims && h.dims.h > h.dims.w),
    })),
    openHostByKey: (key) => {
      const found = buildUnifiedHosts().find((h) => h.key === key);
      if (found) openHost(found);
      else topStatus(`호스트를 찾을 수 없음: ${key}`);
    },
    setPreset,
    sendToTile: sendActionToTile,
    toggleTileTouchMode,
    openOsKeyboard: toggleOsKeyboardForTile,
    topStatus,
  });
  if (wallState.tiles.length > 0 && !activeTileId) setActiveTile(wallState.tiles[0].id);
  if (new URLSearchParams(location.search).get('add') === '1') openDialog(null);
}

init();
