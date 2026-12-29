// ExternalBridgeAdapter — 3계열(pi4 아웃바운드 External Video/HID Bridge) 어댑터 (P3-02)
// 설계서 02_Universal_Adapter_and_PiKVM_Integration.md §5 (External Video/HID Bridge / pi-kvm 연계).
//
// pi4 는 캡쳐보드(외부 영상)와 USB HID 에뮬레이터를 들고 **스스로 서버로 접속(아웃바운드)**한다.
// 서버는 그 연결을 링크로 등록하고, 링크가 살아 있는 동안에만 영상 수신·입력 주입을 허용한다.
//  · 하트비트가 끊기면 STALE — 입력은 즉시 거부되고 영상은 마지막 프레임에서 멈춘다.
//  · 재접속은 지수 백오프(결정적 지터)로 계산해 브리지 쪽에서 사용한다.
import { MSG_TYPE } from '../protocol/framing.mjs';
import { NodeAdapter, ADAPTER_FAMILY, MEDIA_KIND, INPUT_MODE, PHYSICAL_MODE } from './node_adapter.mjs';

export const BRIDGE_LINK_STATE = Object.freeze({
  OFFLINE: 'OFFLINE',        // 아직 붙지 않음
  HANDSHAKING: 'HANDSHAKING',// hello 수신·검증 중
  READY: 'READY',            // 하트비트 살아 있음 — 영상·입력 허용
  STALE: 'STALE',            // 하트비트 기한 초과 — 입력 거부, 영상 정지
  CLOSED: 'CLOSED',          // 스스로 닫음
});

export const HID_COMMAND = Object.freeze({
  POINTER_ABS: 0x01,
  POINTER_REL: 0x02,
  KEY: 0x03,
  RELEASE_ALL: 0x04,
});

export const POWER_ACTION = Object.freeze({ POWER: 'power', RESET: 'reset' });

export const DEFAULT_HEARTBEAT_MS = 5000;
export const DEFAULT_LINK_TIMEOUT_MS = 15000;
export const BASE_RECONNECT_MS = 500;
export const MAX_RECONNECT_MS = 30000;

// HID 명령 페이로드 — pi4 의 gadget 이 그대로 UDC 로 밀어 넣는 바이트열.
export function encodeHidPointerAbs({ x, y, buttons = 0 }) {
  const cx = Math.max(0, Math.min(0xffff, Math.round(Number(x) || 0)));
  const cy = Math.max(0, Math.min(0xffff, Math.round(Number(y) || 0)));
  return Buffer.from([HID_COMMAND.POINTER_ABS, cx & 0xff, (cx >> 8) & 0xff, cy & 0xff, (cy >> 8) & 0xff, buttons & 0xff]);
}

export function encodeHidPointerRel({ dx, dy, buttons = 0 }) {
  const clamp = (v) => Math.max(-128, Math.min(127, Math.round(Number(v) || 0)));
  return Buffer.from([HID_COMMAND.POINTER_REL, clamp(dx) & 0xff, clamp(dy) & 0xff, buttons & 0xff]);
}

export function encodeHidKey({ scancode, pressed }) {
  const n = Math.max(0, Math.min(0xffff, Math.floor(Number(scancode) || 0)));
  return Buffer.from([HID_COMMAND.KEY, (n >> 8) & 0xff, n & 0xff, pressed ? 1 : 0]);
}

export const HID_RELEASE_ALL = Buffer.from([HID_COMMAND.RELEASE_ALL]);

export const MOUSE_BUTTON = Object.freeze({ none: 0, left: 1, right: 2, middle: 4 });

const POWER_CODES = Object.freeze({ [POWER_ACTION.POWER]: 0x01, [POWER_ACTION.RESET]: 0x02 });

export class ExternalBridgeAdapter extends NodeAdapter {
  constructor(options = {}) {
    super({ ...options, family: ADAPTER_FAMILY.EXTERNAL_BRIDGE });
    const hb = Number(options.heartbeatMs);
    const timeout = Number(options.linkTimeoutMs);
    this.heartbeatMs = Number.isFinite(hb) && hb > 0 ? hb : DEFAULT_HEARTBEAT_MS;
    this.linkTimeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_LINK_TIMEOUT_MS;
    this.maxBackoffMs = Number(options.maxBackoffMs) > 0 ? Number(options.maxBackoffMs) : MAX_RECONNECT_MS;
    this.link = {
      state: BRIDGE_LINK_STATE.OFFLINE,
      bridgeId: null,
      agentVersion: null,
      endpoint: null,
      nonce: null,
      attempts: 0,
      connectedAt: 0,
      lastSeenAt: 0,
      staleAt: 0,
      reason: null,
    };
    this.nonceSeq = 0;
    this.heldButtons = new Set();
    this.heldKeys = new Set();
    this.frameSeq = 0;
    this.frameStats = { frames: 0, bytes: 0, lossless: 0, lastFrameAt: 0 };
    this.physicalMode = null;
    this.powerHistory = [];
    this.rejectedHeartbeats = 0;
  }

