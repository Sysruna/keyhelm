// Phase 2 DoD 보조 검증 — 3% 패킷 유실 채널 "시뮬레이션" (커널 tc netem·브라우저 E2E 는 아님)
// 텔레메트리 프레임이 3% 확률로 유실되는 결정적 채널을 만들어, 거버너가 2프레임 안에
// 티어를 내리고 통신이 정상화된 뒤 5초 안에 자동 상향을 시작하는지 회귀 검증한다.
import test from 'node:test';
import assert from 'node:assert/strict';

import { AdaptiveGovernor } from '../src/server/governor.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('3% lossy telemetry channel: governor downgrades within 2 received frames and recovers after 5s', () => {
  const rng = mulberry32(20261221);
  const gov = new AdaptiveGovernor('node-loss-sim', { upgradeStableMs: 4000, downgradeConfirmSamples: 2 });
  const metricsAt = (t) => (t < 2000
    ? { rttMs: 18, lossPct: 3.0, encodeMs: 8 }   // 3% 손실 구간 — Tier 2(Constrained) 대상
    : { rttMs: 5, lossPct: 0, encodeMs: 3 });    // 정상 구간 — Tier 0 회복 대상

  let received = 0;
  let dropped = 0;
  let receivedInLossWindow = 0;
  let downgradeAt = null;
  let recoveryAt = null;
  let tierAfterLoss = null;

  for (let t = 0; t <= 30_000; t += 50) {
    if (rng() < 0.03) { dropped += 1; continue; } // 패킷 유실: 텔레메트리가 서버에 닿지 않는다
    received += 1;
    if (t < 2000) receivedInLossWindow += 1;
    const res = gov.ingest(metricsAt(t), t);
    if (downgradeAt === null && res.currentTier >= 2) downgradeAt = t;
    if (t >= 2000 && tierAfterLoss === null) tierAfterLoss = res.currentTier;
    if (t >= 2000 && recoveryAt === null && res.currentTier === 0 && gov.history.length > 0) recoveryAt = t;
  }

  // 손실률이 대략 3% 근처인지(시드 고정이라 결정적).
  const lossRatio = dropped / (received + dropped);
  assert.ok(lossRatio > 0.02 && lossRatio < 0.05, `simulated loss ratio ${lossRatio}`);

  // 2개 수신 프레임 안에 티어 하향(downgradeConfirmSamples=2).
  assert.ok(receivedInLossWindow >= 2);
  assert.ok(downgradeAt !== null && downgradeAt < 400, `downgrade should happen within 2 received frames (at ${downgradeAt})`);
  assert.ok(tierAfterLoss >= 2, 'after the lossy window the governor is still at Constrained or lower');

  // 입력 지연 유지를 위해 최소 fps(티어 3 = 15fps) 아래로는 내려가지 않는다.
  assert.ok(gov.getProfile().maxFps >= 15);

  // 정상화 후 5초 안에 자동 상향이 시작돼 결국 Tier 0 으로 복귀한다.
  assert.ok(recoveryAt !== null && recoveryAt > 2000 && recoveryAt <= 2000 + 16_000);
  assert.equal(gov.currentTier, 0);
  assert.equal(gov.getProfile().name, 'Ultra-Sync');
  assert.ok(gov.history.some((h) => h.toTier > h.fromTier), 'history records upward transitions');
});
