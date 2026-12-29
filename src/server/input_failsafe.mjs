import { MSG_TYPE, encodePacket } from '../protocol/framing.mjs';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export class InputFailsafe {
  constructor() {
    this.sessions = new Map();
    this.releaseHistory = [];
    this._seq = 1;
  }

  _ensure(sessionId, nodeId) {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = { sessionId, nodeId, keys: new Set(), buttons: new Set() };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  trackPacket(sessionId, nodeId, packet) {
    const entry = this._ensure(sessionId, nodeId);
    if (packet.msgType === MSG_TYPE.KEY_RELEASE_ALL) {
      entry.keys.clear();
      entry.buttons.clear();
      return;
    }
    if (packet.msgType !== MSG_TYPE.INPUT_KEY && packet.msgType !== MSG_TYPE.INPUT_MOUSE) return;
    try {
      const msg = JSON.parse(decoder.decode(packet.payload));
      if (packet.msgType === MSG_TYPE.INPUT_KEY && msg.code) {
        if (msg.type === 'keydown') entry.keys.add(msg.code);
        else if (msg.type === 'keyup') entry.keys.delete(msg.code);
      } else if (packet.msgType === MSG_TYPE.INPUT_MOUSE && msg.button !== undefined) {
        if (msg.type === 'mousedown') entry.buttons.add(msg.button);
        else if (msg.type === 'mouseup') entry.buttons.delete(msg.button);
      }
    } catch {}
  }

  releaseAll(sessionId, reason = 'disconnect') {
    const entry = this.sessions.get(sessionId);
    if (!entry) return [];
    const packets = [];
    const releasedKeys = [...entry.keys];
    const releasedButtons = [...entry.buttons];

    for (const code of releasedKeys) {
      packets.push(encodePacket({
        msgType: MSG_TYPE.INPUT_KEY,
        seqNo: this._seq++,
        ptsUs: BigInt(Date.now()) * 1000n,
        payload: encoder.encode(JSON.stringify({ type: 'keyup', code, failsafe: true })),
      }));
    }
    for (const button of releasedButtons) {
      packets.push(encodePacket({
        msgType: MSG_TYPE.INPUT_MOUSE,
        seqNo: this._seq++,
        ptsUs: BigInt(Date.now()) * 1000n,
        payload: encoder.encode(JSON.stringify({ type: 'mouseup', button, failsafe: true })),
      }));
    }
    packets.push(encodePacket({
      msgType: MSG_TYPE.KEY_RELEASE_ALL,
      seqNo: this._seq++,
      ptsUs: BigInt(Date.now()) * 1000n,
      payload: encoder.encode(JSON.stringify({ reason, releasedKeys, releasedButtons })),
    }));

    this.releaseHistory.push({
      sessionId,
      nodeId: entry.nodeId,
      reason,
      releasedKeys,
      releasedButtons,
      at: new Date().toISOString(),
    });
    if (this.releaseHistory.length > 50) this.releaseHistory.shift();
    this.sessions.delete(sessionId);
    return packets;
  }

  getHeldCounts(sessionId) {
    const entry = this.sessions.get(sessionId);
    return entry ? { keys: entry.keys.size, buttons: entry.buttons.size } : { keys: 0, buttons: 0 };
  }
}