  getLink() {
    return { ...this.link };
  }

  // 주입 클록: now 를 넘기면 그 값을, 아니면 어댑터 클록을 쓴다.
  _now(now) {
    if (typeof now === 'number' && Number.isFinite(now)) return now;
    return typeof this.clock === 'function' ? this.clock() : Date.now();
  }

  isLinkReady() {
    return this.link.state === BRIDGE_LINK_STATE.READY;
  }

  // 아웃바운드 브리지의 hello — 같은 bridgeId 의 재접속은 이어 붙이고, 다른 브리지는 거부한다.
  attach({ bridgeId, agentVersion = null, endpoint = null, now = null } = {}) {
    if (!bridgeId || typeof bridgeId !== 'string') return { ok: false, error: 'bridge_id_required' };
    const t = this._now(now);
    const same = this.link.bridgeId === bridgeId;
    if (this.link.state === BRIDGE_LINK_STATE.READY && this.link.bridgeId && !same) {
      return { ok: false, error: 'bridge_already_linked', current: this.link.bridgeId };
    }
    if (same && (this.link.state === BRIDGE_LINK_STATE.READY || this.link.state === BRIDGE_LINK_STATE.STALE)) {
      this.link.state = BRIDGE_LINK_STATE.READY;
      this.link.lastSeenAt = t;
      this.link.staleAt = 0;
      this.emit(MSG_TYPE.TELEMETRY, { type: 'BRIDGE_RESUMED', nodeId: this.nodeId, bridgeId });
      return { ok: true, resumed: true, link: this.getLink() };
    }
    this.nonceSeq += 1;
    this.link = {
      ...this.link,
      state: BRIDGE_LINK_STATE.READY,
      bridgeId,
      agentVersion,
      endpoint,
      nonce: `${this.nodeId}:${this.nonceSeq}`,
      attempts: 0,
      connectedAt: t,
      lastSeenAt: t,
      staleAt: 0,
      reason: null,
    };
    this.emit(MSG_TYPE.TELEMETRY, {
      type: 'BRIDGE_LINKED',
      nodeId: this.nodeId,
      bridgeId,
      agentVersion,
      heartbeatMs: this.heartbeatMs,
      linkTimeoutMs: this.linkTimeoutMs,
    });
    return { ok: true, resumed: false, link: this.getLink() };
  }

  heartbeat({ bridgeId, now = null, fps = null, rttMs = null } = {}) {
    const t = this._now(now);
    if (this.link.state === BRIDGE_LINK_STATE.OFFLINE || this.link.state === BRIDGE_LINK_STATE.CLOSED) {
      return { ok: false, error: 'link_not_open', state: this.link.state };
    }
    if (bridgeId !== undefined && bridgeId !== this.link.bridgeId) {
      this.rejectedHeartbeats += 1;
      return { ok: false, error: 'wrong_bridge', expected: this.link.bridgeId };
    }
    const recovered = this.link.state === BRIDGE_LINK_STATE.STALE;
    this.link.state = BRIDGE_LINK_STATE.READY;
    this.link.lastSeenAt = t;
    this.link.staleAt = 0;
    const telemetry = { type: recovered ? 'BRIDGE_RECOVERED' : 'BRIDGE_HEARTBEAT', nodeId: this.nodeId, bridgeId: this.link.bridgeId };
    if (fps !== null) telemetry.fps = Number(fps);
    if (rttMs !== null) telemetry.rttMs = Number(rttMs);
    this.emit(MSG_TYPE.TELEMETRY, telemetry);
    return { ok: true, recovered, link: this.getLink() };
  }

  // 서버 틱: 하트비트 기한을 넘긴 링크를 STALE 로 내리고 입력을 잠근다.
  tick(now = null) {
    const t = this._now(now);
    if (this.link.state !== BRIDGE_LINK_STATE.READY) return { changed: false, state: this.link.state };
    if (t - this.link.lastSeenAt < this.linkTimeoutMs) return { changed: false, state: this.link.state };
    const before = this.link.state;
    this.link.state = BRIDGE_LINK_STATE.STALE;
    this.link.staleAt = t;
    const released = this.releaseAllInputs();
    this.emit(MSG_TYPE.TELEMETRY, {
      type: 'BRIDGE_STALE',
      nodeId: this.nodeId,
      bridgeId: this.link.bridgeId,
      sinceMs: t - this.link.lastSeenAt,
    });
    return { changed: before !== this.link.state, state: this.link.state, released };
  }

