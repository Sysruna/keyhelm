import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { LeaseManager } from '../src/server/lease_manager.mjs';
import { StreamAdapter } from '../src/server/stream_adapter.mjs';
import { createBrokerServer } from '../src/server/broker.mjs';

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
  };
}

test('StreamAdapter registers host and transitions online -> stale -> offline', () => {
  const clk = makeClock();
  const lm = new LeaseManager({ defaultTtlMs: 10_000 });
  const sa = new StreamAdapter({ leaseManager: lm, secret: 'test-secret-0123456789', clock: clk.now });

  const reg = sa.registerHost({
    nodeId: 'm1-macbook',
    label: 'M1 Max',
    whepUrl: 'http://192.168.45.81:8890/m1-macbook/whep',
    snapshotUrl: 'http://192.168.45.81:8892/snapshot.jpg',
    inputWsUrl: 'ws://192.168.45.81:8892/input',
    codecs: ['H264'],
    screenCaptureReady: true,
    accessibilityReady: false,
  });
  assert.equal(reg.ok, true);
  assert.equal(reg.host.transport, 'webrtc-whep');
  assert.equal(reg.host.status, 'online');

  clk.advance(31_000);
  assert.equal(sa.getHost('m1-macbook').status, 'stale');

  clk.advance(60_000);
  assert.equal(sa.getHost('m1-macbook').status, 'offline');

  const hb = sa.heartbeatHost({ nodeId: 'm1-macbook', accessibilityReady: true, fps: 30 });
  assert.equal(hb.ok, true);
  assert.equal(hb.host.status, 'online');
  assert.equal(hb.host.accessibilityReady, true);
});

test('StreamAdapter rejects missing endpoints or invalid schemes', () => {
  const sa = new StreamAdapter({ leaseManager: new LeaseManager(), secret: 'test-secret-0123456789' });
  assert.equal(sa.registerHost({ nodeId: 'm1', whepUrl: 'javascript:alert(1)' }).ok, false);
  assert.equal(sa.registerHost({ nodeId: 'bad id!', whepUrl: 'http://127.0.0.1:8890/m1/whep' }).ok, false);
});

test('StreamAdapter enforces short-lived HMAC tickets, viewer scope, and expiry', () => {
  const clk = makeClock();
  const lm = new LeaseManager({ defaultTtlMs: 10_000 });
  const sa = new StreamAdapter({ leaseManager: lm, secret: 'test-secret-0123456789', clock: clk.now });
  sa.registerHost({ nodeId: 'm1-macbook', whepUrl: 'http://192.168.45.81:8890/m1-macbook/whep' });

  // Viewer cannot ask for control scope
  assert.equal(sa.issueTicket({ nodeId: 'm1-macbook', actorId: 'bob', role: 'viewer', scope: 'control' }).error, 'viewer_scope_forbidden');

  const view = sa.issueTicket({ nodeId: 'm1-macbook', actorId: 'bob', role: 'viewer', ttlMs: 999_999 });
  assert.equal(view.ok, true);
  assert.equal(view.ttlMs, 300_000); // clamped to max

  assert.equal(sa.verifyTicket({ ticket: view.ticket, nodeId: 'm1-macbook', requiredScope: 'view' }).ok, true);
  assert.equal(sa.verifyTicket({ ticket: view.ticket, nodeId: 'm1-macbook', requiredScope: 'control' }).status, 403);
  assert.equal(sa.verifyTicket({ ticket: view.ticket, nodeId: 'other-node', requiredScope: 'view' }).status, 403);
  assert.equal(sa.verifyTicket({ ticket: view.ticket + 'x', nodeId: 'm1-macbook' }).status, 401);

  clk.advance(300_001);
  assert.equal(sa.verifyTicket({ ticket: view.ticket, nodeId: 'm1-macbook' }).error, 'ticket_expired');
});

