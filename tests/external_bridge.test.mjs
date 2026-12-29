import test from 'node:test';
import assert from 'node:assert/strict';

import { createAdapterRegistry } from '../src/adapters/registry.mjs';
import { negotiateSession, ADAPTER_FAMILY } from '../src/adapters/node_adapter.mjs';
import {
  ExternalBridgeAdapter,
  BRIDGE_LINK_STATE,
  encodeHidPointerAbs,
  encodeHidPointerRel,
  encodeHidKey,
  HID_COMMAND,
} from '../src/adapters/external_bridge_adapter.mjs';
import { decodePacket, MSG_TYPE } from '../src/protocol/framing.mjs';

const T0 = 5_000_000;

const nodeCaps = {
  max_resolution: { width: 1920, height: 1080 },
  max_fps: 60,
  supported_video_codecs: ['h264_zerolatency'],
  supports_lossless_tiles: true,
  supports_dual_res_roi: true,
  physical_power_control: true,
  input_modes: ['absolute_pointer', 'relative_pointer', 'scancode_keyboard'],
  physical_modes: ['live_pass', 'air_work', 'multi_link'],
};

const clientCaps = {
  max_resolution: { width: 1280, height: 720 },
  max_fps: 30,
  supported_video_codecs: ['h264_zerolatency'],
  supports_lossless_tiles: true,
  input_modes: ['absolute_pointer', 'relative_pointer', 'scancode_keyboard'],
  physical_modes: ['live_pass', 'air_work'],
};

function negotiated() {
  const res = negotiateSession({ family: ADAPTER_FAMILY.EXTERNAL_BRIDGE, node: nodeCaps, client: clientCaps, plan: {} });
  assert.equal(res.ok, true);
  return res.config;
}

async function bridge({ withSession = true, link = true } = {}) {
  const packets = [];
  const adapter = new ExternalBridgeAdapter({
    nodeId: 'pi4',
    capabilities: nodeCaps,
    onPacket: (packet) => packets.push(packet),
    clock: () => T0,
    heartbeatMs: 5000,
    linkTimeoutMs: 15000,
  });
  if (link) adapter.attach({ bridgeId: 'pi4-gw-1', agentVersion: '0.3.0', endpoint: 'wss://pi4.lan/bridge', now: T0 });
  if (withSession) {
    const started = await adapter.startSession(negotiated());
    assert.equal(started.ok, true, 'session should start when the link is ready');
  }
  return { adapter, packets };
}

function types(packets) {
  return packets.map((packet) => decodePacket(packet).msgType);
}

test('링크는 OFFLINE 에서 시작하고 hello 로 READY 가 된다', async () => {
  const adapter = new ExternalBridgeAdapter({ nodeId: 'pi4', capabilities: nodeCaps, clock: () => T0 });
  assert.equal(adapter.getLink().state, BRIDGE_LINK_STATE.OFFLINE);
  const res = adapter.attach({ bridgeId: 'pi4-gw-1', agentVersion: '0.3.0', now: T0 });
  assert.equal(res.ok, true);
  assert.equal(res.resumed, false);
  assert.equal(adapter.getLink().state, BRIDGE_LINK_STATE.READY);
  assert.equal(adapter.getLink().bridgeId, 'pi4-gw-1');
  assert.equal(adapter.getLink().nonce, 'pi4:1');
  const telemetry = adapter.drain().map((p) => JSON.parse(Buffer.from(decodePacket(p).payload).toString('utf8')));
  assert.equal(telemetry[0].type, 'BRIDGE_LINKED');
});

test('bridge_id 없으면 거부하고, 같은 브리지 재접속은 이어 붙인다', async () => {
  const adapter = new ExternalBridgeAdapter({ nodeId: 'pi4', capabilities: nodeCaps, clock: () => T0 });
  assert.equal(adapter.attach({ now: T0 }).error, 'bridge_id_required');
  adapter.attach({ bridgeId: 'pi4-gw-1', now: T0 });
  const again = adapter.attach({ bridgeId: 'pi4-gw-1', now: T0 + 100 });
  assert.equal(again.ok, true);
  assert.equal(again.resumed, true);
  const other = adapter.attach({ bridgeId: 'pi4-gw-2', now: T0 + 200 });
  assert.equal(other.ok, false);
  assert.equal(other.error, 'bridge_already_linked');
  assert.equal(other.current, 'pi4-gw-1');
});

