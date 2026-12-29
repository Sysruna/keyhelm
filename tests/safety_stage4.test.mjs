import test from 'node:test';
import assert from 'node:assert/strict';

import { InputSequencer, HID_OP, DEFAULT_TIMING } from '../src/server/input_sequencer.mjs';
import {
  HumanTakeover,
  TAKEOVER_STATE,
  TAKEOVER_PACKET_TYPE,
  DEFAULT_COUNTDOWN_MS,
} from '../src/server/human_takeover.mjs';

const T0 = 2_000_000;

function makeSeq(timing = {}) {
  return new InputSequencer({ clock: () => T0, timing });
}

test('click is serialized as move -> button_down -> button_up with delays', () => {
  const seq = makeSeq();
  const res = seq.enqueue('n1', { kind: 'click', x: 0.5, y: 0.25, button: 'left' }, { now: T0 });
  assert.equal(res.accepted, true);
  assert.equal(res.ops.length, 3);
  assert.deepEqual(res.ops.map((o) => o.op), [HID_OP.MOVE, HID_OP.BUTTON_DOWN, HID_OP.BUTTON_UP]);
  assert.deepEqual(res.ops.map((o) => o.at), [T0, T0 + DEFAULT_TIMING.moveToDownMs, T0 + DEFAULT_TIMING.moveToDownMs + DEFAULT_TIMING.downToUpMs]);

  assert.deepEqual(seq.flush('n1', T0).map((o) => o.op), [HID_OP.MOVE]);
  assert.deepEqual(seq.flush('n1', T0 + DEFAULT_TIMING.moveToDownMs).map((o) => o.op), [HID_OP.BUTTON_DOWN]);
  assert.deepEqual(seq.flush('n1', T0 + 1000).map((o) => o.op), [HID_OP.BUTTON_UP]);
  assert.deepEqual(seq.flush('n1', T0 + 2000), []);
});

test('events enqueued back-to-back keep strict FIFO ordering without overlapping', () => {
  const seq = makeSeq();
  seq.enqueue('n1', { kind: 'click', x: 0.1, y: 0.1 }, { now: T0 });
  const second = seq.enqueue('n1', { kind: 'key', scancode: 30, pressed: true }, { now: T0 });
  assert.equal(second.accepted, true);
  const clickEnd = T0 + DEFAULT_TIMING.moveToDownMs + DEFAULT_TIMING.downToUpMs;
  assert.ok(second.ops[0].at >= clickEnd, 'second event starts at or after the first event ends');

  const all = seq.flush('n1', T0 + 10_000);
  assert.deepEqual(all.map((o) => o.op), [HID_OP.MOVE, HID_OP.BUTTON_DOWN, HID_OP.BUTTON_UP, HID_OP.KEY_DOWN]);
  const seqNos = all.map((o) => o.seq);
  assert.deepEqual(seqNos, [...seqNos].sort((a, b) => a - b));
});

test('held keys and buttons are tracked and panic release sends key/button ups plus all-zeros HID report', () => {
  const seq = makeSeq();
  seq.enqueue('n1', { kind: 'key', scancode: 30, pressed: true }, { now: T0 });
  seq.enqueue('n1', { kind: 'pointer_button', button: 'right', pressed: true, x: 0.2, y: 0.2 }, { now: T0 });
  seq.flush('n1', T0 + 10_000);
  let held = seq.heldState('n1');
  assert.deepEqual(held.held_keys, [30]);
  assert.deepEqual(held.held_buttons, ['right']);

  const panic = seq.panicRelease('n1', { reason: 'test', now: T0 + 10_001 });
  assert.equal(panic.all_zeros, true);
  assert.equal(panic.released_keys, 1);
  assert.equal(panic.released_buttons, 1);
  const ops = panic.ops.map((o) => o.op);
  assert.deepEqual(ops, [HID_OP.KEY_UP, HID_OP.BUTTON_UP, HID_OP.ALL_ZEROS]);
  assert.deepEqual(panic.ops.at(-1).params.bytes, [0, 0, 0, 0, 0, 0, 0, 0]);
  held = seq.heldState('n1');
  assert.deepEqual(held.held_keys, []);
  assert.deepEqual(held.held_buttons, []);
});

test('panic release drops queued future ops', () => {
  const seq = makeSeq();
  seq.enqueue('n1', { kind: 'click', x: 0.5, y: 0.5 }, { now: T0 });
  assert.equal(seq.heldState('n1').queued, 3);
  const panic = seq.panicRelease('n1', { now: T0 + 1 });
  assert.equal(seq.heldState('n1').queued, 0);
  assert.equal(panic.ops.length, 1, 'no held keys -> only the all-zeros report');
  assert.deepEqual(seq.flush('n1', T0 + 10_000), []);
});

test('fenceOut blocks further agent input until resume', () => {
  const seq = makeSeq();
  seq.enqueue('n1', { kind: 'key', scancode: 30, pressed: true }, { now: T0 });
  seq.flush('n1', T0 + 1);
  const fenced = seq.fenceOut('n1', { reason: 'human_takeover', now: T0 + 2 });
  assert.equal(fenced.fenced, true);
  assert.equal(fenced.ops.some((o) => o.op === HID_OP.KEY_UP), true);
  assert.equal(fenced.ops.at(-1).op, HID_OP.ALL_ZEROS);

  const rejected = seq.enqueue('n1', { kind: 'click', x: 0.5, y: 0.5 }, { now: T0 + 3 });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'agent_fenced_out');
  assert.equal(seq.heldState('n1').rejected, 1);
  assert.deepEqual(seq.flush('n1', T0 + 5000), []);

  seq.resume('n1', { now: T0 + 10 });
  const accepted = seq.enqueue('n1', { kind: 'pointer_move', x: 0.1, y: 0.1 }, { now: T0 + 10 });
  assert.equal(accepted.accepted, true);
});

