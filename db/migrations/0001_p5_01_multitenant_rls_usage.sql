-- P5-01: PostgreSQL RLS 스키마 · usage_ledger 멱등성 미터링 · Free/Pro/Team 쿼터·소프트 스로틀
-- 설계서 03_MultiTenant_Lease_and_Billing.md 및 05 갭 분석 #15.
-- 대상: PostgreSQL 15+. 적용은 각 환경의 마이그레이션 러너가 이 파일을 1회 실행한다.
BEGIN;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- 테넌트(고객 조직). 마스터/서비스 롤만 생성·삭제한다.
CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 노드 소유 관계 — 모든 데이터 평면 객체는 tenant_id 로 격리한다.
CREATE TABLE IF NOT EXISTS nodes (
  id text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  adapter_family text NOT NULL CHECK (adapter_family IN ('terminal', 'desktop', 'external_bridge')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 활성/종료 리스 기록(감사와 쿼터 계산용). 상태머신의 현재 리스는 메모리/워커가 갖는다.
CREATE TABLE IF NOT EXISTS leases (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  node_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('controller', 'agent')),
  fencing_token bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('GRANTED', 'ACTIVE', 'GRACE', 'EXPIRED', 'RELEASED', 'REVOKED')),
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (tenant_id, node_id, fencing_token)
);

-- 세션(원격 연결) 기록 — 릴레이 바이트 미터링의 기준이다.
CREATE TABLE IF NOT EXISTS sessions (
  id text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  node_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

-- 멱등성 미터링 원장 — (tenant_id, idempotency_key) 유니크가 재전송 중복 집계를 막는다.
CREATE TABLE IF NOT EXISTS usage_ledger (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) > 0),
  metric text NOT NULL CHECK (metric IN ('relay_bytes_tx', 'relay_bytes_rx', 'session_seconds', 'snapshot_count')),
  quantity bigint NOT NULL CHECK (quantity >= 0),
  session_id text,
  node_id text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT usage_ledger_tenant_idempotency_key UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS usage_ledger_tenant_metric_time_idx
  ON usage_ledger (tenant_id, metric, occurred_at);