test('하트비트는 bridge_id 를 검사하고 STALE 에서 복구한다', async () => {
  const { adapter } = await bridge({ withSession: false });
  assert.equal(adapter.heartbeat({ bridgeId: 'nope', now: T0 }).error, 'wrong_bridge');
  assert.equal(adapter.rejectedHeartbeats, 1);
  adapter.tick(T0 + 15000);
  assert.equal(adapter.getLink().state, BRIDGE_LINK_STATE.STALE);
  const recovered = adapter.heartbeat({ bridgeId: 'pi4-gw-1', now: T0 + 16000, fps: 30, rttMs: 12 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recovered, true);
  assert.equal(adapter.getLink().state, BRIDGE_LINK_STATE.READY);
});

test('tick 은 기한 전에는 그대로 두고, 기한을 넘기면 STALE 로 내리며 입력을 놓는다', async () => {
  const { adapter } = await bridge();
  adapter.injectInput({ kind: 'key', scancode: 30, pressed: true });
  assert.equal(adapter.tick(T0 + 14999).changed, false);
  const stale = adapter.tick(T0 + 15000);
  assert.equal(stale.changed, true);
  assert.equal(stale.state, BRIDGE_LINK_STATE.STALE);
  assert.equal(stale.released.released, 1);
  assert.equal(adapter.getLink().staleAt, T0 + 15000);
});

test('링크가 없으면 세션을 열 수 없고, 열리면 물리 모드 기본값이 잡힌다', async () => {
  const adapter = new ExternalBridgeAdapter({ nodeId: 'pi4', capabilities: nodeCaps, clock: () => T0 });
  const blocked = await adapter.startSession(negotiated());
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'bridge_not_connected');
  const { adapter: ready } = await bridge();
  assert.equal(ready.getState(), 'RUNNING');
  assert.equal(ready.getStats().physicalMode, 'live_pass');
});

test('프레임은 링크가 살아 있을 때만 데이터 평면으로 나간다', async () => {
  const { adapter, packets } = await bridge({ withSession: false });
  assert.equal(adapter.ingestFrame({ bytes: 1200 }).reason, 'session_not_running');
  const started = await adapter.startSession(negotiated());
  assert.equal(started.ok, true);
  const frame = adapter.ingestFrame({ bytes: 4096, tiles: 12, ptsUs: 900, now: T0 });
  assert.equal(frame.ok, true);
  assert.equal(frame.msg_type, MSG_TYPE.VIDEO_FRAME);
  const tile = adapter.ingestFrame({ bytes: 256, lossless: true, now: T0 });
  assert.equal(tile.msg_type, MSG_TYPE.LOSSLESS_TILE);
  const decoded = decodePacket(packets.at(-1));
  assert.equal(decoded.msgType, MSG_TYPE.LOSSLESS_TILE);
  assert.equal(adapter.getStats().frames.frames, 2);
  assert.equal(adapter.getStats().frames.lossless, 1);
});

test('STALE 링크에서는 프레임도 입력도 받지 않는다', async () => {
  const { adapter } = await bridge();
  adapter.tick(T0 + 15000);
  assert.equal(adapter.ingestFrame({ bytes: 10 }).reason, 'link_not_ready');
  assert.equal(adapter.injectInput({ kind: 'key', scancode: 30, pressed: true }).reason, 'link_not_ready');
});

test('포인터 입력은 협상된 해상도로 HID 절대좌표가 된다', async () => {
  const { adapter, packets } = await bridge();
  const res = adapter.injectInput({ kind: 'pointer', x: 640, y: 360, button: 'left', pressed: true });
  assert.equal(res.accepted, true);
  assert.deepEqual(res.hid, {
    x: Math.round((640 / 1279) * 0xffff),
    y: Math.round((360 / 719) * 0xffff),
  });
  const packet = decodePacket(packets.at(-1));
  assert.equal(packet.msgType, MSG_TYPE.INPUT_MOUSE);
  const payload = Buffer.from(packet.payload);
  assert.equal(payload[0], HID_COMMAND.POINTER_ABS);
  assert.equal(payload[5], 1, 'left button mask');
  assert.equal(adapter.injectInput({ kind: 'pointer', x: 5000, y: 10 }).reason, 'coordinates_out_of_bounds');
  assert.equal(adapter.injectInput({ kind: 'pointer', x: 1, y: 1, button: 'side' }).reason, 'unsupported_button');
});

test('상대 포인터와 키 입력은 각각의 HID 명령으로 나간다', async () => {
  const { adapter, packets } = await bridge();
  const rel = adapter.injectInput({ kind: 'pointer', space: 'relative', x: 12, y: -8 });
  assert.equal(rel.accepted, true);
  const relPacket = Buffer.from(decodePacket(packets.at(-1)).payload);
  assert.equal(relPacket[0], HID_COMMAND.POINTER_REL);
  assert.equal(relPacket[1], 12);
  assert.equal(relPacket[2], 248, '-8 as int8');
  const key = adapter.injectInput({ kind: 'key', scancode: 0x001e, pressed: true });
  assert.equal(key.accepted, true);
  const keyPacket = Buffer.from(decodePacket(packets.at(-1)).payload);
  assert.equal(keyPacket[0], HID_COMMAND.KEY);
  assert.equal(keyPacket.readUInt16BE(1), 0x001e);
  assert.equal(keyPacket[3], 1);
  assert.equal(adapter.injectInput({ kind: 'key', scancode: 70000 }).reason, 'invalid_scancode');
  assert.equal(adapter.injectInput({ kind: 'touch' }).reason, 'unsupported_input');
});

