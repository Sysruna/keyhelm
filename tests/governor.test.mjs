import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { AdaptiveGovernor, classifyTelemetryTier, GOVERNOR_TIERS } from '../src/server/governor.mjs';
import { createBrokerServer } from '../src/server/broker.mjs';
import { encodePacket, decodePacket, MSG_TYPE } from '../src/protocol/framing.mjs';
import { encodeWsFrame, decodeWsFrames } from '../src/protocol/ws.mjs';

test('classifyTelemetryTier maps metrics to Tier 0..3 accurately', () => {
  assert.equal(classifyTelemetryTier({ rttMs: 4, lossPct: 0, encodeMs: 3 }).tier, 0);
  assert.equal(classifyTelemetryTier({ rttMs: 18, lossPct: 0.2, encodeMs: 8 }).tier, 1);
  assert.equal(classifyTelemetryTier({ rttMs: 25, lossPct: 2.5, encodeMs: 9 }).tier, 2);
  assert.equal(classifyTelemetryTier({ rttMs: 180, lossPct: 6.0, encodeMs: 10 }).tier, 3);
  assert.equal(classifyTelemetryTier({ rttMs: 5, lossPct: 0, encodeMs: 3, decodeQueueDepth: 2 }).tier, 2);
});

test('AdaptiveGovernor downgrades immediately and upgrades step-by-step after stability window', () => {
  const gov = new AdaptiveGovernor('pi4-node', { upgradeStableMs: 4000 });
  assert.equal(gov.currentTier, 0);

  const d1 = gov.ingest({ rttMs: 20, lossPct: 3.0, encodeMs: 8 }, 1000);
  assert.equal(d1.changed, true);
  assert.equal(d1.currentTier, 2);
  assert.equal(d1.profile.name, 'Constrained');

  const d2 = gov.ingest({ rttMs: 190, lossPct: 6.0, encodeMs: 15 }, 1100);
  assert.equal(d2.changed, true);
  assert.equal(d2.currentTier, 3);

  const u0 = gov.ingest({ rttMs: 5, lossPct: 0, encodeMs: 3 }, 2000);
  assert.equal(u0.changed, false);
  assert.equal(u0.currentTier, 3);

  const u1 = gov.ingest({ rttMs: 5, lossPct: 0, encodeMs: 3 }, 5999);
  assert.equal(u1.changed, false);
  assert.equal(u1.currentTier, 3);

  const u2 = gov.ingest({ rttMs: 5, lossPct: 0, encodeMs: 3 }, 6000);
  assert.equal(u2.changed, true);
  assert.equal(u2.currentTier, 2);

  const blip = gov.ingest({ rttMs: 50, lossPct: 1.5, encodeMs: 8 }, 7000);
  assert.equal(blip.currentTier, 2);

  assert.equal(gov.ingest({ rttMs: 5, lossPct: 0, encodeMs: 3 }, 8000).changed, false);
  assert.equal(gov.ingest({ rttMs: 5, lossPct: 0, encodeMs: 3 }, 11999).changed, false);
  const u3 = gov.ingest({ rttMs: 5, lossPct: 0, encodeMs: 3 }, 12000);
  assert.equal(u3.changed, true);
  assert.equal(u3.currentTier, 1);

  const u4 = gov.ingest({ rttMs: 5, lossPct: 0, encodeMs: 3 }, 16000);
  assert.equal(u4.changed, true);
  assert.equal(u4.currentTier, 0);
  assert.equal(GOVERNOR_TIERS[0].name, 'Ultra-Sync');
});

function connectRawWs(port, query) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const frames = [];
    const waiters = [];

    socket.on('connect', () => {
      socket.write(
        `GET /ws?${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upgraded = true;
        buf = buf.subarray(idx + 4);
        resolve({
          socket,
          sendBinary(b) {
            socket.write(encodeWsFrame(0x2, b));
          },
          nextBinary(timeoutMs = 2000) {
            if (frames.length > 0) return Promise.resolve(frames.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('timeout waiting ws frame')), timeoutMs);
              waiters.push((f) => { clearTimeout(t); res(f); });
            });
          },
          close() { socket.destroy(); },
        });
      }
      if (buf.length > 0) {
        const { frames: decoded, rest } = decodeWsFrames(buf);
        buf = rest;
        for (const f of decoded) {
          if (f.opcode === 0x2) {
            if (waiters.length > 0) waiters.shift()(f.payload);
            else frames.push(f.payload);
          }
        }
      }
    });
    socket.on('error', reject);
  });
}

test('broker processes Telemetry(0x30) over WebSocket and broadcasts GOVERNOR_PROFILE', async () => {
  const { server, close } = createBrokerServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const nodeWs = await connectRawWs(port, 'role=node&nodeId=gov-node&actorId=pi4');
  const viewerWs = await connectRawWs(port, 'role=viewer&nodeId=gov-node&actorId=v1');

  const pkt = encodePacket({
    msgType: MSG_TYPE.TELEMETRY,
    seqNo: 1,
    ptsUs: 1000n,
    payload: Buffer.from(JSON.stringify({ rttMs: 25, lossPct: 3.2, encodeMs: 14 })),
  });
  nodeWs.sendBinary(pkt);

  const broadcastBuf = await viewerWs.nextBinary();
  const decoded = decodePacket(broadcastBuf);
  assert.equal(decoded.msgType, MSG_TYPE.TELEMETRY);
  const body = JSON.parse(decoded.payload.toString('utf8'));
  assert.equal(body.type, 'GOVERNOR_PROFILE');
  assert.equal(body.tier, 2);
  assert.equal(body.profile.name, 'Constrained');

  const res = await fetch(`http://127.0.0.1:${port}/api/governor`);
  const govState = await res.json();
  assert.equal(govState.nodes.length, 1);
  assert.equal(govState.nodes[0].currentTier, 2);

  nodeWs.close();
  viewerWs.close();
  await close();
});