-- 플랜별 쿼터·소프트 스로틀 정책. 쿼터 초과 시에도 세션을 끊지 않는다(hard_session_cut=false).
CREATE TABLE IF NOT EXISTS tenant_quota_policies (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  plan text NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  monthly_relay_bytes bigint NOT NULL CHECK (monthly_relay_bytes > 0),
  soft_throttle_ratio numeric(4,3) NOT NULL DEFAULT 0.800 CHECK (soft_throttle_ratio > 0 AND soft_throttle_ratio <= 1),
  throttle_fps_factor numeric(4,3) NOT NULL DEFAULT 0.500 CHECK (throttle_fps_factor > 0 AND throttle_fps_factor <= 1),
  throttle_bitrate_factor numeric(4,3) NOT NULL DEFAULT 0.500 CHECK (throttle_bitrate_factor > 0 AND throttle_bitrate_factor <= 1),
  hard_session_cut boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Row Level Security — 모든 테넌트 테이블에 ENABLE + FORCE + 격리 정책
-- 세션 변수 app.tenant_id 가 없으면 NULL 비교로 어떤 행도 보이지 않는다(default deny).
-- ---------------------------------------------------------------------------
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE nodes FORCE ROW LEVEL SECURITY;
ALTER TABLE leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE leases FORCE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE usage_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_ledger FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_quota_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_quota_policies FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenants_self_isolation ON tenants;
CREATE POLICY tenants_self_isolation ON tenants
  USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS nodes_tenant_isolation ON nodes;
CREATE POLICY nodes_tenant_isolation ON nodes
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS leases_tenant_isolation ON leases;
CREATE POLICY leases_tenant_isolation ON leases
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS sessions_tenant_isolation ON sessions;
CREATE POLICY sessions_tenant_isolation ON sessions
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS usage_ledger_tenant_isolation ON usage_ledger;
CREATE POLICY usage_ledger_tenant_isolation ON usage_ledger
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_quota_policies_isolation ON tenant_quota_policies;
CREATE POLICY tenant_quota_policies_isolation ON tenant_quota_policies
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- ---------------------------------------------------------------------------
-- 멱등성 미터링 함수 — 같은 (tenant_id, idempotency_key) 재전송은 중복 집계하지 않는다.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_usage(
  p_tenant_id uuid,
  p_idempotency_key text,
  p_metric text,
  p_quantity bigint,
  p_session_id text DEFAULT NULL,
  p_node_id text DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT now()
) RETURNS TABLE (inserted boolean, ledger_id bigint, metric_total bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id bigint;
  v_inserted boolean := false;
  v_total bigint;
BEGIN
  IF p_quantity IS NULL OR p_quantity < 0 THEN
    RAISE EXCEPTION 'invalid_quantity' USING ERRCODE = '22003';
  END IF;
  INSERT INTO usage_ledger (tenant_id, idempotency_key, metric, quantity, session_id, node_id, occurred_at)
  VALUES (p_tenant_id, p_idempotency_key, p_metric, p_quantity, p_session_id, p_node_id, COALESCE(p_occurred_at, now()))
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NOT NULL THEN
    v_inserted := true;
  ELSE
    SELECT id INTO v_id FROM usage_ledger
      WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  END IF;

  SELECT COALESCE(SUM(quantity), 0) INTO v_total
    FROM usage_ledger WHERE tenant_id = p_tenant_id AND metric = p_metric;

  RETURN QUERY SELECT v_inserted, v_id, v_total;
END;
$$;

-- 기간별 사용량 요약.
CREATE OR REPLACE FUNCTION usage_summary(
  p_tenant_id uuid,
  p_from timestamptz,
  p_to timestamptz
) RETURNS TABLE (metric text, quantity bigint)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT metric, COALESCE(SUM(quantity), 0)::bigint
    FROM usage_ledger
   WHERE tenant_id = p_tenant_id AND occurred_at >= p_from AND occurred_at < p_to
   GROUP BY metric;
$$;

-- 소프트 스로틀 판정 — 쿼터를 넘어도 세션을 끊지 않고 fps/비트레이트만 낮춘다.
CREATE OR REPLACE FUNCTION evaluate_soft_throttle(
  p_tenant_id uuid,
  p_now timestamptz DEFAULT now()
) RETURNS TABLE (
  plan text,
  used_bytes bigint,
  quota_bytes bigint,
  usage_ratio numeric,
  throttle_state text,
  target_fps_factor numeric,
  target_bitrate_factor numeric,
  direct_connect_hint boolean,
  disconnect boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_policy tenant_quota_policies%ROWTYPE;
  v_from timestamptz := date_trunc('month', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_used bigint;
  v_ratio numeric;
BEGIN
  SELECT * INTO v_policy FROM tenant_quota_policies WHERE tenant_id = p_tenant_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'free'::text, 0::bigint, 5368709120::bigint, 0::numeric,
      'normal'::text, 1.000::numeric, 1.000::numeric, true, false;
    RETURN;
  END IF;

  SELECT COALESCE(SUM(quantity), 0) INTO v_used
    FROM usage_ledger
   WHERE tenant_id = p_tenant_id
     AND metric IN ('relay_bytes_tx', 'relay_bytes_rx')
     AND occurred_at >= v_from AND occurred_at < p_now;

  v_ratio := v_used::numeric / GREATEST(v_policy.monthly_relay_bytes, 1);

  IF v_ratio >= v_policy.soft_throttle_ratio THEN
    RETURN QUERY SELECT v_policy.plan, v_used, v_policy.monthly_relay_bytes, v_ratio,
      'soft_throttle'::text, v_policy.throttle_fps_factor, v_policy.throttle_bitrate_factor, true, false;
  ELSE
    RETURN QUERY SELECT v_policy.plan, v_used, v_policy.monthly_relay_bytes, v_ratio,
      'normal'::text, 1.000::numeric, 1.000::numeric, true, false;
  END IF;
END;
$$;

INSERT INTO schema_migrations (version) VALUES ('0001_p5_01_multitenant_rls_usage') ON CONFLICT (version) DO NOTHING;

COMMIT;