  detach({ reason = 'detached', now = null } = {}) {
    const t = this._now(now);
    if (this.link.state === BRIDGE_LINK_STATE.OFFLINE) return { ok: false, error: 'link_not_open' };
    this.releaseAllInputs();
    this.link.state = BRIDGE_LINK_STATE.CLOSED;
    this.link.reason = reason;
    this.link.staleAt = t;
    this.emit(MSG_TYPE.TELEMETRY, { type: 'BRIDGE_CLOSED', nodeId: this.nodeId, bridgeId: this.link.bridgeId, reason });
    return { ok: true, reason };
  }

  // 재접속 백오프: 500ms 부터 2배씩, 상한 30초. 지터는 attempt 로 결정된다(테스트 재현성).
  nextReconnectDelayMs(attempt = this.link.attempts + 1) {
    const n = Math.max(1, Math.floor(Number(attempt) || 1));
    const base = Math.min(this.maxBackoffMs, BASE_RECONNECT_MS * 2 ** (n - 1));
    const jitter = (n * 37) % 251;
    return Math.min(this.maxBackoffMs, base + jitter);
  }

  async startSession(config) {
    if (this.link.state !== BRIDGE_LINK_STATE.READY) {
      return { ok: false, error: 'bridge_not_connected', link_state: this.link.state };
    }
    const begin = this._beginSession({ ...config, media_kind: MEDIA_KIND.VIDEO });
    if (!begin.ok) return begin;
    this.heldButtons.clear();
    this.heldKeys.clear();
    this.physicalMode = (this.config.physical_modes || [])[0] || null;
    return { ok: true, config: this.getConfig(), physical_mode: this.physicalMode };
  }

  async stopSession(reason = 'stopped') {
    const stopped = await super.stopSession(reason);
    this.physicalMode = null;
    return stopped;
  }

  // 캡쳐보드 프레임 수신 — 링크가 살아 있을 때만 데이터 평면으로 흘린다.
  ingestFrame({ payload = null, bytes = 0, tiles = 0, lossless = false, keyframe = true, ptsUs = 0n, now = null } = {}) {
    if (!this._requireRunning()) return { ok: false, reason: 'session_not_running' };
    if (this.link.state !== BRIDGE_LINK_STATE.READY) return { ok: false, reason: 'link_not_ready', link_state: this.link.state };
    const t = this._now(now);
    const body = payload instanceof Uint8Array ? payload : new Uint8Array(0);
    const size = body.byteLength || Number(bytes) || 0;
    this.frameSeq += 1;
    this.frameStats.frames += 1;
    this.frameStats.bytes += size;
    this.frameStats.lastFrameAt = t;
    if (lossless) this.frameStats.lossless += 1;
    const msgType = lossless ? MSG_TYPE.LOSSLESS_TILE : MSG_TYPE.VIDEO_FRAME;
    this.emit(msgType, body, keyframe ? 1 : 0, Number(ptsUs) || 0);
    return { ok: true, seq: this.frameSeq, msg_type: msgType, bytes: size, tiles, lossless: Boolean(lossless) };
  }

  injectInput(event = {}) {
    if (!this._requireRunning()) return { accepted: false, reason: 'session_not_running' };
    if (this.link.state !== BRIDGE_LINK_STATE.READY) {
      return { accepted: false, reason: 'link_not_ready', link_state: this.link.state };
    }
    const modes = this.config.input_modes || [];
    if (!event || typeof event !== 'object') return { accepted: false, reason: 'invalid_event' };

    if (event.kind === 'pointer') {
      const relative = event.space === 'relative';
      const mode = relative ? INPUT_MODE.RELATIVE_POINTER : INPUT_MODE.ABSOLUTE_POINTER;
      if (!modes.includes(mode)) return { accepted: false, reason: 'input_mode_not_negotiated', mode };
      const { width, height } = this.config.resolution;
      const nx = Number(event.x);
      const ny = Number(event.y);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) return { accepted: false, reason: 'invalid_coordinates' };
      const buttonName = event.button && event.button !== 'none' ? event.button : 'left';
      const bit = MOUSE_BUTTON[buttonName];
      if (bit === undefined) return { accepted: false, reason: 'unsupported_button', button: event.button };
      const pressed = event.pressed !== false;
      if (pressed) this.heldButtons.add(buttonName);
      else this.heldButtons.delete(buttonName);
      let mask = 0;
      for (const name of this.heldButtons) mask |= MOUSE_BUTTON[name] || 0;

      if (relative) {
        const dx = Math.max(-32768, Math.min(32767, Math.round(nx)));
        const dy = Math.max(-32768, Math.min(32767, Math.round(ny)));
        this.emit(MSG_TYPE.INPUT_MOUSE, encodeHidPointerRel({ dx, dy, buttons: mask }));
        return { accepted: true, dx, dy, relative: true, buttons: mask };
      }
      const x = event.space === 'normalized' ? nx * (width - 1) : nx;
      const y = event.space === 'normalized' ? ny * (height - 1) : ny;
      if (x < 0 || y < 0 || x > width - 1 || y > height - 1) {
        return { accepted: false, reason: 'coordinates_out_of_bounds' };
      }
      const cx = Math.round((x / Math.max(1, width - 1)) * 0xffff);
      const cy = Math.round((y / Math.max(1, height - 1)) * 0xffff);
      this.emit(MSG_TYPE.INPUT_MOUSE, encodeHidPointerAbs({ x: cx, y: cy, buttons: mask }));
      return { accepted: true, x: Math.round(x), y: Math.round(y), hid: { x: cx, y: cy }, buttons: mask };
    }

