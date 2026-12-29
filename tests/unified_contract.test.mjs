import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTRACT_VERSION,
  RPC_METHOD,
  RPC_METHODS,
  ERROR_CODE,
  HID_ACTION,
  POWER_ACTION,
  MEDIA_ACTION,
  validateRequest,
  requiresApproval,
  approvalVerb,
  checkFamilySupport,
  invokeAdapterRpc,
  hidToLegacyEvent,
  contractSpec,
} from '../src/adapters/unified_contract.mjs';
import { DesktopAdapter } from '../src/adapters/desktop_adapter.mjs';
import { TerminalAdapter } from '../src/adapters/terminal_adapter.mjs';
import { ExternalBridgeAdapter } from '../src/adapters/external_bridge_adapter.mjs';
import { ADAPTER_FAMILY, negotiateSession } from '../src/adapters/node_adapter.mjs';
import { MSG_TYPE, decodePacket } from '../src/protocol/framing.mjs';

const T0 = 7_000_000;

const deskCaps = {
  max_resolution: { width: 1280, height: 720 },
  max_fps: 30,
  supported_video_codecs: ['h264_zerolatency'],
  supports_lossless_tiles: true,
  input_modes: ['absolute_pointer', 'relative_pointer', 'scancode_keyboard'],
};

const bridgeCaps = {
  max_resolution: { width: 1280, height: 720 },
  max_fps: 30,
  supported_video_codecs: ['h264_zerolatency'],
  supports_lossless_tiles: true,
  physical_power_control: true,
  input_modes: ['absolute_pointer', 'relative_pointer', 'scancode_keyboard'],
  physical_modes: ['live_pass', 'air_work'],
};

function negotiate(family, caps) {
  const res = negotiateSession({ family, node: caps, client: caps, plan: {} });
  assert.equal(res.ok, true);
  return res.config;
}

async function desktop() {
  const adapter = new DesktopAdapter({ nodeId: 'desk-1', capabilities: deskCaps, clock: () => T0 });
  await adapter.startSession(negotiate(ADAPTER_FAMILY.DESKTOP, deskCaps));
  return adapter;
}

async function bridge(withLink = true) {
  const adapter = new ExternalBridgeAdapter({ nodeId: 'pi4', capabilities: bridgeCaps, clock: () => T0 });
  if (withLink) adapter.attach({ bridgeId: 'pi4-gw-1', now: T0 });
  await adapter.startSession(negotiate(ADAPTER_FAMILY.EXTERNAL_BRIDGE, bridgeCaps));
  return adapter;
}

test('contract exposes exactly the six unified RPC methods and pins version 1.0', () => {
  assert.equal(CONTRACT_VERSION, '1.0');
  assert.deepEqual(RPC_METHODS, [
    'OpenDisplayStream', 'CaptureFrame', 'InjectHID', 'PanicReleaseAll', 'PowerAction', 'MountVirtualMedia',
  ]);
  const spec = contractSpec();
  assert.equal(spec.contract, '1.0');
  assert.ok(spec.error_codes.includes('SCREEN_CHANGED'));
  assert.ok(spec.error_codes.includes('CAPTURE_STALE'));
  assert.ok(spec.error_codes.includes('MEDIA_NOT_SUPPORTED'));
  assert.ok(spec.error_codes.includes('APPROVAL_REQUIRED'));
});

test('validateRequest rejects unknown methods with UNKNOWN_METHOD', () => {
  const res = validateRequest('LaunchMissiles', { node_id: 'n1' });
  assert.equal(res.ok, false);
  assert.equal(res.error, ERROR_CODE.UNKNOWN_METHOD);
  assert.deepEqual(res.allowed, RPC_METHODS);
});

test('validateRequest requires node_id for every method', () => {
  for (const method of RPC_METHODS) {
    const res = validateRequest(method, { action: 'status' });
    assert.equal(res.ok, false, `${method} without node_id must fail`);
    assert.equal(res.error, ERROR_CODE.INVALID_REQUEST);
    assert.ok(res.details.includes('node_id is required'));
  }
});

