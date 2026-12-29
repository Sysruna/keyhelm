import test from 'node:test';
import assert from 'node:assert/strict';
import { PROTOCOL_VERSION, HEADER_SIZE, MSG_TYPE, encodePacket, decodePacket } from '../src/protocol/framing.mjs';

test('16-byte binary header round-trip', () => {
  const payload = new TextEncoder().encode('hello-keyhelm');
  const pkt = encodePacket({
    msgType: MSG_TYPE.INPUT,
    flags: 0x0001,
    seqNo: 42,
    ptsUs: 1700000000123456n,
    payload,
  });
  assert.equal(pkt.byteLength, HEADER_SIZE + payload.byteLength);
  const decoded = decodePacket(pkt);
  assert.equal(decoded.version, PROTOCOL_VERSION);
  assert.equal(decoded.msgType, MSG_TYPE.INPUT);
  assert.equal(decoded.flags, 0x0001);
  assert.equal(decoded.seqNo, 42);
  assert.equal(decoded.ptsUs, 1700000000123456n);
  assert.equal(new TextDecoder().decode(decoded.payload), 'hello-keyhelm');
});
