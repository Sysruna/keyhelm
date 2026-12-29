import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  UsageLedger,
  SoftThrottler,
  PLAN_QUOTA,
  USAGE_METRIC,
  monthWindowUtc,
} from '../src/server/usage_metering.mjs';

const T0 = Date.UTC(2026, 11, 21, 0, 0, 0); // 2026-12-21 00:00 UTC
const GiB = 1024 ** 3;
const SQL_PATH = fileURLToPath(new URL('../db/migrations/0001_p5_01_multitenant_rls_usage.sql', import.meta.url));

function ledger() {
  return new UsageLedger({ clock: () => T0 });
}

test('usage_ledger records are idempotent per (tenant_id, idempotency_key)', () => {
  const l = ledger();
  const first = l.record({ tenant_id: 't1', idempotency_key: 'sess-1:tx:0', metric: 'relay_bytes_tx', quantity: 1000, session_id: 's1', node_id: 'n1', now: T0 });
  assert.equal(first.ok, true);
  assert.equal(first.inserted, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.metric_total, 1000);

  const replay = l.record({ tenant_id: 't1', idempotency_key: 'sess-1:tx:0', metric: 'relay_bytes_tx', quantity: 1000, now: T0 + 1000 });
  assert.equal(replay.ok, true);
  assert.equal(replay.inserted, false);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.entry.id, first.entry.id);
  assert.equal(replay.metric_total, 1000, 'duplicate must not double count');

  const other = l.record({ tenant_id: 't1', idempotency_key: 'sess-1:tx:1', metric: 'relay_bytes_tx', quantity: 500, now: T0 + 2000 });
  assert.equal(other.inserted, true);
  assert.equal(other.metric_total, 1500);
  assert.equal(l.entriesFor('t1').length, 2);

  // 같은 키라도 테넌트가 다르면 별개다.
  const otherTenant = l.record({ tenant_id: 't2', idempotency_key: 'sess-1:tx:0', metric: 'relay_bytes_tx', quantity: 7, now: T0 });
  assert.equal(otherTenant.inserted, true);
  assert.equal(l.totalFor('t1', 'relay_bytes_tx'), 1500);
  assert.equal(l.totalFor('t2', 'relay_bytes_tx'), 7);
});

test('usage_ledger rejects negative quantities, unknown metrics and missing keys', () => {
  const l = ledger();
  assert.equal(l.record({ tenant_id: 't1', idempotency_key: 'k', metric: 'relay_bytes_tx', quantity: -1 }).error, 'invalid_quantity');
  assert.equal(l.record({ tenant_id: 't1', idempotency_key: 'k', metric: 'cpu_hours', quantity: 1 }).error, 'unknown_metric');
  assert.equal(l.record({ tenant_id: 't1', idempotency_key: '', metric: 'relay_bytes_tx', quantity: 1 }).error, 'idempotency_key_required');
  assert.equal(l.record({ idempotency_key: 'k', metric: 'relay_bytes_tx', quantity: 1 }).error, 'tenant_id_required');
  assert.equal(l.entries.length, 0);
});

test('totals filter by metric and occurrence time window', () => {
  const l = ledger();
  l.record({ tenant_id: 't1', idempotency_key: 'a', metric: 'relay_bytes_tx', quantity: 100, occurred_at: Date.UTC(2026, 10, 15) });
  l.record({ tenant_id: 't1', idempotency_key: 'b', metric: 'relay_bytes_tx', quantity: 200, occurred_at: Date.UTC(2026, 11, 2) });
  l.record({ tenant_id: 't1', idempotency_key: 'c', metric: 'relay_bytes_rx', quantity: 300, occurred_at: Date.UTC(2026, 11, 3) });
  const { from, to } = monthWindowUtc(T0);
  assert.equal(from, Date.UTC(2026, 11, 1));
  assert.equal(to, Date.UTC(2027, 0, 1));
  const dec = l.totals('t1', { from, to });
  assert.equal(dec.by_metric.relay_bytes_tx, 200);
  assert.equal(dec.by_metric.relay_bytes_rx, 300);
  assert.equal(dec.total_quantity, 500);
  assert.equal(l.totalFor('t1', 'relay_bytes_tx'), 300);
});