test('InjectHID click, key and type_text require generation_id', () => {
  for (const params of [
    { node_id: 'n1', action: HID_ACTION.CLICK, x: 0.5, y: 0.5 },
    { node_id: 'n1', action: HID_ACTION.KEY, scancode: 30 },
    { node_id: 'n1', action: HID_ACTION.TYPE_TEXT, text: 'hello' },
  ]) {
    const res = validateRequest(RPC_METHOD.INJECT_HID, params);
    assert.equal(res.ok, false);
    assert.ok(res.details.some((d) => d.includes('generation_id')));
  }
  const ok = validateRequest(RPC_METHOD.INJECT_HID, {
    node_id: 'n1', action: HID_ACTION.CLICK, x: 0.25, y: 0.75, generation_id: 3,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.params.generation_id, 3);
});

test('InjectHID validates coordinates, scancode ranges and text', () => {
  assert.equal(validateRequest(RPC_METHOD.INJECT_HID, { node_id: 'n1', action: 'pointer_move', x: 2, y: 0 }).ok, false);
  assert.equal(validateRequest(RPC_METHOD.INJECT_HID, { node_id: 'n1', action: 'pointer_move', x: 0.5, y: 0.5, space: 'relative' }).ok, true);
  assert.equal(validateRequest(RPC_METHOD.INJECT_HID, { node_id: 'n1', action: 'key', scancode: 70000, generation_id: 1 }).ok, false);
  assert.equal(validateRequest(RPC_METHOD.INJECT_HID, { node_id: 'n1', action: 'type_text', text: '', generation_id: 1 }).ok, false);
  assert.equal(validateRequest(RPC_METHOD.INJECT_HID, { node_id: 'n1', action: 'pointer_button', button: 'left', pressed: true }).ok, true);
});

test('CaptureFrame validates region and format', () => {
  const ok = validateRequest(RPC_METHOD.CAPTURE_FRAME, { node_id: 'n1', region: { x: 0, y: 0, w: 100, h: 50 }, format: 'png' });
  assert.equal(ok.ok, true);
  const bad = validateRequest(RPC_METHOD.CAPTURE_FRAME, { node_id: 'n1', region: { x: -1, y: 0, w: 0, h: 10 }, format: 'gif' });
  assert.equal(bad.ok, false);
  assert.ok(bad.details.some((d) => d.includes('region.x')));
  assert.ok(bad.details.some((d) => d.includes('format')));
});

test('PowerAction recognises destructive actions for stage-3 approval', () => {
  assert.equal(requiresApproval(RPC_METHOD.POWER_ACTION, { action: POWER_ACTION.RESET_HARD }), true);
  assert.equal(requiresApproval(RPC_METHOD.POWER_ACTION, { action: POWER_ACTION.OFF_HARD }), true);
  assert.equal(requiresApproval(RPC_METHOD.POWER_ACTION, { action: POWER_ACTION.RESET }), false);
  assert.equal(requiresApproval(RPC_METHOD.POWER_ACTION, { action: POWER_ACTION.ON }), false);
  assert.equal(approvalVerb(RPC_METHOD.POWER_ACTION, { action: POWER_ACTION.RESET_HARD }), 'RESET');
  assert.equal(approvalVerb(RPC_METHOD.POWER_ACTION, { action: POWER_ACTION.OFF_HARD }), 'POWEROFF');
  assert.equal(requiresApproval(RPC_METHOD.MOUNT_VIRTUAL_MEDIA, { action: MEDIA_ACTION.DELETE }), true);
  assert.equal(requiresApproval(RPC_METHOD.MOUNT_VIRTUAL_MEDIA, { action: MEDIA_ACTION.INSERT }), false);
  assert.equal(requiresApproval(RPC_METHOD.INJECT_HID, { action: HID_ACTION.CLICK }), false);
});

test('MountVirtualMedia requires the right target field per action', () => {
  assert.equal(validateRequest(RPC_METHOD.MOUNT_VIRTUAL_MEDIA, { node_id: 'n1', action: 'list' }).ok, true);
  assert.equal(validateRequest(RPC_METHOD.MOUNT_VIRTUAL_MEDIA, { node_id: 'n1', action: 'insert' }).ok, false);
  assert.equal(validateRequest(RPC_METHOD.MOUNT_VIRTUAL_MEDIA, { node_id: 'n1', action: 'insert', url: 'https://example.invalid/iso' }).ok, true);
  assert.equal(validateRequest(RPC_METHOD.MOUNT_VIRTUAL_MEDIA, { node_id: 'n1', action: 'delete' }).ok, false);
  assert.equal(validateRequest(RPC_METHOD.MOUNT_VIRTUAL_MEDIA, { node_id: 'n1', action: 'delete', media_id: 'iso-1' }).ok, true);
});

test('family support matrix maps each adapter family to its six RPCs', () => {
  assert.equal(checkFamilySupport('terminal', RPC_METHOD.CAPTURE_FRAME).error, ERROR_CODE.MEDIA_NOT_SUPPORTED);
  assert.equal(checkFamilySupport('terminal', RPC_METHOD.INJECT_HID).ok, true);
  assert.equal(checkFamilySupport('desktop', RPC_METHOD.CAPTURE_FRAME).ok, true);
  assert.equal(checkFamilySupport('desktop', RPC_METHOD.POWER_ACTION).error, ERROR_CODE.MEDIA_NOT_SUPPORTED);
  assert.equal(checkFamilySupport('external_bridge', RPC_METHOD.POWER_ACTION).ok, true);
  assert.equal(checkFamilySupport('external_bridge', RPC_METHOD.MOUNT_VIRTUAL_MEDIA).error, ERROR_CODE.MEDIA_NOT_SUPPORTED);
  assert.equal(checkFamilySupport('toaster', RPC_METHOD.INJECT_HID).error, 'unknown_adapter_family');
});

test('desktop adapter answers OpenDisplayStream, InjectHID and PanicReleaseAll through the contract', async () => {
  const adapter = await desktop();
  adapter.drain();
  const stream = invokeAdapterRpc(adapter, RPC_METHOD.OPEN_DISPLAY_STREAM, { node_id: 'desk-1' });
  assert.equal(stream.ok, true);
  assert.equal(stream.stream.protocol, 'ws_h264');
  assert.equal(stream.stream.codec, 'h264_zerolatency');
  assert.deepEqual(stream.stream.resolution, { width: 1280, height: 720 });

  const click = invokeAdapterRpc(adapter, RPC_METHOD.INJECT_HID, {
    node_id: 'desk-1', action: HID_ACTION.CLICK, x: 0.5, y: 0.5, generation_id: 1,
  });
  assert.equal(click.ok, true);
  const packets = adapter.drain();
  assert.ok(packets.length >= 1);
  assert.equal(decodePacket(packets[0]).msgType, MSG_TYPE.INPUT_MOUSE);

  const release = invokeAdapterRpc(adapter, RPC_METHOD.PANIC_RELEASE_ALL, { node_id: 'desk-1', reason: 'test' });
  assert.equal(release.ok, true);
  assert.equal(release.all_zeros_hid, true);
  const relPackets = adapter.drain();
  assert.equal(decodePacket(relPackets[relPackets.length - 1]).msgType, MSG_TYPE.KEY_RELEASE_ALL);
});

test('terminal adapter rejects CaptureFrame with MEDIA_NOT_SUPPORTED', async () => {
  const caps = {};
  const adapter = new TerminalAdapter({ nodeId: 'term-1', capabilities: caps, clock: () => T0 });
  await adapter.startSession(negotiate(ADAPTER_FAMILY.TERMINAL, caps));
  const res = invokeAdapterRpc(adapter, RPC_METHOD.CAPTURE_FRAME, { node_id: 'term-1' });
  assert.equal(res.ok, false);
  assert.equal(res.error, ERROR_CODE.MEDIA_NOT_SUPPORTED);
});

test('external_bridge adapter maps PowerAction reset_hard to the legacy reset relay action', async () => {
  const adapter = await bridge();
  const res = invokeAdapterRpc(adapter, RPC_METHOD.POWER_ACTION, { node_id: 'pi4', action: POWER_ACTION.RESET_HARD });
  assert.equal(res.ok, true);
  assert.equal(res.legacy_action, 'reset');
  const packets = adapter.drain();
  const telemetries = packets.map(decodePacket)
    .filter((p) => p.msgType === MSG_TYPE.TELEMETRY)
    .map((p) => JSON.parse(Buffer.from(p.payload).toString('utf8')));
  assert.ok(telemetries.some((m) => m.type === 'BRIDGE_POWER' && m.action === 'reset'), 'power action emits BRIDGE_POWER telemetry');
});

test('CaptureFrame delegates to adapter.captureFrame when present and reports stale captures', async () => {
  const adapter = await desktop();
  let mode = 'ok';
  adapter.captureFrame = (p) => {
    if (mode === 'stale') return { ok: false, error: ERROR_CODE.CAPTURE_STALE, reason: 'no_frame' };
    return { gen_id: 9, captured_at: T0, width: 1280, height: 720, format: p.format || 'png', bytes: 321 };
  };
  const ok = invokeAdapterRpc(adapter, RPC_METHOD.CAPTURE_FRAME, { node_id: 'desk-1', format: 'webp' });
  assert.equal(ok.ok, true);
  assert.equal(ok.gen_id, 9);
  assert.equal(ok.format, 'webp');
  mode = 'stale';
  const stale = invokeAdapterRpc(adapter, RPC_METHOD.CAPTURE_FRAME, { node_id: 'desk-1' });
  assert.equal(stale.error, ERROR_CODE.CAPTURE_STALE);
});

test('hidToLegacyEvent converts every unified HID action for legacy adapters', () => {
  assert.deepEqual(hidToLegacyEvent({ action: 'click', x: 0.1, y: 0.2 }), {
    kind: 'pointer', space: 'normalized', x: 0.1, y: 0.2, button: 'left', pressed: true,
  });
  assert.deepEqual(hidToLegacyEvent({ action: 'key', scancode: 30 }), {
    kind: 'key', scancode: 30, key: undefined, pressed: true,
  });
  assert.deepEqual(hidToLegacyEvent({ action: 'type_text', text: 'hi' }), { kind: 'text', text: 'hi' });
});
