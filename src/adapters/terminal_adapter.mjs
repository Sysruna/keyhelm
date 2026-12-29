// TerminalAdapter — 1계열(PTY/원격 셸) 어댑터 (P3-01)
// 미디어는 UTF-8/ANSI 텍스트 스트림, 입력은 키 스트로크 바이트열로 정규화한다.
import { MSG_TYPE } from '../protocol/framing.mjs';
import { NodeAdapter, ADAPTER_FAMILY, MEDIA_KIND } from './node_adapter.mjs';

// 입력 키 이름 → 터미널로 보낼 바이트. 제어문자는 Ctrl 조합으로 만든다.
const KEY_BYTES = Object.freeze({
  Enter: '\r',
  Tab: '\t',
  Backspace: '\x7f',
  Escape: '\x1b',
  Space: ' ',
  ArrowUp: '\x1b[A',
  ArrowDown: '\x1b[B',
  ArrowRight: '\x1b[C',
  ArrowLeft: '\x1b[D',
  Home: '\x1b[H',
  End: '\x1b[F',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  Delete: '\x1b[3~',
});

const MAX_TEXT_CHUNK = 4096;

export function encodeTerminalKey(event = {}) {
  if (!event || typeof event !== 'object') return { ok: false, reason: 'invalid_event' };
  if (event.kind === 'text') {
    if (typeof event.text !== 'string' || event.text.length === 0) {
      return { ok: false, reason: 'empty_text' };
    }
    if (event.text.length > MAX_TEXT_CHUNK) return { ok: false, reason: 'text_too_long' };
    return { ok: true, bytes: Buffer.from(event.text, 'utf8') };
  }
  if (event.kind === 'key') {
    const key = String(event.key || '');
    if (event.ctrl && /^[a-zA-Z]$/.test(key)) {
      return { ok: true, bytes: Buffer.from([key.toUpperCase().charCodeAt(0) - 64]) };
    }
    if (Object.prototype.hasOwnProperty.call(KEY_BYTES, key)) {
      return { ok: true, bytes: Buffer.from(KEY_BYTES[key], 'utf8') };
    }
    return { ok: false, reason: 'unsupported_key', key };
  }
  return { ok: false, reason: 'unsupported_input', kind: event.kind ?? null };
}

export class TerminalAdapter extends NodeAdapter {
  constructor(options = {}) {
    super({ ...options, family: ADAPTER_FAMILY.TERMINAL });
    this.pendingBytes = 0;
    this.outputSeq = 0;
  }

  async startSession(config) {
    const begin = this._beginSession({ ...config, media_kind: MEDIA_KIND.TEXT });
    if (!begin.ok) return begin;
    this.pendingBytes = 0;
    return { ok: true, config: this.getConfig() };
  }

  // PTY에서 읽은 출력을 브라우저(xterm.js)로 흘려보낸다.
  writeOutput(text) {
    if (!this._requireRunning()) return { ok: false, reason: 'session_not_running' };
    if (typeof text !== 'string') return { ok: false, reason: 'invalid_output' };
    if (text.length === 0) return { ok: true, bytes: 0 };
    this.outputSeq += 1;
    this.emit(MSG_TYPE.TELEMETRY, {
      type: 'TERMINAL_OUTPUT',
      nodeId: this.nodeId,
      seq: this.outputSeq,
      text,
    });
    return { ok: true, seq: this.outputSeq, bytes: Buffer.byteLength(text, 'utf8') };
  }

  injectInput(event) {
    if (!this._requireRunning()) return { accepted: false, reason: 'session_not_running' };
    const encoded = encodeTerminalKey(event);
    if (!encoded.ok) return { accepted: false, reason: encoded.reason };
    this.pendingBytes += encoded.bytes.length;
    this.emit(MSG_TYPE.INPUT_KEY, encoded.bytes);
    return { accepted: true, bytes: encoded.bytes.length };
  }

  releaseAllInputs() {
    const cleared = this.pendingBytes;
    this.pendingBytes = 0;
    if (this._requireRunning()) this.emit(MSG_TYPE.KEY_RELEASE_ALL, new Uint8Array(0));
    return { released: cleared, kind: 'terminal_buffer' };
  }

  getStats() {
    return { state: this.state, pendingBytes: this.pendingBytes, outputSeq: this.outputSeq };
  }
}