test('releaseAllInputs 는 누르고 있던 키·버튼을 모두 놓는다', async () => {
  const { adapter } = await bridge();
  adapter.injectInput({ kind: 'key', scancode: 30, pressed: true });
  adapter.injectInput({ kind: 'pointer', x: 10, y: 10, button: 'right', pressed: true });
  const released = adapter.releaseAllInputs();
  assert.equal(released.released, 2);
  assert.deepEqual(adapter.getStats().heldKeys, []);
  assert.deepEqual(adapter.getStats().heldButtons, []);
});

test('물리 모드는 협상된 것만 바꿀 수 있다', async () => {
  const { adapter } = await bridge();
  assert.equal(adapter.setPhysicalMode('air_work').mode, 'air_work');
  const denied = adapter.setPhysicalMode('multi_link');
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'physical_mode_not_negotiated');
  assert.deepEqual(denied.allowed, ['live_pass', 'air_work']);
});

test('물리 전원·리셋은 링크와 capability 를 모두 만족해야 한다', async () => {
  const { adapter } = await bridge();
  assert.equal(adapter.powerAction('power').ok, true);
  assert.equal(adapter.powerAction('nuke').error, 'unknown_power_action');
  adapter.tick(T0 + 15000);
  assert.equal(adapter.powerAction('reset').error, 'link_not_ready');
  const locked = new ExternalBridgeAdapter({ nodeId: 'pi4b', capabilities: { ...nodeCaps, physical_power_control: false }, clock: () => T0 });
  locked.attach({ bridgeId: 'pi4b-gw', now: T0 });
  assert.equal(locked.powerAction('power').error, 'power_control_not_supported');
});

test('재접속 백오프는 지수로 늘고 상한에서 멈춘다', async () => {
  const adapter = new ExternalBridgeAdapter({ nodeId: 'pi4', capabilities: nodeCaps, clock: () => T0 });
  const d1 = adapter.nextReconnectDelayMs(1);
  const d2 = adapter.nextReconnectDelayMs(2);
  const d9 = adapter.nextReconnectDelayMs(9);
  assert.ok(d1 >= 500 && d1 < 1000);
  assert.ok(d2 > d1);
  assert.equal(d9, 30000);
});

test('detach 는 링크를 닫고 이후 하트비트를 거부한다', async () => {
  const { adapter } = await bridge();
  const closed = adapter.detach({ reason: 'agent_exit', now: T0 + 10 });
  assert.equal(closed.ok, true);
  assert.equal(adapter.getLink().state, BRIDGE_LINK_STATE.CLOSED);
  assert.equal(adapter.heartbeat({ bridgeId: 'pi4-gw-1', now: T0 + 20 }).error, 'link_not_open');
});

test('레지스트리는 external_bridge 어댑터를 실제로 묶는다', async () => {
  const registry = createAdapterRegistry();
  const family = registry.families().find((entry) => entry.family === ADAPTER_FAMILY.EXTERNAL_BRIDGE);
  assert.equal(family.implemented, true);
  assert.equal(family.pending_task, null);
  const nodeRecord = { node_id: 'pi4', adapter_family: ADAPTER_FAMILY.EXTERNAL_BRIDGE, capabilities: nodeCaps };
  const bound = registry.bind({ nodeRecord });
  assert.equal(bound.ok, true);
  assert.ok(bound.adapter instanceof ExternalBridgeAdapter);
  assert.equal(bound.adapter.getLink().state, BRIDGE_LINK_STATE.OFFLINE);
  const again = registry.bind({ nodeRecord });
  assert.equal(again.error, 'node_already_bound');
});

test('HID 페이로드 인코더는 경계값을 자른다', async () => {
  const abs = encodeHidPointerAbs({ x: -5, y: 99999, buttons: 7 });
  assert.equal(abs[0], HID_COMMAND.POINTER_ABS);
  assert.equal(abs.readUInt16LE(1), 0);
  assert.equal(abs.readUInt16LE(3), 0xffff);
  assert.equal(abs[5], 7);
  const rel = encodeHidPointerRel({ dx: 400, dy: -400 });
  assert.equal(rel[1], 0x80 === 128 ? 127 : rel[1]);
  assert.equal(rel.readInt8(1), 127);
  assert.equal(rel.readInt8(2), -128);
  const key = encodeHidKey({ scancode: 0x1234, pressed: false });
  assert.equal(key.readUInt16BE(1), 0x1234);
  assert.equal(key[3], 0);
});