    if (event.kind === 'key') {
      if (!modes.includes(INPUT_MODE.SCANCODE_KEYBOARD)) {
        return { accepted: false, reason: 'input_mode_not_negotiated', mode: INPUT_MODE.SCANCODE_KEYBOARD };
      }
      const scancode = Number(event.scancode);
      if (!Number.isInteger(scancode) || scancode < 0 || scancode > 0xffff) {
        return { accepted: false, reason: 'invalid_scancode' };
      }
      const pressed = event.pressed !== false;
      if (pressed) this.heldKeys.add(scancode);
      else this.heldKeys.delete(scancode);
      this.emit(MSG_TYPE.INPUT_KEY, encodeHidKey({ scancode, pressed }));
      return { accepted: true, scancode, pressed };
    }

    return { accepted: false, reason: 'unsupported_input', kind: event.kind ?? null };
  }

  // 물리 모드(live_pass/air_work/multi_link) 전환 — 협상된 모드만 허용한다.
  setPhysicalMode(mode) {
    if (!this._requireRunning()) return { ok: false, error: 'session_not_running' };
    const allowed = this.config.physical_modes || [];
    if (!allowed.includes(mode)) return { ok: false, error: 'physical_mode_not_negotiated', mode, allowed };
    this.physicalMode = mode;
    this.emit(MSG_TYPE.TELEMETRY, { type: 'PHYSICAL_MODE_CHANGED', nodeId: this.nodeId, mode });
    return { ok: true, mode };
  }

  // 물리 전원·리셋 — pi4 의 릴레이/GPIO 를 통해야 하므로 capability 로 잠근다.
  powerAction(action) {
    if (!this.capabilities.physical_power_control) return { ok: false, error: 'power_control_not_supported' };
    const code = POWER_CODES[action];
    if (code === undefined) return { ok: false, error: 'unknown_power_action', allowed: Object.keys(POWER_CODES) };
    if (!this._requireRunning()) return { ok: false, error: 'session_not_running' };
    if (this.link.state !== BRIDGE_LINK_STATE.READY) return { ok: false, error: 'link_not_ready', link_state: this.link.state };
    const t = this._now();
    this.powerHistory.push({ action, at: t });
    if (this.powerHistory.length > 16) this.powerHistory.shift();
    this.emit(MSG_TYPE.TELEMETRY, { type: 'BRIDGE_POWER', nodeId: this.nodeId, action, code });
    return { ok: true, action, code };
  }

  releaseAllInputs() {
    const held = this.heldKeys.size + this.heldButtons.size;
    if (!this._requireRunning()) {
      this.heldKeys.clear();
      this.heldButtons.clear();
      return { released: held, kind: 'external_bridge_inputs' };
    }
    for (const scancode of this.heldKeys) this.emit(MSG_TYPE.INPUT_KEY, encodeHidKey({ scancode, pressed: false }));
    if (this.heldButtons.size > 0) this.emit(MSG_TYPE.INPUT_MOUSE, encodeHidPointerAbs({ x: 0, y: 0, buttons: 0 }));
    this.heldKeys.clear();
    this.heldButtons.clear();
    this.emit(MSG_TYPE.INPUT_KEY, HID_RELEASE_ALL);
    return { released: held, kind: 'external_bridge_inputs' };
  }

  getStats() {
    return {
      state: this.state,
      link: this.getLink(),
      frames: { ...this.frameStats, seq: this.frameSeq },
      physicalMode: this.physicalMode,
      heldButtons: Array.from(this.heldButtons),
      heldKeys: Array.from(this.heldKeys),
      governor: this.governorProfile,
    };
  }
}
