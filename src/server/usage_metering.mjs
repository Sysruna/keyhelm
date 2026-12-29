// P5-01: 멀티테넌트 usage_ledger 멱등성 미터링 · Free/Pro/Team 쿼터 · 소프트 스로틀
// SQL 스키마(db/migrations/0001_p5_01_multitenant_rls_usage.sql)와 같은 의미를 Node 메모리에서
// 제공해 단위 테스트·로컬 브로커가 쓸 수 있게 한다. (PostgreSQL 없이도 규칙 검증 가능)

export const USAGE_METRIC = Object.freeze({
  RELAY_BYTES_TX: 'relay_bytes_tx',
  RELAY_BYTES_RX: 'relay_bytes_rx',
  SESSION_SECONDS: 'session_seconds',
  SNAPSHOT_COUNT: 'snapshot_count',
});
const METRICS = Object.values(USAGE_METRIC);

const GiB = 1024 ** 3;

export const PLAN_QUOTA = Object.freeze({
  free: Object.freeze({
    plan: 'free',
    monthly_relay_bytes: 5 * GiB,
    soft_throttle_ratio: 0.8,
    throttle_fps_factor: 0.5,
    throttle_bitrate_factor: 0.5,
    hard_session_cut: false,
  }),
  pro: Object.freeze({
    plan: 'pro',
    monthly_relay_bytes: 100 * GiB,
    soft_throttle_ratio: 0.9,
    throttle_fps_factor: 0.75,
    throttle_bitrate_factor: 0.75,
    hard_session_cut: false,
  }),
  team: Object.freeze({
    plan: 'team',
    monthly_relay_bytes: 1024 * GiB,
    soft_throttle_ratio: 0.95,
    throttle_fps_factor: 0.85,
    throttle_bitrate_factor: 0.85,
    hard_session_cut: false,
  }),
});

function monthWindowUtc(nowMs) {
  const d = new Date(nowMs);
  const from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
  const to = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
  return { from, to };
}

export class UsageLedger {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.entries = [];
    this.byKey = new Map();
    this.seq = 0;
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  // 멱등 기록 — 같은 (tenant_id, idempotency_key) 는 한 번만 집계된다(재전송·중복 배달 방어).
  record({ tenant_id: tenantId, idempotency_key: idempotencyKey, metric, quantity, session_id = null, node_id = null, occurred_at = null, now = null } = {}) {
    if (!tenantId || typeof tenantId !== 'string') return { ok: false, error: 'tenant_id_required' };
    if (!idempotencyKey || typeof idempotencyKey !== 'string') return { ok: false, error: 'idempotency_key_required' };
    if (!METRICS.includes(metric)) return { ok: false, error: 'unknown_metric', metric, allowed: METRICS };
    const q = Number(quantity);
    if (!Number.isFinite(q) || q < 0) return { ok: false, error: 'invalid_quantity', quantity };

    const key = `${tenantId}\u0000${idempotencyKey}`;
    const existing = this.byKey.get(key);
    if (existing) {
      return {
        ok: true,
        inserted: false,
        duplicate: true,
        entry: { ...existing },
        metric_total: this.totalFor(tenantId, metric),
      };
    }
    const t = this._now(now);
    this.seq += 1;
    const entry = Object.freeze({
      id: this.seq,
      tenant_id: tenantId,
      idempotency_key: idempotencyKey,
      metric,
      quantity: q,
      session_id: sessionIdOrNull(session_id),
      node_id: sessionIdOrNull(node_id),
      occurred_at: occurred_at === null ? t : this._now(occurred_at),
      created_at: t,
    });
    this.entries.push(entry);
    this.byKey.set(key, entry);
    return {
      ok: true,
      inserted: true,
      duplicate: false,
      entry: { ...entry },
      metric_total: this.totalFor(tenantId, metric),
    };
  }

  totalFor(tenantId, metric, { from = null, to = null } = {}) {
    let total = 0;
    for (const e of this.entries) {
      if (e.tenant_id !== tenantId) continue;
      if (metric && e.metric !== metric) continue;
      if (from !== null && e.occurred_at < from) continue;
      if (to !== null && e.occurred_at >= to) continue;
      total += e.quantity;
    }
    return total;
  }

  totals(tenantId, { from = null, to = null } = {}) {
    const byMetric = {};
    for (const m of METRICS) byMetric[m] = 0;
    let sum = 0;
    for (const e of this.entries) {
      if (e.tenant_id !== tenantId) continue;
      if (from !== null && e.occurred_at < from) continue;
      if (to !== null && e.occurred_at >= to) continue;
      byMetric[e.metric] += e.quantity;
      sum += e.quantity;
    }
    return { tenant_id: tenantId, by_metric: byMetric, total_quantity: sum };
  }

  entriesFor(tenantId) {
    return this.entries.filter((e) => e.tenant_id === tenantId).map((e) => ({ ...e }));
  }
}

function sessionIdOrNull(v) {
  return v === undefined ? null : v;
}

export class SoftThrottler {
  constructor({ ledger, plans = PLAN_QUOTA, clock = () => Date.now() } = {}) {
    this.ledger = ledger || new UsageLedger({ clock });
    this.plans = plans;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  // 월간 릴레이 바이트 사용률로 스로틀 상태를 판정한다. 쿼터 초과에도 세션 단절은 없다.
  evaluate({ tenant_id: tenantId, plan = 'free', now = null } = {}) {
    const policy = this.plans[plan];
    if (!policy) return { ok: false, error: 'unknown_plan', plan, known: Object.keys(this.plans) };
    const t = this._now(now);
    const { from, to } = monthWindowUtc(t);
    const sums = this.ledger.totals(tenantId, { from, to }).by_metric;
    const usedBytes = sums[USAGE_METRIC.RELAY_BYTES_TX] + sums[USAGE_METRIC.RELAY_BYTES_RX];
    const ratio = usedBytes / policy.monthly_relay_bytes;
    const throttled = ratio >= policy.soft_throttle_ratio;
    return {
      ok: true,
      tenant_id: tenantId,
      plan,
      window: { from, to },
      used_bytes: usedBytes,
      quota_bytes: policy.monthly_relay_bytes,
      ratio,
      soft_throttle_ratio: policy.soft_throttle_ratio,
      state: throttled ? 'soft_throttle' : 'normal',
      target_fps_factor: throttled ? policy.throttle_fps_factor : 1,
      target_bitrate_factor: throttled ? policy.throttle_bitrate_factor : 1,
      direct_connect_hint: true,
      disconnect: false,
      over_quota: ratio >= 1,
      reason: throttled ? 'soft_throttle_quota_threshold' : 'within_quota',
    };
  }

  // 거버너 프로필에 스로틀을 반영한다(세션 단절 없이 fps·비트레이트만 하향).
  applyToGovernor(profile = {}, decision = {}) {
    const fpsFactor = Number(decision.target_fps_factor) > 0 ? Number(decision.target_fps_factor) : 1;
    const baseFps = Number(profile.target_fps ?? profile.maxFps ?? 60);
    const targetFps = Math.max(1, Math.round(baseFps * fpsFactor));
    return {
      ...profile,
      target_fps: targetFps,
      throttle: {
        state: decision.state || 'normal',
        fps_factor: fpsFactor,
        bitrate_factor: Number(decision.target_bitrate_factor) || 1,
        direct_connect_hint: Boolean(decision.direct_connect_hint),
        disconnect: false,
      },
    };
  }
}

export { monthWindowUtc };
