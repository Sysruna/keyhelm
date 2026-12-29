import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import { LeaseManager } from '../src/server/lease_manager.mjs';
import { createBroker } from '../src/server/broker.mjs';
import { encodeWsFrame, decodeWsFrames } from '../src/protocol/ws.mjs';
import { encodePacket, decodePacket } from '../src/protocol/framing.mjs';
import { MSG_TYPE } from '../src/protocol/framing.mjs';

function connectWs(port, path) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const inbox = [];
    const waiters = [];
    socket.on('connect', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.slice(0, idx).toString('utf8');
        buf = buf.slice(idx + 4);
        if (!head.includes('101')) return reject(new Error('WS upgrade failed: ' + head));
        upgraded = true;
        resolve({
          sendBin(b) { socket.write(encodeWsFrame(0x2, b, true)); },
          nextFrame(ms = 1500) {
            if (inbox.length) return Promise.resolve(inbox.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('ws frame timeout')), ms);
              waiters.push((f) => { clearTimeout(t); res(f); });
            });
          },
          close() { socket.destroy(); }
        });
      }
      if (upgraded && buf.length) {
        const { frames, rest } = decodeWsFrames(buf);
        buf = rest;
        for (const f of frames) {
          if (waiters.length) waiters.shift()(f);
          else inbox.push(f);
        }
      }
    });
    socket.on('error', reject);
  });
}

function httpJson(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('LeaseManager enforces monotonic fencing tokens, TTL auto-revoke, and human takeover over agent', () => {
  const revokes = [];
  const mgr = new LeaseManager({ defaultTtlMs: 10000, onRevoke: (e) => revokes.push(e) });

  const r1 = mgr.acquireLease({ nodeId: 'pi4', actorId: 'agent-1', role: 'agent', now: 1000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.lease.fencingToken, 1);

  const r2 = mgr.acquireLease({ nodeId: 'pi4', actorId: 'agent-2', role: 'agent', now: 2000 });
  assert.equal(r2.ok, false);
  assert.equal(r2.error, 'lease_held');

  const r3 = mgr.acquireLease({ nodeId: 'pi4', actorId: 'master', role: 'controller', now: 3000 });
  assert.equal(r3.ok, true);
  assert.equal(r3.lease.fencingToken, 2);
  assert.equal(revokes[0].reason, 'TAKEOVER_HANDOFF');
  assert.equal(revokes[0].prevActorId, 'agent-1');

  assert.equal(mgr.validateInput({ nodeId: 'pi4', actorId: 'agent-1', role: 'agent', fencingToken: 1, now: 3500 }).allowed, false);

  const expired = mgr.sweepExpired(14000);
  assert.equal(expired.length, 1);
  assert.equal(revokes[1].reason, 'AUTO_REVOKE');
});

test('broker blocks viewer/unleased-agent input and enforces fencing token on /ws relay', async () => {
  const broker = createBroker();
  await new Promise((res) => broker.server.listen(0, '127.0.0.1', res));
  const port = broker.server.address().port;

  try {
    const nodeWs = await connectWs(port, '/ws?role=node&nodeId=pi4-node');
    const viewerWs = await connectWs(port, '/ws?role=viewer&nodeId=pi4-node&actorId=v1');
    const agentWs = await connectWs(port, '/ws?role=agent&nodeId=pi4-node&actorId=agent-a');
    const ctrlWs = await connectWs(port, '/ws?role=controller&nodeId=pi4-node&actorId=human-1');

    const keyPayload = encodePacket({ msgType: MSG_TYPE.INPUT_KEY, seqNo: 1, ptsUs: 1n, payload: Buffer.from(JSON.stringify({ code: 'KeyA', pressed: true })) });
    viewerWs.sendBin(keyPayload);
    const vWarn = await viewerWs.nextFrame();
    assert.equal(vWarn.opcode, 0x1);
    assert.equal(JSON.parse(vWarn.payload.toString('utf8')).reason, 'viewer_read_only');

    agentWs.sendBin(keyPayload);
    const aWarn = await agentWs.nextFrame();
    assert.equal(JSON.parse(aWarn.payload.toString('utf8')).reason, 'agent_requires_lease');

    const acq = await httpJson(port, 'POST', '/api/leases/acquire', { nodeId: 'pi4-node', actorId: 'human-1', role: 'controller' });
    assert.equal(acq.status, 200);
    assert.equal(acq.body.lease.fencingToken, 1);

    ctrlWs.sendBin(keyPayload);
    const relayed = await nodeWs.nextFrame();
    assert.equal(relayed.opcode, 0x2);
    assert.equal(decodePacket(relayed.payload).msgType, MSG_TYPE.INPUT_KEY);

    const tel = await httpJson(port, 'GET', '/api/telemetry');
    assert.equal(tel.status, 200);
    assert.ok(tel.body.rooms[0].relayBytesTx > 0);
    assert.equal(tel.body.rooms[0].lease.controllerActorId, 'human-1');

    nodeWs.close();
    viewerWs.close();
    agentWs.close();
    ctrlWs.close();
  } finally {
    await broker.close();
  }
});
