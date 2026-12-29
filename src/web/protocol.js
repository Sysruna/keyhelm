export const PROTOCOL_VERSION = 0x01;
export const HEADER_SIZE = 16;

export const MSG_TYPE = Object.freeze({
  VIDEO: 0x01,
  AUDIO: 0x02,
  LOSSLESS_TILE: 0x03,
  INPUT: 0x10,
  KEY_RELEASE_ALL: 0x1f,
  LOCK: 0x20,
  TELEMETRY: 0x30,
});

export const INPUT_KIND = Object.freeze({
  KEY_DOWN: 1,
  KEY_UP: 2,
  MOUSE_MOVE: 3,
  MOUSE_DOWN: 4,
  MOUSE_UP: 5,
  WHEEL: 6,
  IME_TEXT: 7,
  KEY_RELEASE_ALL: 0x1f,
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodePacket({ version = PROTOCOL_VERSION, msgType, flags = 0, seqNo = 0, ptsUs = 0n, payload = new Uint8Array(0) }) {
  const payloadBytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const buf = new Uint8Array(HEADER_SIZE + payloadBytes.byteLength);
  const view = new DataView(buf.buffer);
  view.setUint8(0, version & 0xff);
  view.setUint8(1, msgType & 0xff);
  view.setUint16(2, flags & 0xffff, false);
  view.setUint32(4, seqNo >>> 0, false);
  view.setBigUint64(8, BigInt(ptsUs), false);
  buf.set(payloadBytes, HEADER_SIZE);
  return buf;
}

export function decodePacket(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < HEADER_SIZE) {
    throw new Error(`Packet too short: ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    version: view.getUint8(0),
    msgType: view.getUint8(1),
    flags: view.getUint16(2, false),
    seqNo: view.getUint32(4, false),
    ptsUs: view.getBigUint64(8, false),
    payload: bytes.subarray(HEADER_SIZE),
  };
}

export function encodeInputPayload(ev) {
  if (ev.kind === INPUT_KIND.KEY_DOWN || ev.kind === INPUT_KIND.KEY_UP) {
    const codeBytes = textEncoder.encode(ev.code || '');
    const out = new Uint8Array(3 + codeBytes.byteLength);
    out[0] = ev.kind;
    out[1] = ev.modifiers || 0;
    out[2] = codeBytes.byteLength & 0xff;
    out.set(codeBytes.subarray(0, 255), 3);
    return out;
  }
  if (ev.kind === INPUT_KIND.MOUSE_MOVE) {
    const out = new Uint8Array(6);
    const v = new DataView(out.buffer);
    v.setUint8(0, INPUT_KIND.MOUSE_MOVE);
    v.setUint8(1, ev.absolute ? 1 : 0);
    v.setInt16(2, Math.max(-32768, Math.min(32767, Math.round(ev.dx || 0))), false);
    v.setInt16(4, Math.max(-32768, Math.min(32767, Math.round(ev.dy || 0))), false);
    return out;
  }
  if (ev.kind === INPUT_KIND.MOUSE_DOWN || ev.kind === INPUT_KIND.MOUSE_UP) {
    return new Uint8Array([ev.kind, (ev.button ?? 0) & 0xff]);
  }
  if (ev.kind === INPUT_KIND.WHEEL) {
    const out = new Uint8Array(5);
    const v = new DataView(out.buffer);
    v.setUint8(0, INPUT_KIND.WHEEL);
    v.setInt16(1, Math.max(-32768, Math.min(32767, Math.round(ev.deltaX || 0))), false);
    v.setInt16(3, Math.max(-32768, Math.min(32767, Math.round(ev.deltaY || 0))), false);
    return out;
  }
  if (ev.kind === INPUT_KIND.IME_TEXT) {
    const txt = textEncoder.encode(ev.text || '');
    const out = new Uint8Array(3 + txt.byteLength);
    const v = new DataView(out.buffer);
    v.setUint8(0, INPUT_KIND.IME_TEXT);
    v.setUint16(1, Math.min(65535, txt.byteLength), false);
    out.set(txt.subarray(0, 65535), 3);
    return out;
  }
  if (ev.kind === INPUT_KIND.KEY_RELEASE_ALL) {
    return new Uint8Array([INPUT_KIND.KEY_RELEASE_ALL]);
  }
  throw new Error(`Unknown input kind: ${ev.kind}`);
}

export function decodeInputPayload(payload) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (bytes.byteLength < 1) throw new Error('Empty input payload');
  const kind = bytes[0];
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === INPUT_KIND.KEY_DOWN || kind === INPUT_KIND.KEY_UP) {
    const modifiers = bytes[1] || 0;
    const len = bytes[2] || 0;
    const code = textDecoder.decode(bytes.subarray(3, 3 + len));
    return { kind, modifiers, code };
  }
  if (kind === INPUT_KIND.MOUSE_MOVE) {
    return { kind, absolute: bytes[1] === 1, dx: v.getInt16(2, false), dy: v.getInt16(4, false) };
  }
  if (kind === INPUT_KIND.MOUSE_DOWN || kind === INPUT_KIND.MOUSE_UP) {
    return { kind, button: bytes[1] || 0 };
  }
  if (kind === INPUT_KIND.WHEEL) {
    return { kind, deltaX: v.getInt16(1, false), deltaY: v.getInt16(3, false) };
  }
  if (kind === INPUT_KIND.IME_TEXT) {
    const len = v.getUint16(1, false);
    return { kind, text: textDecoder.decode(bytes.subarray(3, 3 + len)) };
  }
  if (kind === INPUT_KIND.KEY_RELEASE_ALL) {
    return { kind };
  }
  throw new Error(`Unknown input kind: ${kind}`);
}
