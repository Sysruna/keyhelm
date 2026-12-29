export const PROTOCOL_VERSION = 1;
export const HEADER_SIZE = 16;

export const MSG_TYPE = Object.freeze({
  VIDEO_FRAME: 0x01,
  AUDIO_FRAME: 0x02,
  LOSSLESS_TILE: 0x03,
  INPUT: 0x10, INPUT_KEY: 0x10,
  INPUT_MOUSE: 0x11,
  KEY_RELEASE_ALL: 0x1f,
  CONTROL_LEASE: 0x20,
  TELEMETRY: 0x30,
});

export function encodePacket({ msgType, flags = 0, seqNo = 0, ptsUs = 0n, payload = new Uint8Array(0) }) {
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const buf = new ArrayBuffer(HEADER_SIZE + body.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, msgType & 0xff);
  view.setUint16(2, flags & 0xffff, false);
  view.setUint32(4, seqNo >>> 0, false);
  view.setBigUint64(8, BigInt(ptsUs), false);
  new Uint8Array(buf, HEADER_SIZE).set(body);
  return new Uint8Array(buf);
}

export function decodePacket(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < HEADER_SIZE) {
    throw new Error(`Packet too short: ${bytes.byteLength} < ${HEADER_SIZE}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported protocol version: ${version}`);
  }
  return {
    version,
    msgType: view.getUint8(1),
    flags: view.getUint16(2, false),
    seqNo: view.getUint32(4, false),
    ptsUs: view.getBigUint64(8, false),
    payload: bytes.subarray(HEADER_SIZE),
  };
}
