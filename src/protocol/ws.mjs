import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}

export function encodeClientWsFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = body[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, { isClient = false } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.closed = false;
    this._buf = Buffer.alloc(0);

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('end', () => this._handleClose());
    socket.on('error', (err) => {
      if (!this.closed) this.emit('error', err);
      this._handleClose();
    });
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < offset + 2) return;
        payloadLen = this._buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._buf.length < offset + 8) return;
        payloadLen = Number(this._buf.readBigUInt64BE(offset));
        offset += 8;
      }

      if (masked && this._buf.length < offset + 4) return;
      const totalLen = offset + (masked ? 4 : 0) + payloadLen;
      if (this._buf.length < totalLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const rawPayload = Buffer.from(this._buf.subarray(offset, offset + payloadLen));
      this._buf = this._buf.subarray(totalLen);

      if (masked && maskKey) {
        for (let i = 0; i < rawPayload.length; i += 1) {
          rawPayload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this._writeRaw(0x0a, rawPayload);
        continue;
      }
      if (opcode === 0x0a) continue;
      if (opcode === 0x1) {
        this.emit('text', rawPayload.toString('utf8'));
      } else if (opcode === 0x2) {
        this.emit('binary', new Uint8Array(rawPayload));
      }
    }
  }

  _writeRaw(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const frame = this.isClient
      ? encodeClientWsFrame(opcode, payload)
      : encodeWsFrame(opcode, payload);
    this.socket.write(frame);
  }

  sendBinary(bytes) {
    this._writeRaw(0x2, Buffer.from(bytes));
  }

  sendText(text) {
    this._writeRaw(0x1, Buffer.from(text, 'utf8'));
  }

  close() {
    if (this.closed) return;
    try {
      this._writeRaw(0x8, Buffer.alloc(0));
    } catch {}
    this.socket.destroy();
    this._handleClose();
  }
}

export function acceptWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return new WsConnection(socket, { isClient: false });
}

export function decodeWsFrames(b){const f=[];let o=0;while(o+2<=b.length){const opcode=b[o]&15,m=(b[o+1]&128)!==0;let l=b[o+1]&127,h=2;if(l===126){if(o+4>b.length)break;l=b.readUInt16BE(o+2);h=4;}else if(l===127){if(o+10>b.length)break;l=Number(b.readBigUInt64BE(o+2));h=10;}const ml=m?4:0;if(o+h+ml+l>b.length)break;let payload=b.subarray(o+h+ml,o+h+ml+l);if(m){const mk=b.subarray(o+h,o+h+4);payload=Buffer.from(payload);for(let i=0;i<payload.length;i++)payload[i]^=mk[i&3];}f.push({opcode,payload});o+=h+ml+l;}return{frames:f,rest:b.subarray(o)};}
