import test from 'node:test';
import assert from 'node:assert/strict';

import { GenerationFence, FENCE_ERROR, GENERATION_REQUIRED_ACTIONS } from '../src/server/generation_fence.mjs';

const T0 = 1_000_000;

function makeFence(opts = {}) {
  return new GenerationFence({ clock: () => T0, ...opts });
}

test('capture issues a fresh gen_id starting at 1 and increments each capture', () => {
  const fence = makeFence();
  const c1 = fence.capture('n1', { width: 1280, height: 720 });
  assert.equal(c1.ok, true);
  assert.equal(c1.gen_id, 1);
  assert.equal(c1.captured_at, T0);
  const c2 = fence.capture('n1', { format: 'webp' });
  assert.equal(c2.gen_id, 2);
  assert.equal(fence.snapshot('n1').generation_id, 2);
});

test('click with the latest gen_id passes; stale or wrong gen_id is rejected with SCREEN_CHANGED', () => {
  const fence = makeFence();
  fence.capture('n1');
  const ok = fence.validateHid('n1', { action: 'click', generation_id: 1 });
  assert.equal(ok.ok, true);
  assert.equal(ok.generation_id, 1);

  for (const stale of [0, 2, undefined, null, '1']) {
    const res = fence.validateHid('n1', { action: 'click', generation_id: stale });
    assert.equal(res.ok, false, `generation_id=${stale} must be rejected`);
    assert.equal(res.error, FENCE_ERROR.SCREEN_CHANGED);
    assert.equal(res.reason, 'generation_mismatch');
    assert.equal(res.current_generation_id, 1);
  }
});

test('click before any frame generation is rejected with no_frame_generation', () => {
  const fence = makeFence();
  const res = fence.validateHid('n1', { action: 'click', generation_id: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.error, FENCE_ERROR.SCREEN_CHANGED);
  assert.equal(res.reason, 'no_frame_generation');
});

test('a large repaint invalidates the previous generation until a fresh capture', () => {
  const fence = makeFence();
  fence.capture('n1'); // gen 1
  assert.equal(fence.validateHid('n1', { action: 'type_text', generation_id: 1 }).ok, true);

  const frame = fence.issueFrame('n1', { changedRatio: 0.8, width: 1280, height: 720 });
  assert.equal(frame.large_repaint, true);
  assert.equal(frame.invalidated, true);
  assert.equal(frame.generation_id, 2);
  assert.equal(fence.snapshot('n1').repaint_pending, true);

  // 같은 gen_id 로 다시 시도해도, 새 gen_id 를 앞서 얻어도 모두 막힌다 — 먼저 캡처(관찰)해야 한다.
  for (const action of ['click', 'type_text', 'key', 'send_key']) {
    const res = fence.validateHid('n1', { action, generation_id: 1 });
    assert.equal(res.ok, false, `${action} after large repaint must be rejected`);
    assert.equal(res.error, FENCE_ERROR.SCREEN_CHANGED);
    assert.equal(res.reason, 'repaint_detected');
  }
  const evenNew = fence.validateHid('n1', { action: 'click', generation_id: 2 });
  assert.equal(evenNew.ok, false);
  assert.equal(evenNew.reason, 'repaint_detected');

  const fresh = fence.capture('n1'); // gen 3
  assert.equal(fresh.gen_id, 3);
  assert.equal(fence.snapshot('n1').repaint_pending, false);
  const after = fence.validateHid('n1', { action: 'click', generation_id: 3 });
  assert.equal(after.ok, true);
});

test('small frame changes do not invalidate the current generation', () => {
  const fence = makeFence();
  fence.capture('n1'); // gen 1
  for (let i = 0; i < 5; i += 1) {
    const f = fence.issueFrame('n1', { changedRatio: 0.05 });
    assert.equal(f.large_repaint, false);
    assert.equal(f.generation_id, 1);
  }
  assert.equal(fence.validateHid('n1', { action: 'click', generation_id: 1 }).ok, true);
});

test('repaint threshold is configurable and boundary counts as large', () => {
  const fence = makeFence({ largeRepaintRatio: 0.5 });
  fence.capture('n1');
  assert.equal(fence.issueFrame('n1', { changedRatio: 0.49 }).large_repaint, false);
  assert.equal(fence.issueFrame('n1', { changedRatio: 0.5 }).large_repaint, true);
});

test('SCREEN_CHANGED cannot be overridden with override:true', () => {
  const fence = makeFence();
  fence.capture('n1');
  fence.markLargeRepaint('n1', { reason: 'popup' });
  const res = fence.validateHid('n1', { action: 'click', generation_id: 1, override: true });
  assert.equal(res.ok, false);
  assert.equal(res.error, FENCE_ERROR.SCREEN_CHANGED);
  assert.equal(res.override_attempted, true);
});

test('pointer_move and scroll do not require a generation', () => {
  const fence = makeFence();
  for (const action of ['pointer_move', 'scroll']) {
    const res = fence.validateHid('n1', { action });
    assert.equal(res.ok, true);
    assert.equal(res.checked, false);
  }
  assert.deepEqual([...GENERATION_REQUIRED_ACTIONS].sort(), ['click', 'key', 'pointer_button', 'send_key', 'type_text']);
});

test('generations are tracked per node and history is bounded', () => {
  const fence = makeFence({ historySize: 4 });
  fence.capture('a');
  fence.capture('b');
  assert.equal(fence.validateHid('a', { action: 'click', generation_id: 1 }).ok, true);
  assert.equal(fence.validateHid('b', { action: 'click', generation_id: 1 }).ok, true);
  assert.equal(fence.validateHid('b', { action: 'click', generation_id: 2 }).ok, false);
  for (let i = 0; i < 10; i += 1) fence.capture('a');
  assert.equal(fence.snapshot('a').history.length, 4);
  assert.equal(fence.snapshot('a').generation_id, 11);
});
