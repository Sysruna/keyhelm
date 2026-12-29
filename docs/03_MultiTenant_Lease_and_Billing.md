# 03. 다중 사용자, 동시 접속(Lease 락) 및 유료화 아키텍처

## 1. 다중 접속 역할 모델 (RBAC & Session Roles)

하나의 타깃 노드 세션에 여러 사용자와 자동화 에이전트가 동시에 접속할 수 있으며, 입력 충돌을 방지하기 위해 역할을 분리한다.

- **Controller (제어자, 기본 1명/1에이전트)**: 키보드·마우스·클립보드·파일 전송 및 하드웨어 모드 제어권 독점.
- **Viewer (관전자, 다중 허용)**: 실시간 화면·오디오 수신 전용. 입력 패킷은 브로커 단계에서 즉시 차단.
- **Agent (자동화 에이전트)**: 기본은 `Observer`(관전/텔레메트리 분석) 상태이며, 작업 수행 시 명시적으로 `Lease`를 획득해 제어권을 행사.

---

## 2. 제어권 임대(Lease) 및 인계(Takeover) 상태머신

```text
[IDLE] --(Acquire Lease + Fencing Token)--> [LOCKED_BY_CONTROLLER]
                                                      │
        +---------------------------------------------+---------------------------------------------+
        │ (Heartbeat 만료 / TTL)                       │ (Admin/Human 개입)                          │ (정상 해제)
        v                                             v                                             v
[AUTO_REVOKE + releaseAllInputs()]            [TAKEOVER_HANDOFF + releaseAllInputs()]       [RELEASED + releaseAllInputs()]
        │                                             │                                             │
        +---------------------------------------------+---------------------------------------------+
                                                      v
                                                   [IDLE]
```

- **임대 만료(TTL)**: 제어자는 3초마다 하트비트를 전송하며, 10초간 응답이 없으면 브로커가 락을 자동 회수하고 `releaseAllInputs()`를 실행한다.
- **단조 증가 Fencing Token**: 모든 Lease 발급 시 단조 증가 토큰을 부여해, 지연 도착한 구 제어자의 입력 패킷을 노드 단에서 즉시 폐기한다.
- **우선순위 개입(Takeover)**: 관리자 또는 사람이 자동화 에이전트 작업에 개입할 경우 즉시 제어권을 회수할 수 있으며, 일반 사용자 간에는 카운트다운 인계 요청을 표시한다.
- **입력 직렬화**: 다중 소스 입력은 브로커에서 시퀀스 번호(`seq_no`) 기준으로 직렬화해 키 꼬임을 방지한다.

---

## 3. 멀티테넌트 및 과금용 핵심 DB 스키마 (PostgreSQL / Supabase)

```sql
-- 1. 조직(테넌트) 및 구독 플랜
CREATE TABLE tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  plan_tier TEXT NOT NULL DEFAULT 'free', -- 'free', 'pro', 'team', 'enterprise'
  max_concurrent_sessions INT NOT NULL DEFAULT 1,
  max_viewers_per_session INT NOT NULL DEFAULT 1,
  monthly_relay_quota_mb BIGINT NOT NULL DEFAULT 5120,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 2. 타깃 노드 등록 및 능력치
CREATE TABLE target_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  adapter_family TEXT NOT NULL, -- 'terminal', 'desktop', 'external_bridge'
  capabilities JSONB NOT NULL DEFAULT '{}',
  is_online BOOLEAN DEFAULT false,
  last_seen_at TIMESTAMPTZ
);

-- 3. 활성 세션 및 제어권 락(Lease)
CREATE TABLE sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id),
  node_id UUID REFERENCES target_nodes(id),
  controller_actor_id TEXT,
  fencing_token BIGINT NOT NULL DEFAULT 0,
  lease_expires_at TIMESTAMPTZ,
  connection_mode TEXT NOT NULL, -- 'direct', 'relay'
  started_at TIMESTAMPTZ DEFAULT now(),
  ended_at TIMESTAMPTZ
);

-- 4. 릴레이 사용량 미터링 원장 (멱등성 키로 중복 과금 방지)
CREATE TABLE usage_ledger (
  id BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  tenant_id UUID REFERENCES tenants(id),
  session_id UUID REFERENCES sessions(id),
  relay_bytes_tx BIGINT NOT NULL DEFAULT 0,
  relay_bytes_rx BIGINT NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ DEFAULT now()
);
```

- **테넌트 격리**: PostgreSQL `FORCE ROW LEVEL SECURITY`를 적용해 테넌트 간 노드·세션·감사 로그 접근을 차단한다.

---

## 4. 무료/유료 티어링 및 소프트 스로틀 정책

| 항목 | Free (개인·로컬) | Pro (파워유저) | Team / Enterprise |
| --- | --- | --- | --- |
| 로컬/VPN 직결 | 무제한 | 무제한 | 무제한 |
| 월간 외부 릴레이 | 5 GB (기본 할당) | 100 GB + 초과 팩 | 풀 공유 쿼터 / 전용 릴레이 |
| 동시 세션 / 관전 | 1 세션 / 1 관전 | 5 세션 / 5 관전 | 플랜별 확장 / 무제한 관전 |
| 고급 기능 | 기본 듀얼 모드 | 무손실 우선, 파일/클립보드 | RBAC, SSO, 감사 로그, 에이전트 정책 |

- **소프트 스로틀 정책**: 무료/하위 플랜의 외부 릴레이 쿼터가 소진되어도 세션을 강제 종료하지 않고, 직결 모드 우선 유도 + 릴레이 대역폭 제한(Tier 2~3 자동 하향)으로 사용자 이탈과 마찰을 최소화한다.
