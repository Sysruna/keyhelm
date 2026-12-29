// DesktopAdapter — 2계열(OS 컴포지터/프레임버퍼) 어댑터 (P3-01)
// 미디어는 협상된 해상도·코덱의 영상 스트림, 입력은 정규화 좌표·스캔코드로 정규화한다.
import { MSG_TYPE } from '../protocol/framing.mjs';
import { NodeAdapter, ADAPTER_FAMILY, MEDIA_KIND, INPUT_MODE } from './node_adapter.mjs';

export const MOUSE_BUTTON = Object.freeze({ none: 0, left: 1, right: 2, middle: 4 });

// 포인터 패킷: x(2B) y(2B) buttonMask(1B) flags(1B)
export function encodePointerPayload({ x, y, buttonMask = 0, flags = 0 }) {
  const buf = Buffer.alloc(6);
  buf.writeUInt16LE(Math.max(0, Math.min(0xffff, Math.round(x))), 0);
  buf.writeUInt16LE(Math.max(0, Math.min(0xffff, Math.round(y))), 2);
  buf.writeUInt8(buttonMask & 0xff, 4);
  buf.writeUInt8(flags & 0xff, 5);
  return buf;
}

// 키 패킷: scancodeHi(1B) scancodeLo(1B) flags(1B) — flags bit0 = pressed
export function encodeKeyPayload({ scancode, pressed }) {
  const n = Math.max(0, Math.min(0xffff, Math.floor(Number(scancode) || 0)));
  return Buffer.from([(n >> 8) & 0xff, n & 0xff, pressed ? 1 : 0]);
}

export class DesktopAdapter extends NodeAdapter {
  constructor(options = {}) {
    super({ ...options, family: ADAPTER_FAMILY.DESKTOP });
    this.heldButtons = new Set();
    this.heldKeys = new Set();
    this.frameSeq = 0;
  }

  async startSession(config) {
    const begin = this._beginSession({ ...config, media_kind: MEDIA_KIND.VIDEO });
    if (!begin.ok) return begin;
    this.heldButtons.clear();
    this.heldKeys.clear();
    return { ok: true, config: this.getConfig() };
  }

  applyGovernorProfile(profile = {}) {
    const result = super.applyGovernorProfile(profile);
    if (this._requireRunning() && Number.isFinite(result.applied.max_fps)) {
      this.config.max_fps = result.applied.max_fps;
    }
    return result;
  }

  // 캡처된 프레임 메타데이터를 영상 스트림 헤더로 내보낸다(부하·타일 통계 포함).
  writeFrame({ bytes = 0, tiles = 0, lossless = false } = {}) {
    if (!this._requireRunning()) return { ok: false, reason: 'session_not_running' };
    this.frameSeq += 1;
    this.emit(MSG_TYPE.TELEMETRY, {
      type: 'DESKTOP_FRAME',
      nodeId: this.nodeId,
      seq: this.frameSeq,
      codec: this.config.codec,
      bytes,
      tiles,
      lossless: Boolean(lossless),
    });
    return { ok: true, seq: this.frameSeq };
  }

  injectInput(event = {}) {
    if (!this._requireRunning()) return { accepted: false, reason: 'session_not_running' };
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
      if (relative) {
        const dx = Math.max(-width, Math.min(width, Math.round(nx)));
        const dy = Math.max(-height, Math.min(height, Math.round(ny)));
        this.emit(MSG_TYPE.INPUT_MOUSE, encodePointerPayload({ x: dx & 0xffff, y: dy & 0xffff, buttonMask: 0, flags: 2 }));
        return { accepted: true, dx, dy, relative: true };
      }
      const x = event.space === 'normalized' ? nx * (width - 1) : nx;
      const y = event.space === 'normalized' ? ny * (height - 1) : ny;
      if (x < 0 || y < 0 || x > width - 1 || y > height - 1) {
        return { accepted: false, reason: 'coordinates_out_of_bounds' };
      }
      const buttonName = event.button && event.button !== 'none' ? event.button : 'left';
      const bit = MOUSE_BUTTON[buttonName];
      if (bit === undefined) return { accepted: false, reason: 'unsupported_button', button: event.button };
      const pressed = event.pressed !== false;
      if (pressed) this.heldButtons.add(buttonName);
      else this.heldButtons.delete(buttonName);
      let mask = 0;
      for (const name of this.heldButtons) mask |= MOUSE_BUTTON[name] || 0;
      this.emit(MSG_TYPE.INPUT_MOUSE, encodePointerPayload({ x, y, buttonMask: mask, flags: pressed ? 1 : 0 }));
      return { accepted: true, x: Math.round(x), y: Math.round(y), buttonMask: mask };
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
      this.emit(MSG_TYPE.INPUT_KEY, encodeKeyPayload({ scancode, pressed }));
      return { accepted: true, scancode, pressed };
    }

    return { accepted: false, reason: 'unsupported_input', kind: event.kind ?? null };
  }

  releaseAllInputs() {
    if (!this._requireRunning()) {
      const pending = this.heldButtons.size + this.heldKeys.size;
      this.heldButtons.clear();
      this.heldKeys.clear();
      return { released: pending, kind: 'desktop_inputs' };
    }
    let released = 0;
    for (const scancode of this.heldKeys) {
      this.emit(MSG_TYPE.INPUT_KEY, encodeKeyPayload({ scancode, pressed: false }));
      released += 1;
    }
    if (this.heldButtons.size > 0) {
      this.emit(MSG_TYPE.INPUT_MOUSE, encodePointerPayload({ x: 0, y: 0, buttonMask: 0, flags: 0 }));
      released += this.heldButtons.size;
    }
    this.heldButtons.clear();
    this.heldKeys.clear();
    this.emit(MSG_TYPE.KEY_RELEASE_ALL, new Uint8Array(0));
    return { released, kind: 'desktop_inputs' };
  }

  getStats() {
    return {
      state: this.state,
      frameSeq: this.frameSeq,
      heldButtons: Array.from(this.heldButtons),
      heldKeys: Array.from(this.heldKeys),
      governor: this.governorProfile,
    };
  }
}
