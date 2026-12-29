import test from 'node:test';
import assert from 'node:assert/strict';

import { createBroker } from '../src/server/broker.mjs';
import { decodePacket, MSG_TYPE } from '../src/protocol/framing.mjs';

async function withBroker(fn) {
  const broker = createBroker({ port: 0 });
  const addr = await broker.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await fn({ broker, base });
  } finally {
    await broker.close();
  }
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function get(base, path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() };
}

const clientCaps = {
  max_resolution: { width: 1280, height: 720 },
  max_fps: 30,
  supported_video_codecs: ['h264_zerolatency'],
  supports_lossless_tiles: true,
  input_modes: ['absolute_pointer', 'relative_pointer', 'scancode_keyboard'],
  physical_modes: ['live_pass', 'air_work'],
};

test('GET /api/adapters lists the three families and the registry state', async () => {
  await withBroker(async ({ broker, base }) => {
    assert.ok(broker.adapters, 'broker should expose the adapter registry');
    const { status, body } = await get(base, '/api/adapters');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.families.map((f) => f.family), ['terminal', 'desktop', 'external_bridge']);
    assert.equal(body.families.find((f) => f.family === 'external_bridge').implemented, true);
  });
});

test('node registration rejects an unknown adapter family with known families listed', async () => {
  await withBroker(async ({ base }) => {
    const { status, body } = await post(base, '/api/nodes/register', {
      node_id: 'toaster-1',
      adapter_family: 'toaster',
      capabilities: {},
    });
    assert.equal(status, 400);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'unknown_adapter_family');
    assert.deepEqual(body.known, ['terminal', 'desktop', 'external_bridge']);
  });
});

test('registration normalizes declared capabilities before storing the node', async () => {
  await withBroker(async ({ base }) => {
    const { status, body } = await post(base, '/api/nodes/register', {
      node_id: 'node-desk-api',
      adapter_family: 'desktop',
      capabilities: { max_resolution: { width: 3840, height: 2160 }, max_fps: 500 },
    });
    assert.equal(status, 200);
    assert.deepEqual(body.node.capabilities.max_resolution, { width: 1920, height: 1080 });
    assert.equal(body.node.capabilities.max_fps, 240);
  });
});

test('one broker negotiates all three families over the same protocol', async () => {
  await withBroker(async ({ base }) => {
    for (const [nodeId, family] of [
      ['node-term-api', 'terminal'],
      ['node-desk-api2', 'desktop'],
      ['pikvm-api', 'external_bridge'],
    ]) {
      const reg = await post(base, '/api/nodes/register', { node_id: nodeId, adapter_family: family, capabilities: {} });
      assert.equal(reg.status, 200);
    }

    const term = await post(base, '/api/adapters/negotiate', { node_id: 'node-term-api', client: clientCaps });
    assert.equal(term.status, 200);
    assert.equal(term.body.config.media_kind, 'text');

    const desk = await post(base, '/api/adapters/negotiate', { node_id: 'node-desk-api2', client: clientCaps });
    assert.equal(desk.status, 200);
    assert.deepEqual(desk.body.config.resolution, { width: 1280, height: 720 });
    assert.equal(desk.body.config.codec, 'h264_zerolatency');

    const bridge = await post(base, '/api/adapters/negotiate', { node_id: 'pikvm-api', client: clientCaps });
    assert.equal(bridge.status, 200);
    assert.deepEqual(bridge.body.config.physical_modes, ['live_pass', 'air_work']);
  });
});

test('negotiation for an unregistered node returns 404 unknown_node', async () => {
  await withBroker(async ({ base }) => {
    const { status, body } = await post(base, '/api/adapters/negotiate', { node_id: 'ghost', client: clientCaps });
    assert.equal(status, 404);
    assert.equal(body.error, 'unknown_node');
  });
});

test('desktop session start and pointer input travel through the broker as framed packets', async () => {
  await withBroker(async ({ base }) => {
    await post(base, '/api/nodes/register', { node_id: 'node-desk-api3', adapter_family: 'desktop', capabilities: {} });
    const start = await post(base, '/api/adapters/session/start', { node_id: 'node-desk-api3', client: clientCaps });
    assert.equal(start.status, 200);
    assert.equal(start.body.ok, true);
    assert.equal(start.body.config.codec, 'h264_zerolatency');
    const ready = start.body.packets.find((p) => p.msgType === MSG_TYPE.TELEMETRY);
    const readyFrame = decodePacket(Buffer.from(ready.hex, 'hex'));
    assert.equal(JSON.parse(Buffer.from(readyFrame.payload).toString('utf8')).type, 'ADAPTER_READY');

    const input = await post(base, '/api/adapters/input', {
      node_id: 'node-desk-api3',
      event: { kind: 'pointer', space: 'normalized', x: 0.5, y: 0.5, button: 'left', pressed: true },
    });
    assert.equal(input.status, 200);
    assert.equal(input.body.accepted, true);
    const mouse = decodePacket(Buffer.from(input.body.packets[0].hex, 'hex'));
    assert.equal(mouse.msgType, MSG_TYPE.INPUT_MOUSE);
    assert.equal(mouse.payload.length, 6);

    const release = await post(base, '/api/adapters/release', { node_id: 'node-desk-api3' });
    assert.equal(release.status, 200);
    assert.equal(release.body.released, 1);

    const stop = await post(base, '/api/adapters/session/stop', { node_id: 'node-desk-api3' });
    assert.equal(stop.status, 200);
    assert.equal(stop.body.ok, true);
  });
});

test('external bridge session start waits for an outbound bridge link (P3-02)', async () => {
  await withBroker(async ({ base }) => {
    await post(base, '/api/nodes/register', { node_id: 'pikvm-2', adapter_family: 'external_bridge', capabilities: {} });
    const start = await post(base, '/api/adapters/session/start', { node_id: 'pikvm-2', client: clientCaps });
    assert.equal(start.status, 409);
    assert.equal(start.body.error, 'bridge_not_connected');
    assert.equal(start.body.link_state, 'OFFLINE');
  });
});

test('input on an unbound session returns 404 session_not_bound', async () => {
  await withBroker(async ({ base }) => {
    const { status, body } = await post(base, '/api/adapters/input', {
      node_id: 'node-nothing',
      event: { kind: 'key', scancode: 30, pressed: true },
    });
    assert.equal(status, 404);
    assert.equal(body.error, 'session_not_bound');
  });
});