test('HumanTakeover starts a COUNTDOWN with amber border and blocks agent input', () => {
  const seq = makeSeq();
  const takeover = new HumanTakeover({ clock: () => T0, sequencer: seq, countdownMs: 5000 });
  const res = takeover.requestHuman('n1', { now: T0, reason: 'human_grab' });
  assert.equal(res.ok, true);
  assert.equal(res.packet.type, TAKEOVER_PACKET_TYPE);
  assert.equal(res.packet.state, TAKEOVER_STATE.COUNTDOWN);
  assert.equal(res.packet.border, 'amber');
  assert.equal(res.packet.countdown_ms, 5000);
  assert.equal(res.packet.remaining_ms, 5000);
  assert.equal(res.packet.agent_input_allowed, false);
  assert.deepEqual(takeover.checkAgentAllowed('n1'), { allowed: false, state: 'COUNTDOWN', reason: 'human_control_active' });
});

test('human click immediately fences the agent out and sends All-Zeros HID release', () => {
  const seq = makeSeq();
  seq.enqueue('n1', { kind: 'key', scancode: 44, pressed: true }, { now: T0 });
  seq.flush('n1', T0 + 1);
  const fencedEvents = [];
  const takeover = new HumanTakeover({
    clock: () => T0,
    sequencer: seq,
    onFence: (e) => fencedEvents.push(e),
  });
  takeover.requestHuman('n1', { now: T0 });
  const res = takeover.humanActivity('n1', { now: T0 + 5, kind: 'click' });
  assert.equal(res.ok, true);
  assert.equal(res.fenced_agent, true);
  assert.equal(res.packet.state, TAKEOVER_STATE.HUMAN);
  assert.equal(res.packet.border, 'amber');
  assert.equal(res.packet.all_zeros_hid, true);
  assert.equal(res.panic_release.released_keys, 1);
  const ops = res.panic_release.ops.map((o) => o.op);
  assert.ok(ops.includes(HID_OP.KEY_UP));
  assert.equal(ops.at(-1), HID_OP.ALL_ZEROS);
  assert.equal(seq.heldState('n1').fenced, true);
  assert.equal(fencedEvents.length, 1);

  const agentAttempt = seq.enqueue('n1', { kind: 'click', x: 0.5, y: 0.5 }, { now: T0 + 6 });
  assert.equal(agentAttempt.accepted, false);
});

test('countdown expiry hands control to the human and fences the agent out', () => {
  const seq = makeSeq();
  const takeover = new HumanTakeover({ clock: () => T0, sequencer: seq, countdownMs: 3000 });
  takeover.requestHuman('n1', { now: T0 });
  const notYet = takeover.tick('n1', T0 + 2999);
  assert.equal(notYet.changed, false);
  assert.equal(notYet.packet.state, TAKEOVER_STATE.COUNTDOWN);
  const elapsed = takeover.tick('n1', T0 + 3000);
  assert.equal(elapsed.changed, true);
  assert.equal(elapsed.packet.state, TAKEOVER_STATE.HUMAN);
  assert.equal(elapsed.packet.fenced_agent, true);
  assert.equal(elapsed.panic_release.all_zeros, true);
  assert.equal(seq.heldState('n1').fenced, true);
});

test('releasing back to the agent restores amber-free state and resumes the sequencer', () => {
  const seq = makeSeq();
  const takeover = new HumanTakeover({ clock: () => T0, sequencer: seq });
  takeover.requestHuman('n1', { now: T0 });
  takeover.humanActivity('n1', { now: T0 + 1, kind: 'click' });
  assert.equal(takeover.checkAgentAllowed('n1').allowed, false);
  const back = takeover.releaseToAgent('n1', { now: T0 + 500 });
  assert.equal(back.packet.state, TAKEOVER_STATE.AGENT);
  assert.equal(back.packet.border, 'none');
  assert.equal(back.packet.agent_input_allowed, true);
  assert.equal(takeover.checkAgentAllowed('n1').allowed, true);
  assert.equal(seq.heldState('n1').fenced, false);
  assert.equal(seq.enqueue('n1', { kind: 'pointer_move', x: 0.2, y: 0.2 }, { now: T0 + 600 }).accepted, true);
});

test('a human shortcut during COUNTDOWN records the shortcut and fences immediately', () => {
  const seq = makeSeq();
  const takeover = new HumanTakeover({ clock: () => T0, sequencer: seq, countdownMs: DEFAULT_COUNTDOWN_MS });
  takeover.requestHuman('n1', { now: T0 });
  const res = takeover.humanActivity('n1', { now: T0 + 100, kind: 'shortcut', shortcut: 'Ctrl+Alt+Shift' });
  assert.equal(res.packet.state, TAKEOVER_STATE.HUMAN);
  assert.match(res.packet.reason, /human_shortcut:Ctrl\+Alt\+Shift/);
  assert.equal(takeover.snapshot('n1').fence_count, 1);
});
