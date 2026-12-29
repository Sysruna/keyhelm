import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { createBrokerServer } from '../src/server/broker.mjs';
import { encodePacket, decodePacket, MSG_TYPE } from '../src/protocol/framing.mjs';
import { WsConnection } from '../src/protocol/ws.mjs';

function connectWs(port, path) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    socket.once('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (!text.includes('101 Switching Protocols')) {
        reject(new Error(`Handshake failed: ${text}`));
        return;
      }
      resolve(new WsConnection(socket, { isClient: true }));
    });
    socket.once('error', reject);
  });
}

test('WebSocket binary relay and Key-Release Failsafe on abrupt disconnect', async () => {
  const broker = createBrokerServer({ port: 0 });
  const addr = await broker.listen();

  const nodeWs = await connectWs(addr.port, '/ws?node_id=node-1&role=node');
  const ctrlWs = await connectWs(addr.port, '/ws?node_id=node-1&role=controller&session_id=s-1');

  const nodeReceived = [];
  nodeWs.on('binary', (bytes) => nodeReceived.push(decodePacket(bytes)));

  const ctrlReceived = [];
  ctrlWs.on('binary', (bytes) => ctrlReceived.push(decodePacket(bytes)));

  const enc = new TextEncoder();
  ctrlWs.sendBinary(encodePacket({
    msgType: MSG_TYPE.INPUT_KEY,
    seqNo: 1,
    payload: enc.encode(JSON.stringify({ type: 'keydown', code: 'KeyA' })),
  }));
  ctrlWs.sendBinary(encodePacket({
    msgType: MSG_TYPE.INPUT_KEY,
    seqNo: 2,
    payload: enc.encode(JSON.stringify({ type: 'keydown', code: 'ShiftLeft' })),
  }));
  ctrlWs.sendBinary(encodePacket({
    msgType: MSG_TYPE.INPUT_MOUSE,
    seqNo: 3,
    payload: enc.encode(JSON.stringify({ type: 'mousedown', button: 0 })),
  }));

  nodeWs.sendBinary(encodePacket({
    msgType: MSG_TYPE.VIDEO_FRAME,
    seqNo: 10,
    payload: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
  }));

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ctrlReceived.length, 1);
  assert.equal(ctrlReceived[0].msgType, MSG_TYPE.VIDEO_FRAME);

  ctrlWs.socket.destroy();
  await new Promise((r) => setTimeout(r, 100));

  const dec = new TextDecoder();
  const failsafeMsgs = nodeReceived.slice(3).map((p) => ({
    msgType: p.msgType,
    body: JSON.parse(dec.decode(p.payload)),
  }));

  assert.equal(failsafeMsgs.length, 4);
  assert.deepEqual(failsafeMsgs[0].body, { type: 'keyup', code: 'KeyA', failsafe: true });
  assert.deepEqual(failsafeMsgs[1].body, { type: 'keyup', code: 'ShiftLeft', failsafe: true });
  assert.deepEqual(failsafeMsgs[2].body, { type: 'mouseup', button: 0, failsafe: true });
  assert.equal(failsafeMsgs[3].msgType, MSG_TYPE.KEY_RELEASE_ALL);
  assert.equal(broker.failsafe.getHeldCounts('s-1').keys, 0);
  assert.equal(broker.failsafe.getHeldCounts('s-1').buttons, 0);

  nodeWs.close();
  await broker.close();
});