test('soft throttle kicks in at the plan ratio, never disconnects, and suggests direct connect', () => {
  const l = ledger();
  const throttler = new SoftThrottler({ ledger: l, clock: () => T0 });

  l.record({ tenant_id: 't1', idempotency_key: 'k1', metric: 'relay_bytes_tx', quantity: 2 * GiB, now: T0 });
  l.record({ tenant_id: 't1', idempotency_key: 'k2', metric: 'relay_bytes_rx', quantity: 1 * GiB, now: T0 });
  const normal = throttler.evaluate({ tenant_id: 't1', plan: 'free', now: T0 });
  assert.equal(normal.state, 'normal');
  assert.equal(normal.used_bytes, 3 * GiB);
  assert.equal(normal.target_fps_factor, 1);
  assert.equal(normal.disconnect, false);

  // 4 GiB = free 쿼터의 80% 임계값.
  l.record({ tenant_id: 't1', idempotency_key: 'k3', metric: 'relay_bytes_rx', quantity: 1 * GiB, now: T0 });
  const throttled = throttler.evaluate({ tenant_id: 't1', plan: 'free', now: T0 });
  assert.equal(throttled.state, 'soft_throttle');
  assert.equal(throttled.ratio, 0.8);
  assert.equal(throttled.target_fps_factor, 0.5);
  assert.equal(throttled.target_bitrate_factor, 0.5);
  assert.equal(throttled.direct_connect_hint, true);
  assert.equal(throttled.disconnect, false);
  assert.equal(throttled.over_quota, false);

  // 쿼터 초과여도 세션 단절 없이 소프트 스로틀 유지.
  l.record({ tenant_id: 't1', idempotency_key: 'k4', metric: 'relay_bytes_tx', quantity: 2 * GiB, now: T0 });
  const over = throttler.evaluate({ tenant_id: 't1', plan: 'free', now: T0 });
  assert.equal(over.state, 'soft_throttle');
  assert.equal(over.over_quota, true);
  assert.equal(over.disconnect, false);
  assert.equal(over.direct_connect_hint, true);

  // 프로 플랜은 임계 비율이 0.9 라 같은 5 GiB 로는 스로틀되지 않는다.
  const pro = throttler.evaluate({ tenant_id: 't1', plan: 'pro', now: T0 });
  assert.equal(pro.state, 'normal');
  assert.equal(throttler.evaluate({ tenant_id: 't1', plan: 'gold' }).error, 'unknown_plan');
});

test('throttle decision scales the governor profile and preserves plan factors', () => {
  const throttler = new SoftThrottler({ ledger: ledger() });
  const decision = { state: 'soft_throttle', target_fps_factor: 0.5, target_bitrate_factor: 0.5, direct_connect_hint: true };
  const applied = throttler.applyToGovernor({ tier: 'smooth', target_fps: 60 }, decision);
  assert.equal(applied.target_fps, 30);
  assert.equal(applied.throttle.state, 'soft_throttle');
  assert.equal(applied.throttle.disconnect, false);
  assert.equal(applied.throttle.direct_connect_hint, true);
  const floor = throttler.applyToGovernor({ target_fps: 1 }, decision);
  assert.equal(floor.target_fps, 1);
  const normal = throttler.applyToGovernor({ target_fps: 60 }, { state: 'normal' });
  assert.equal(normal.target_fps, 60);
  assert.deepEqual(Object.keys(PLAN_QUOTA), ['free', 'pro', 'team']);
  assert.equal(USAGE_METRIC.RELAY_BYTES_TX, 'relay_bytes_tx');
});

test('SQL migration defines RLS on every tenant table and idempotent usage functions', () => {
  const sql = fs.readFileSync(SQL_PATH, 'utf8');
  const tenantTables = ['tenants', 'nodes', 'leases', 'sessions', 'usage_ledger', 'tenant_quota_policies'];
  for (const table of tenantTables) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`), `${table} table exists`);
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`), `${table} enables RLS`);
    assert.match(sql, new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`), `${table} forces RLS`);
    assert.match(sql, new RegExp(`CREATE POLICY [a-z_]+ ON ${table}`), `${table} has an isolation policy`);
  }
  assert.match(sql, /USING \(tenant_id = NULLIF\(current_setting\('app\.tenant_id', true\), ''\)::uuid\)/);
  assert.match(sql, /CONSTRAINT usage_ledger_tenant_idempotency_key UNIQUE \(tenant_id, idempotency_key\)/);
  assert.match(sql, /ON CONFLICT \(tenant_id, idempotency_key\) DO NOTHING/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION record_usage\(/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION evaluate_soft_throttle\(/);
  assert.match(sql, /hard_session_cut boolean NOT NULL DEFAULT false/);
  assert.match(sql, /SECURITY DEFINER/);
  assert.doesNotMatch(sql, /DROP TABLE/i);
  assert.doesNotMatch(sql, /hard_session_cut boolean NOT NULL DEFAULT true/);
});