test('Human Takeover & panic release fence out stale agent tickets immediately', () => {
  const clk = makeClock();
  const lm = new LeaseManager({ defaultTtlMs: 10_000 });
  const sa = new StreamAdapter({ leaseManager: lm, secret: 'test-secret-0123456789', clock: clk.now });
  sa.registerHost({ nodeId: 'm1-macbook', whepUrl: 'http://192.168.45.81:8890/m1-macbook/whep' });

  // Agent without lease cannot get control ticket
  assert.equal(sa.issueTicket({ nodeId: 'm1-macbook', actorId: 'agent-1', role: 'agent' }).error, 'lease_required');

  const acq = lm.acquireLease({ nodeId: 'm1-macbook', actorId: 'agent-1', role: 'agent', now: clk.now() });
  assert.equal(acq.ok, true);
  const agentTicket = sa.issueTicket({ nodeId: 'm1-macbook', actorId: 'agent-1', role: 'agent' });
  assert.equal(agentTicket.ok, true);
  assert.equal(sa.verifyTicket({ ticket: agentTicket.ticket, nodeId: 'm1-macbook', requiredScope: 'control' }).ok, true);

  // Human clicks Takeover -> immediately fences agent
  const tk = sa.handleTakeover({ nodeId: 'm1-macbook', action: 'human', actorId: 'master' });
  assert.equal(tk.ok, true);
  assert.equal(tk.packet.state, 'HUMAN');
  assert.equal(tk.packet.border, 'amber');
  assert.equal(sa.verifyTicket({ ticket: agentTicket.ticket, nodeId: 'm1-macbook', requiredScope: 'control' }).error, 'human_takeover_active');

  // Even after returning to agent, old fenced ticket remains rejected due to minFencingByNode
  sa.handleTakeover({ nodeId: 'm1-macbook', action: 'release', actorId: 'master' });
  assert.equal(sa.verifyTicket({ ticket: agentTicket.ticket, nodeId: 'm1-macbook', requiredScope: 'control' }).error, 'stale_fencing_token');

  // Panic release clears active lease and bumps fencing generation again
  const pn = sa.handleTakeover({ nodeId: 'm1-macbook', action: 'panic', actorId: 'master' });
  assert.equal(pn.ok, true);
  assert.equal(pn.lease.state, 'IDLE');
  assert.ok(pn.minFencingToken >= 2);
});

test('Broker HTTP /api/streams routes & MediaMTX auth webhook work end-to-end', async () => {
  const prevSecret = process.env.KEYHELM_STREAM_SECRET;
  const prevHostTok = process.env.KEYHELM_HOST_TOKEN;
  process.env.KEYHELM_STREAM_SECRET = 'broker-test-secret-0123456789';
  process.env.KEYHELM_HOST_TOKEN = 'host-tok-secret-123';
  const srv = createBrokerServer({ port: 0 });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const { port } = srv.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Unauthorized register rejected
    let r = await fetch(`${base}/api/streams/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId: 'm1-macbook', whepUrl: 'http://127.0.0.1:8890/m1-macbook/whep' }),
    });
    assert.equal(r.status, 401);

    // Authorized register succeeds
    r = await fetch(`${base}/api/streams/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-keyhelm-token': 'host-tok-secret-123' },
      body: JSON.stringify({
        nodeId: 'm1-macbook',
        label: 'M1 Max',
        whepUrl: 'http://127.0.0.1:8890/m1-macbook/whep',
        snapshotUrl: 'http://127.0.0.1:8892/snapshot.jpg',
        inputWsUrl: 'ws://127.0.0.1:8892/input',
      }),
    });
    assert.equal(r.status, 200);

    // Issue viewer ticket
    r = await fetch(`${base}/api/streams/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId: 'm1-macbook', actorId: 'viewer-1', role: 'viewer' }),
    });
    assert.equal(r.status, 200);
    const tkData = await r.json();
    assert.equal(tkData.ok, true);

    // MediaMTX HTTP auth webhook check: read allowed with ?ticket=...
    r = await fetch(`${base}/api/streams/tickets/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'read', path: 'm1-macbook', query: `ticket=${encodeURIComponent(tkData.ticket)}` }),
    });
    assert.equal(r.status, 200);

    // MediaMTX publish denied for viewer ticket
    r = await fetch(`${base}/api/streams/tickets/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish', path: 'm1-macbook', query: `ticket=${encodeURIComponent(tkData.ticket)}` }),
    });
    assert.equal(r.status, 403);

    // Console HTML route served
    r = await fetch(`${base}/stream`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(html.includes('video'));
    assert.ok(html.includes('imeSink'));
    assert.ok(html.includes('multiGrid'));

    // Unified agent action endpoint rejects viewer trying to type Korean, allows capture denial cleanly
    r = await fetch(`${base}/api/streams/m1-macbook/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tkData.ticket}` },
      body: JSON.stringify({ cmd: 'type', text: '안녕하세요' }),
    });
    assert.equal(r.status, 403);
  } finally {
    await srv.close();
    if (prevSecret === undefined) delete process.env.KEYHELM_STREAM_SECRET; else process.env.KEYHELM_STREAM_SECRET = prevSecret;
    if (prevHostTok === undefined) delete process.env.KEYHELM_HOST_TOKEN; else process.env.KEYHELM_HOST_TOKEN = prevHostTok;
  }
});
