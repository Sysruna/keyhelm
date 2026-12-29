import { MSG_TYPE, decodePacket } from './protocol.js';

let canvas = null;
let ctx = null;
let ws = null;
let decoder = null;
let decoderConfigured = false;
let stats = {
  framesDecoded: 0,
  framesDropped: 0,
  decodeQueueSize: 0,
  tilesPatched: 0,
  wsConnected: false,
  lastSeqNo: 0,
};

function postStats() {
  self.postMessage({ type: 'stats', stats: { ...stats } });
}

function initDecoder() {
  if (typeof VideoDecoder === 'undefined') return null;
  if (decoder && decoder.state !== 'closed') return decoder;
  decoder = new VideoDecoder({
    output(frame) {
      if (ctx && canvas) {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        ctx.drawImage(frame, 0, 0);
      }
      frame.close();
      stats.framesDecoded += 1;
      stats.decodeQueueSize = decoder.decodeQueueSize;
    },
    error(err) {
      self.postMessage({ type: 'error', message: `VideoDecoder error: ${err.message}` });
      decoderConfigured = false;
    },
  });
  return decoder;
}

function handleVideoPacket(pkt) {
  const isKey = (pkt.flags & 0x0001) !== 0;
  const dec = initDecoder();
  if (!dec) {
    stats.framesDropped += 1;
    return;
  }
  if (!decoderConfigured) {
    if (!isKey) {
      stats.framesDropped += 1;
      return;
    }
    dec.configure({
      codec: 'avc1.42E01E',
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    });
    decoderConfigured = true;
  }
  if (!isKey && dec.decodeQueueSize >= 2) {
    stats.framesDropped += 1;
    stats.decodeQueueSize = dec.decodeQueueSize;
    return;
  }
  const chunk = new EncodedVideoChunk({
    type: isKey ? 'key' : 'delta',
    timestamp: Number(pkt.ptsUs),
    data: pkt.payload,
  });
  dec.decode(chunk);
  stats.decodeQueueSize = dec.decodeQueueSize;
}

async function handleLosslessTile(pkt) {
  // P2-02: 타일 헤더 8바이트의 코덱을 먼저 확인한다. 2 = CopyRect(픽셀 재전송 없는 영역 이동)
  if (!pkt.payload || pkt.payload.byteLength < 8) return;
  const tileHeader = new DataView(pkt.payload.buffer, pkt.payload.byteOffset, 8);
  const wideCodec = tileHeader.getUint16(4);
  const tileCodec = wideCodec === 2 ? 2 : tileHeader.getUint8(4);
  if (tileCodec === 2) {
    applyCopyRect(pkt.payload);
    return;
  }

  if (!ctx || pkt.payload.byteLength < 8) return;
  const v = new DataView(pkt.payload.buffer, pkt.payload.byteOffset, pkt.payload.byteLength);
  const x = v.getUint16(0, false);
  const y = v.getUint16(2, false);
  const mimeFlag = v.getUint16(4, false);
  const mime = mimeFlag === 1 ? 'image/webp' : 'image/png';
  const imgBytes = pkt.payload.subarray(8);
  const blob = new Blob([imgBytes], { type: mime });
  const bmp = await createImageBitmap(blob);
  ctx.drawImage(bmp, x, y);
  bmp.close();
  stats.tilesPatched += 1;
}

function connectWs(url) {
  if (ws) {
    ws.close();
    ws = null;
  }
  ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    stats.wsConnected = true;
    self.postMessage({ type: 'connected' });
    postStats();
  };
  ws.onclose = () => {
    stats.wsConnected = false;
    self.postMessage({ type: 'disconnected' });
    postStats();
  };
  ws.onerror = () => {
    self.postMessage({ type: 'error', message: 'WebSocket connection error' });
  };
  ws.onmessage = async (event) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    const pkt = decodePacket(new Uint8Array(event.data));
    stats.lastSeqNo = pkt.seqNo;
    if (pkt.msgType === MSG_TYPE.VIDEO) {
      handleVideoPacket(pkt);
    } else if (pkt.msgType === MSG_TYPE.LOSSLESS_TILE) {
      await handleLosslessTile(pkt);
    } else if (pkt.msgType === MSG_TYPE.TELEMETRY) {
      const text = new TextDecoder().decode(pkt.payload);
      self.postMessage({ type: 'telemetry', data: text });
    }
  };
}

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'init') {
    canvas = msg.canvas;
    ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '16px monospace';
    ctx.fillText('KeyHelm Worker Ready', 24, 48);
  } else if (msg.type === 'connect') {
    connectWs(msg.url);
  } else if (msg.type === 'send_binary') {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(msg.buffer);
    }
  } else if (msg.type === 'disconnect') {
    ws?.close();
  }
};

setInterval(postStats, 500);

// P2-02: CopyRect 처리 — 스크롤·창 이동 시 기존 픽셀을 캔버스 안에서 복사한다.
// 겹치는 이동도 안전하도록 스크래치 OffscreenCanvas에 한 번 스냅샷한 뒤 그 영역을 옮긴다.
let copyScratch = null;

function applyCopyRect(payload) {
  if (!canvas || !ctx || !payload || payload.byteLength < 16) return false;
  const view = new DataView(payload.buffer, payload.byteOffset, 16);
  const dstX = view.getUint16(0);
  const dstY = view.getUint16(2);
  const srcX = view.getUint16(8);
  const srcY = view.getUint16(10);
  const width = view.getUint16(12);
  const height = view.getUint16(14);
  const clipW = Math.min(width, canvas.width - srcX, canvas.width - dstX);
  const clipH = Math.min(height, canvas.height - srcY, canvas.height - dstY);
  if (width <= 0 || height <= 0 || clipW <= 0 || clipH <= 0) return false;
  if (!copyScratch || copyScratch.width !== canvas.width || copyScratch.height !== canvas.height) {
    copyScratch = new OffscreenCanvas(canvas.width, canvas.height);
  }
  const scratchCtx = copyScratch.getContext('2d', { alpha: false });
  scratchCtx.drawImage(canvas, 0, 0);
  ctx.drawImage(copyScratch, srcX, srcY, clipW, clipH, dstX, dstY, clipW, clipH);
  stats.copyRects = (stats.copyRects || 0) + 1;
  return true;
}
