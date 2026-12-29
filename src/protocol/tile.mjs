export const TILE_CODEC = Object.freeze({ PNG: 0, WEBP: 1, COPY_RECT: 2 });
export function encodeLosslessTile({ x, y, codec = TILE_CODEC.WEBP, data }) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out = new Uint8Array(8 + bytes.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, x & 0xffff, false);
  dv.setUint16(2, y & 0xffff, false);
  dv.setUint16(4, codec & 0xffff, false);
  dv.setUint16(6, 0, false);
  out.set(bytes, 8);
  return out;
}
export function encodeCopyRect({ dstX, dstY, srcX, srcY, width, height }) {
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, dstX & 0xffff, false);
  dv.setUint16(2, dstY & 0xffff, false);
  dv.setUint16(4, TILE_CODEC.COPY_RECT, false);
  dv.setUint16(6, 0, false);
  dv.setUint16(8, srcX & 0xffff, false);
  dv.setUint16(10, srcY & 0xffff, false);
  dv.setUint16(12, width & 0xffff, false);
  dv.setUint16(14, height & 0xffff, false);
  return out;
}
export function decodeTilePayload(payload) {
  const u8 = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (u8.byteLength < 8) throw new RangeError("Tile <8");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const x = dv.getUint16(0, false); const y = dv.getUint16(2, false); const codec = dv.getUint16(4, false);
  if (codec === TILE_CODEC.COPY_RECT) {
    if (u8.byteLength < 16) throw new RangeError("CopyRect <16");
    return { codec, dstX: x, dstY: y, srcX: dv.getUint16(8, false), srcY: dv.getUint16(10, false), width: dv.getUint16(12, false), height: dv.getUint16(14, false) };
  }
  return { codec, x, y, data: u8.subarray(8) };
}

/**
 * P2-02: CopyRect 영역을 캔버스 경계 안으로 잘라낸다.
 * 픽셀 재전송 없이 기존 영역을 복사할 때, 소스/대상이 캔버스를 벗어나면
 * 실제로 복사 가능한 크기만 돌려주고 불가능하면 null을 낸다.
 */
export function clampCopyRect(rect, canvasWidth, canvasHeight) {
  if (!rect) return null;
  const dstX = Math.trunc(rect.dstX) || 0;
  const dstY = Math.trunc(rect.dstY) || 0;
  const srcX = Math.trunc(rect.srcX) || 0;
  const srcY = Math.trunc(rect.srcY) || 0;
  const width = Math.trunc(rect.width) || 0;
  const height = Math.trunc(rect.height) || 0;
  if (width <= 0 || height <= 0) return null;
  if (dstX < 0 || dstY < 0 || srcX < 0 || srcY < 0) return null;
  const clippedWidth = Math.min(width, canvasWidth - srcX, canvasWidth - dstX);
  const clippedHeight = Math.min(height, canvasHeight - srcY, canvasHeight - dstY);
  if (clippedWidth <= 0 || clippedHeight <= 0) return null;
  return { dstX, dstY, srcX, srcY, width: clippedWidth, height: clippedHeight };
}
