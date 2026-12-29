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

const bridgeCaps = {
  max_resolution: { width: 1920, height: 1080 },
  max_fps: 60,
  supported_video_codecs: ['h264_zerolatency'],
  supports_lossless_tiles: true,
  physical_power_control: true,
};

const clientCaps = {
  max_resolution: { width: 1280, height: 720 },
  max_fps: 30,
  supported_video_codecs: ['h264_zerolatency'],
  supports_lossless_tiles: true,
  input_modes: ['absolute_pointer', 'scancode_keyboard'],
  physical_modes: ['live_pass'],
};

async function registerPi4(base) {
  return post(base, '/api/nodes/register', {
    node_id: 'pi4',
    adapter_family: 'external_bridge',
    capabilities: bridgeCaps,
  });
}

test('아웃바운드 브리지가 hello 로 붙으면 링크가 READY 가 되고 목록에 보인다', async () => {
  await withBroker(async ({ base }) => {
    const registered = await registerPi4(base);
    assert.equal(registered.status, 200);
    assert.equal(registered.body.node.adapter_family, 'external_bridge');

    const before = await get(base, '/api/bridges');
    assert.equal(before.status, 200);
    assert.equal(before.body.bridges.length, 1);
    assert.equal(before.body.bridges[0].link.state, 'OFFLINE');

    const hello = await post(base, '/api/bridges/hello', {
      node_id: 'pi4',
      bridge_id: 'pi4-gw-1',
      agent_version: '0.3.0',
      now: 1000,
    });
    assert.equal(hello.status, 200);
    assert.equal(hello.body.ok, true);
    assert.equal(hello.body.link.state, 'READY');
    assert.equal(hello.body.heartbeat_ms, 5000);
    assert.ok(hello.body.next_reconnect_ms >= 500);
    const telemetry = hello.body.packets.map((packet) => decodePacket(Buffer.from(packet.hex, 'hex')));
    assert.equal(telemetry[0].msgType, MSG_TYPE.TELEMETRY);
    assert.equal(JSON.parse(Buffer.from(telemetry[0].payload).toString('utf8')).type, 'BRIDGE_LINKED');

    const after = await get(base, '/api/bridges');
    assert.equal(after.body.bridges[0].link.state, 'READY');
    assert.equal(after.body.bridges[0].link.bridgeId, 'pi4-gw-1');
  });
});

test('브리지가 아닌 노드나 없는 노드의 hello 는 거부된다', async () => {
  await withBroker(async ({ base }) => {
    await post(base, '/api/nodes/register', { node_id: 'm1', adapter_family: 'desktop', capabilities: {} });
    const wrong = await post(base, '/api/bridges/hello', { node_id: 'm1', bridge_id: 'x' });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error, 'not_external_bridge');
    const missing = await post(base, '/api/bridges/hello', { node_id: 'ghost', bridge_id: 'x' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'unknown_node');
    const noId = await post(base, '/api/bridges/hello', { bridge_id: 'x' });
    assert.equal(noId.status, 400);
    assert.equal(noId.body.error, 'node_id_required');
  });
});

test('세션을 열고 프레임을 통지하면 VIDEO_FRAME 패킷이 나온다', async () => {
  await withBroker(async ({ base }) => {
    await registerPi4(base);
    await post(base, '/api/bridges/hello', { node_id: 'pi4', bridge_id: 'pi4-gw-1', now: 1000 });

    const started = await post(base, '/api/adapters/session/start', {
      node_id: 'pi4',
      client: clientCaps,
    });
    assert.equal(started.status, 200);
    assert.equal(started.body.family, 'external_bridge');
    assert.equal(started.body.config.resolution.width, 1280);

    const frame = await post(base, '/api/bridges/frame', {
      node_id: 'pi4',
      bytes: 8192,
      tiles: 20,
      keyframe: true,
      pts_us: 33333,
      now: 1100,
    });
    assert.equal(frame.status, 200);
    assert.equal(frame.body.msg_type, MSG_TYPE.VIDEO_FRAME);
    assert.equal(frame.body.bytes, 8192);
    assert.equal(frame.body.packets.length, 1);
    const packet = decodePacket(Buffer.from(frame.body.packets[0].hex, 'hex'));
    assert.equal(packet.msgType, MSG_TYPE.VIDEO_FRAME);
    assert.equal(packet.flags & 1, 1, 'keyframe flag');

    const lossless = await post(base, '/api/bridges/frame', { node_id: 'pi4', bytes: 512, lossless: true, now: 1200 });
    assert.equal(lossless.body.msg_type, MSG_TYPE.LOSSLESS_TILE);
  });
});

test('하트비트가 끊기면 tick 이 STALE 로 내리고 입력·프레임을 막는다', async () => {
  await withBroker(async ({ base }) => {
    await registerPi4(base);
    await post(base, '/api/bridges/hello', { node_id: 'pi4', bridge_id: 'pi4-gw-1', now: 1000 });
    await post(base, '/api/adapters/session/start', { node_id: 'pi4', client: clientCaps });

    const early = await post(base, '/api/bridges/tick', { node_id: 'pi4', now: 10000 });
    assert.equal(early.body.results[0].changed, false);
    const stale = await post(base, '/api/bridges/tick', { node_id: 'pi4', now: 16000 });
    assert.equal(stale.body.results[0].state, 'STALE');
    assert.equal(stale.body.results[0].changed, true);

    const frame = await post(base, '/api/bridges/frame', { node_id: 'pi4', bytes: 10, now: 16100 });
    assert.equal(frame.status, 409);
    assert.equal(frame.body.reason, 'link_not_ready');

    const input = await post(base, '/api/adapters/input', {
      node_id: 'pi4',
      event: { kind: 'key', scancode: 30, pressed: true },
    });
    assert.equal(input.status, 409);
    assert.equal(input.body.reason, 'link_not_ready');

    const recovered = await post(base, '/api/bridges/heartbeat', { node_id: 'pi4', bridge_id: 'pi4-gw-1', now: 16200 });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.recovered, true);
    const again = await post(base, '/api/bridges/frame', { node_id: 'pi4', bytes: 64, now: 16300 });
    assert.equal(again.status, 200);
  });
});

test('다른 브리지의 하트비트는 거부되고, close 뒤에는 링크가 사라진다', async () => {
  await withBroker(async ({ base }) => {
    await registerPi4(base);
    await post(base, '/api/bridges/hello', { node_id: 'pi4', bridge_id: 'pi4-gw-1', now: 1000 });
    const wrong = await post(base, '/api/bridges/heartbeat', { node_id: 'pi4', bridge_id: 'pi4-gw-2', now: 1500 });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error, 'wrong_bridge');

    const closed = await post(base, '/api/bridges/close', { node_id: 'pi4', reason: 'agent_exit', now: 2000 });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.ok, true);
    const afterClose = await post(base, '/api/bridges/heartbeat', { node_id: 'pi4', bridge_id: 'pi4-gw-1', now: 2100 });
    assert.equal(afterClose.status, 404);
    assert.equal(afterClose.body.error, 'bridge_not_linked');
    const lanes = await get(base, '/api/bridges');
    assert.equal(lanes.body.bridges[0].link.state, 'OFFLINE');
  });
});
