import test from 'node:test';
import assert from 'node:assert/strict';

import { decodePacket, MSG_TYPE } from '../src/protocol/framing.mjs';
import {
  ADAPTER_FAMILY,
  MEDIA_KIND,
  INPUT_MODE,
  normalizeCapabilities,
  negotiateSession,
  FAMILY_DEFAULTS,
} from '../src/adapters/node_adapter.mjs';
import { TerminalAdapter, encodeTerminalKey } from '../src/adapters/terminal_adapter.mjs';
import { DesktopAdapter, encodePointerPayload } from '../src/adapters/desktop_adapter.mjs';
import { createAdapterRegistry } from '../src/adapters/registry.mjs';

function decoded(packet) {
  const frame = decodePacket(packet);
  return { ...frame, json: frame.msgType === MSG_TYPE.TELEMETRY ? JSON.parse(Buffer.from(frame.payload).toString('utf8')) : null };
}

// ── Capability 정규화 ─────────────────────────────────────────────
test('normalizeCapabilities clamps resolution/fps and drops unknown codecs', () => {
  const r = normalizeCapabilities(ADAPTER_FAMILY.DESKTOP, {
    max_resolution: { width: 99999, height: 100 },
    max_fps: 900,
    supported_video_codecs: ['h264_zerolatency', 'theora'],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.capabilities.max_resolution, { width: 1920, height: 200 });
  assert.equal(r.capabilities.max_fps, 240);
  assert.deepEqual(r.capabilities.supported_video_codecs, ['h264_zerolatency']);
});

test('normalizeCapabilities rejects an unknown family', () => {
  const r = normalizeCapabilities('toaster', {});
  assert.equal(r.ok, false);
  assert.equal(r.error, 'unknown_adapter_family');
});

test('terminal defaults keep a text grid and no video codecs', () => {
  const r = normalizeCapabilities(ADAPTER_FAMILY.TERMINAL, {});
  assert.equal(r.capabilities.media_kind, MEDIA_KIND.TEXT);
  assert.deepEqual(r.capabilities.supported_video_codecs, []);
  assert.deepEqual(r.capabilities.text_grid, FAMILY_DEFAULTS.terminal.text_grid);
});

// ── Capability 협상 (min 규칙) ────────────────────────────────────
test('negotiateSession takes min() of node, browser and plan limits', () => {
  const r = negotiateSession({
    family: ADAPTER_FAMILY.DESKTOP,
    node: { max_resolution: { width: 1920, height: 1080 }, max_fps: 60 },
    client: { max_resolution: { width: 1280, height: 720 }, max_fps: 30 },
    plan: { max_resolution: { width: 2560, height: 1440 }, max_fps: 45 },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.config.resolution, { width: 1280, height: 720 });
  assert.equal(r.config.max_fps, 30);
  assert.ok(r.downgrades.some((d) => d.field === 'max_resolution'));
  assert.ok(r.downgrades.some((d) => d.field === 'max_fps'));
});

test('negotiateSession keeps node codec preference order in the intersection', () => {
  const r = negotiateSession({
    family: ADAPTER_FAMILY.EXTERNAL_BRIDGE,
    node: { supported_video_codecs: ['av1', 'h264_zerolatency'] },
    client: { supported_video_codecs: ['h264_zerolatency', 'av1'] },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.config.codecs, ['av1', 'h264_zerolatency']);
  assert.equal(r.config.codec, 'av1');
});

test('negotiateSession fails when no video codec is shared', () => {
  const r = negotiateSession({
    family: ADAPTER_FAMILY.DESKTOP,
    node: { supported_video_codecs: ['h264_zerolatency'] },
    client: { supported_video_codecs: ['av1'] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'no_common_video_codec');
});

test('lossless tiles need node and browser both to support them', () => {
  const r = negotiateSession({
    family: ADAPTER_FAMILY.DESKTOP,
    node: { supports_lossless_tiles: true },
    client: { supports_lossless_tiles: false },
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.lossless_tiles, false);
});

test('terminal negotiation shrinks the text grid by min()', () => {
  const r = negotiateSession({
    family: ADAPTER_FAMILY.TERMINAL,
    node: { text_grid: { cols: 200, rows: 50 } },
    client: { text_grid: { cols: 120, rows: 60 } },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.config.text_grid, { cols: 120, rows: 50 });
  assert.equal(r.config.media_kind, MEDIA_KIND.TEXT);
});

// ── 레지스트리 ───────────────────────────────────────────────────
test('registry validates families and refuses unknown ones', () => {
  const registry = createAdapterRegistry();
  assert.equal(registry.hasFamily(ADAPTER_FAMILY.TERMINAL), true);
  const bad = registry.validateRegistration({ node_id: 'n1', adapter_family: 'toaster' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'unknown_adapter_family');
  assert.deepEqual(bad.known, ['terminal', 'desktop', 'external_bridge']);
});

test('registry exposes all three families with every implementation in place', () => {
  const registry = createAdapterRegistry();
  const families = registry.families();
  assert.equal(families.length, 3);
  const bridge = families.find((f) => f.family === ADAPTER_FAMILY.EXTERNAL_BRIDGE);
  // P3-02 에서 ExternalBridgeAdapter 가 붙어 더 이상 pending 이 아니다.
  assert.equal(bridge.implemented, true);
  assert.equal(bridge.pending_task, null);
  assert.deepEqual(bridge.defaults.physical_modes, ['live_pass', 'air_work', 'multi_link']);
});

test('registry binds one adapter per node, bridge included, and refuses a second binding', () => {
  const registry = createAdapterRegistry();
  const node = { node_id: 'node-term-1', adapter_family: ADAPTER_FAMILY.TERMINAL, capabilities: {} };
  const first = registry.bind({ nodeRecord: node });
  assert.equal(first.ok, true);
  assert.equal(first.adapter instanceof TerminalAdapter, true);
  const second = registry.bind({ nodeRecord: node });
  assert.equal(second.ok, false);
  assert.equal(second.error, 'node_already_bound');

  const bridge = registry.bind({
    nodeRecord: { node_id: 'pikvm-01', adapter_family: ADAPTER_FAMILY.EXTERNAL_BRIDGE, capabilities: {} },
  });
  assert.equal(bridge.ok, true);
  assert.equal(bridge.adapter.family, ADAPTER_FAMILY.EXTERNAL_BRIDGE);
  const bridgeAgain = registry.bind({
    nodeRecord: { node_id: 'pikvm-01', adapter_family: ADAPTER_FAMILY.EXTERNAL_BRIDGE, capabilities: {} },
  });
  assert.equal(bridgeAgain.error, 'node_already_bound');
});

// ── Terminal 어댑터 ───────────────────────────────────────────────
test('TerminalAdapter starts a session and announces READY over the shared protocol', async () => {
  const adapter = new TerminalAdapter({ nodeId: 'node-term-1' });
  const config = {
    family: ADAPTER_FAMILY.TERMINAL,
    media_kind: MEDIA_KIND.TEXT,
    text_grid: { cols: 80, rows: 24 },
    max_fps: 10,
    input_modes: [INPUT_MODE.TEXT],
  };
  const started = await adapter.startSession(config);
  assert.equal(started.ok, true);
  const [packet] = adapter.drain();
  const frame = decoded(packet);
  assert.equal(frame.version, 1);
  assert.equal(frame.msgType, MSG_TYPE.TELEMETRY);
  assert.equal(frame.json.type, 'ADAPTER_READY');
  assert.equal(frame.json.family, 'terminal');
});

test('TerminalAdapter maps keys and text to terminal bytes', async () => {
  assert.deepEqual([...encodeTerminalKey({ kind: 'text', text: 'ls -la\r' }).bytes], [...Buffer.from('ls -la\r', 'utf8')]);
  assert.deepEqual([...encodeTerminalKey({ kind: 'key', key: 'c', ctrl: true }).bytes], [3]);
  assert.deepEqual([...encodeTerminalKey({ kind: 'key', key: 'ArrowUp' }).bytes], [0x1b, 0x5b, 0x41]);
  assert.deepEqual([...encodeTerminalKey({ kind: 'key', key: 'Backspace' }).bytes], [0x7f]);
  assert.equal(encodeTerminalKey({ kind: 'key', key: 'F13' }).ok, false);
  assert.equal(encodeTerminalKey({ kind: 'text', text: '' }).ok, false);
});

test('TerminalAdapter refuses input before the session starts', () => {
  const adapter = new TerminalAdapter({ nodeId: 'node-term-2' });
  const result = adapter.injectInput({ kind: 'text', text: 'whoami\r' });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'session_not_running');
});

test('TerminalAdapter emits INPUT_KEY and clears pending bytes on releaseAllInputs', async () => {
  const adapter = new TerminalAdapter({ nodeId: 'node-term-3' });
  await adapter.startSession({
    family: ADAPTER_FAMILY.TERMINAL,
    media_kind: MEDIA_KIND.TEXT,
    text_grid: { cols: 80, rows: 24 },
    max_fps: 10,
    input_modes: [INPUT_MODE.TEXT],
  });
  adapter.drain();
  const accepted = adapter.injectInput({ kind: 'text', text: 'echo hi\r' });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.bytes, 8);
  const out = adapter.drain();
  assert.equal(out.length, 1);
  const frame = decoded(out[0]);
  assert.equal(frame.msgType, MSG_TYPE.INPUT_KEY);
  assert.equal(Buffer.from(frame.payload).toString('utf8'), 'echo hi\r');

  const released = adapter.releaseAllInputs();
  assert.equal(released.released, 8);
  const clear = adapter.drain();
  assert.equal(decoded(clear[0]).msgType, MSG_TYPE.KEY_RELEASE_ALL);
  assert.equal(adapter.getStats().pendingBytes, 0);
});

// ── Desktop 어댑터 ───────────────────────────────────────────────
const desktopConfig = {
  family: ADAPTER_FAMILY.DESKTOP,
  media_kind: MEDIA_KIND.VIDEO,
  resolution: { width: 1280, height: 720 },
  max_fps: 30,
  codec: 'h264_zerolatency',
  codecs: ['h264_zerolatency'],
  lossless_tiles: true,
  input_modes: [INPUT_MODE.ABSOLUTE_POINTER, INPUT_MODE.RELATIVE_POINTER, INPUT_MODE.SCANCODE_KEYBOARD],
};

test('DesktopAdapter applies the governor profile as a fps ceiling', async () => {
  const adapter = new DesktopAdapter({ nodeId: 'node-desk-1' });
  await adapter.startSession(desktopConfig);
  const applied = adapter.applyGovernorProfile({ tier: 'low', target_fps: 12 });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied.max_fps, 12);
  assert.equal(adapter.getConfig().max_fps, 12);
  const clamped = adapter.applyGovernorProfile({ tier: 'max', target_fps: 240 });
  assert.equal(clamped.applied.max_fps, 60);
});

test('DesktopAdapter scales normalized pointer input to negotiated pixels', async () => {
  const adapter = new DesktopAdapter({ nodeId: 'node-desk-2' });
  await adapter.startSession(desktopConfig);
  adapter.drain();
  const r = adapter.injectInput({ kind: 'pointer', space: 'normalized', x: 0.5, y: 0.25, button: 'left', pressed: true });
  assert.equal(r.accepted, true);
  assert.equal(r.x, 640);
  assert.equal(r.y, 180);
  assert.equal(r.buttonMask, 1);
  const frame = decoded(adapter.drain()[0]);
  assert.equal(frame.msgType, MSG_TYPE.INPUT_MOUSE);
  assert.deepEqual([...frame.payload], [128, 2, 180, 0, 1, 1]);
});

test('DesktopAdapter rejects out-of-bounds and unsupported input', async () => {
  const adapter = new DesktopAdapter({ nodeId: 'node-desk-3' });
  await adapter.startSession(desktopConfig);
  const outside = adapter.injectInput({ kind: 'pointer', x: 5000, y: 10 });
  assert.equal(outside.accepted, false);
  assert.equal(outside.reason, 'coordinates_out_of_bounds');
  const wheel = adapter.injectInput({ kind: 'wheel', delta: 3 });
  assert.equal(wheel.accepted, false);
  assert.equal(wheel.reason, 'unsupported_input');
  const badKey = adapter.injectInput({ kind: 'key', scancode: 99999 });
  assert.equal(badKey.accepted, false);
  assert.equal(badKey.reason, 'invalid_scancode');
});

test('DesktopAdapter releaseAllInputs clears held keys and buttons', async () => {
  const adapter = new DesktopAdapter({ nodeId: 'node-desk-4' });
  await adapter.startSession(desktopConfig);
  adapter.injectInput({ kind: 'key', scancode: 30, pressed: true }); // A
  adapter.injectInput({ kind: 'key', scancode: 42, pressed: true }); // Shift
  adapter.injectInput({ kind: 'pointer', x: 10, y: 10, button: 'right', pressed: true });
  adapter.drain();

  const released = adapter.releaseAllInputs();
  assert.equal(released.released, 3);
  const packets = adapter.drain().map(decoded);
  assert.equal(packets.filter((p) => p.msgType === MSG_TYPE.INPUT_KEY).length, 2);
  assert.equal(packets.filter((p) => p.msgType === MSG_TYPE.INPUT_MOUSE).length, 1);
  assert.equal(packets[packets.length - 1].msgType, MSG_TYPE.KEY_RELEASE_ALL);
  assert.deepEqual(adapter.getStats().heldKeys, []);
  assert.deepEqual(adapter.getStats().heldButtons, []);
});

test('DesktopAdapter stops cleanly and refuses input afterwards', async () => {
  const adapter = new DesktopAdapter({ nodeId: 'node-desk-5' });
  await adapter.startSession(desktopConfig);
  adapter.injectInput({ kind: 'key', scancode: 30, pressed: true });
  adapter.drain();
  const stopped = await adapter.stopSession('test_done');
  assert.equal(stopped.ok, true);
  assert.equal(adapter.getState(), 'STOPPED');
  const after = adapter.injectInput({ kind: 'key', scancode: 30, pressed: true });
  assert.equal(after.accepted, false);
  assert.equal(after.reason, 'session_not_running');
  const packets = adapter.drain().map(decoded);
  assert.equal(packets.some((p) => p.msgType === MSG_TYPE.KEY_RELEASE_ALL), true);
  assert.equal(packets[packets.length - 1].json.type, 'ADAPTER_STOPPED');
});

test('encodePointerPayload clamps coordinates into the wire format', () => {
  const buf = encodePointerPayload({ x: -5, y: 70000, buttonMask: 4, flags: 0 });
  assert.deepEqual([...buf], [0, 0, 0xff, 0xff, 4, 0]);
});
