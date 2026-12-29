// 제로트러스트 정책 입력 스키마 — Dual-Principal ABAC + OPA/Cedar DSL 초안 + SPIFFE/Vault/Boundary 목 (P6-06)
// 설계서 05 §1.7: 모든 AI 호출은 (Human OIDC Subject, Agent SPIFFE ID, Mcp-Name, Target Env, Time Window)
// 조합으로 게이트웨이에서 최종 인가한다. 내부 워크로드는 SPIFFE/SPIRE 단명 SVID(5분 TTL)·mTLS,
// 타깃 자격증명은 Vault JIT(평문 미노출), 단말에는 Boundary 패턴 세션 프록시로만 접근한다.

export const TARGET_ENV = Object.freeze({ DEV: 'dev', TEST: 'test', PROD: 'prod' });

// Dual-Principal ABAC 입력 튜플.
export function principalTuple({
  human_sub = null,
  agent_spiffe_id = null,
  mcp_name = null,
  target_env = TARGET_ENV.DEV,
  time_window = null,
  role = null,
} = {}) {
  return {
    human_sub: human_sub || null,
    agent_spiffe_id: agent_spiffe_id || null,
    mcp_name: mcp_name || null,
    target_env: target_env || TARGET_ENV.DEV,
    time_window,
    role: role || null,
  };
}

// 정책 DSL 초안 — OPA Rego / Cedar 로 옮길 원형. 평가기는 아래 DEFAULT_POLICIES 를 쓴다.
export const OPA_REGO_DRAFT = `package keyhelm.authz

default allow := false

# 하위 환경(dev/test)은 등록된 에이전트에게 허용
allow if {
  input.target_env in {"dev", "test"}
  input.agent_spiffe_id != ""
  input.mcp_name != ""
}

# 운영(prod) 읽기 전용은 허용
allow if {
  input.target_env == "prod"
  input.mcp_name in {"remote_capture", "capture_frame", "server_discover", "tools_list", "panic_release_all"}
}

# 운영(prod) 파괴적·입력 조작은 업무시간(KST 09:00-18:00 평일) + 인간 승인 주체가 있을 때만
allow if {
  input.target_env == "prod"
  input.human_sub != ""
  time_window_ok(input.time_window)
}
`;

export const CEDAR_DRAFT = `// KeyHelm Dual-Principal ABAC (Cedar 초안)
permit (principal, action, resource)
when { context.target_env in ["dev", "test"] && context.agent_spiffe_id != "" };

permit (principal, action == "remote_capture", resource)
when { context.target_env == "prod" };

forbid (principal, action, resource)
when { context.target_env == "prod" && !context.time_window.in_business_hours };
`;

export const READ_ONLY_PROD_TOOLS = Object.freeze([
  'server/discover', 'tools/list', 'remote_capture', 'capture_frame', 'panic_release_all', 'session_status',
]);
export const AGENT_INPUT_TOOLS = Object.freeze([
  'remote_click', 'remote_move', 'remote_type', 'remote_key', 'power_action', 'oob_power_reset', 'mount_virtual_media', 'remote_connect', 'remote_disconnect',
]);

// 정책 규칙 — 순서대로 permit/forbid 를 적용하고 forbid 가 하나라도 맞으면 최종 거부다.
export const DEFAULT_POLICIES = Object.freeze([
  {
    id: 'permit-dev-test-agent',
    effect: 'permit',
    when: { target_env: ['dev', 'test'], agent_spiffe_required: true, mcp_name: ['*'] },
  },
  {
    id: 'permit-prod-readonly',
    effect: 'permit',
    when: { target_env: ['prod'], mcp_name: [...READ_ONLY_PROD_TOOLS] },
  },
  {
    id: 'permit-prod-destructive-business-hours',
    effect: 'permit',
    when: { target_env: ['prod'], mcp_name: [...AGENT_INPUT_TOOLS], human_sub_required: true, in_business_hours: true },
  },
  {
    id: 'forbid-prod-destructive-outside-window',
    effect: 'forbid',
    when: {
      target_env: ['prod'],
      mcp_name: [...AGENT_INPUT_TOOLS],
      outside_business_hours: true,
    },
  },
  {
    id: 'forbid-prod-destructive-no-human',
    effect: 'forbid',
    when: {
      target_env: ['prod'],
      mcp_name: [...AGENT_INPUT_TOOLS],
      human_sub_missing: true,
    },
  },
  {
    id: 'forbid-missing-agent-identity',
    effect: 'forbid',
    when: { agent_spiffe_missing: true },
  },
]);

// Time Window 판정 — 기본은 Asia/Seoul(UTC+9), 평일 09:00~18:00.
export function isBusinessHours({ hour, weekday, startHour = 9, endHour = 18, weekdays = [1, 2, 3, 4, 5] } = {}) {
  if (!Number.isInteger(hour) || !Number.isInteger(weekday)) return false;
  if (!weekdays.includes(weekday)) return false;
  if (startHour <= endHour) return hour >= startHour && hour < endHour;
  // 자정을 넘는 창(예: 22:00~06:00)
  return hour >= startHour || hour < endHour;
}

export function kstParts(nowMs = Date.now(), utcOffsetMinutes = 540) {
  const d = new Date(nowMs + utcOffsetMinutes * 60_000);
  return { weekday: d.getUTCDay(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

function matchCondition(rule, tuple, nowMs, utcOffsetMinutes) {
  return matchPositive(rule.when || {}, tuple, nowMs, utcOffsetMinutes);
}

function matchPositive(c, tuple, nowMs, utcOffsetMinutes) {
  if (c.target_env && !c.target_env.includes(tuple.target_env)) return false;
  if (c.mcp_name) {
    const ok = c.mcp_name.includes('*') || c.mcp_name.includes(tuple.mcp_name);
    if (!ok) return false;
  }
  if (c.human_sub && !c.human_sub.includes(tuple.human_sub)) return false;
  if (c.human_sub_prefix && !(tuple.human_sub || '').startsWith(c.human_sub_prefix)) return false;
  if (c.agent_spiffe_prefix && !(tuple.agent_spiffe_id || '').startsWith(c.agent_spiffe_prefix)) return false;
  if (c.agent_spiffe_required && !tuple.agent_spiffe_id) return false;
  if (c.agent_spiffe_missing && tuple.agent_spiffe_id) return false;
  if (c.human_sub_required && !tuple.human_sub) return false;
  if (c.human_sub_missing && tuple.human_sub) return false;
  if (c.role && c.role !== tuple.role) return false;
  if (c.outside_business_hours) {
    const parts = kstParts(nowMs, utcOffsetMinutes);
    if (isBusinessHours(parts)) return false;
  }
  if (c.in_business_hours) {
    const parts = kstParts(nowMs, utcOffsetMinutes);
    if (!isBusinessHours(parts)) return false;
  }
  if (c.time_window) {
    const parts = kstParts(nowMs, utcOffsetMinutes);
    if (!isBusinessHours({ ...parts, ...c.time_window })) return false;
  }
  return true;
}

// Dual-Principal ABAC 정책 평가. 기본은 거부(default deny)다.
export function evaluatePolicy(tuple, { policies = DEFAULT_POLICIES, now = Date.now(), utcOffsetMinutes = 540 } = {}) {
  const matched = [];
  let permitted = false;
  for (const rule of policies) {
    if (!matchCondition(rule, tuple, now, utcOffsetMinutes)) continue;
    matched.push(rule.id);
    if (rule.effect === 'forbid') {
      return { allowed: false, code: 'POLICY_DENIED', error: 'POLICY_DENIED', reason: `forbidden_by:${rule.id}`, matched };
    }
    if (rule.effect === 'permit') permitted = true;
  }
  if (!permitted) {
    return { allowed: false, code: 'POLICY_DENIED', error: 'POLICY_DENIED', reason: 'default_deny', matched };
  }
  return { allowed: true, code: 'allowed', matched };
}

// 호출 빈도 제한 — 헤더(Mcp-Name)만으로 게이트웨이 앞단에서 제한한다(SEP-2243).
export class RateLimiter {
  constructor({ windowMs = 60_000, maxCalls = 120 } = {}) {
    this.windowMs = windowMs;
    this.maxCalls = maxCalls;
    this.hits = new Map();
  }

  check(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const arr = (this.hits.get(key) || []).filter((t) => t > cutoff);
    if (arr.length >= this.maxCalls) {
      this.hits.set(key, arr);
      return { allowed: false, error: 'RATE_LIMITED', remaining: 0, retry_after_ms: Math.max(1, arr[0] + this.windowMs - now) };
    }
    arr.push(now);
    this.hits.set(key, arr);
    return { allowed: true, remaining: this.maxCalls - arr.length };
  }

  reset() {
    this.hits.clear();
  }
}

export class PolicyEngine {
  constructor({ policies = DEFAULT_POLICIES, rateLimiter = new RateLimiter(), utcOffsetMinutes = 540, clock = () => Date.now() } = {}) {
    this.policies = policies;
    this.rateLimiter = rateLimiter;
    this.utcOffsetMinutes = utcOffsetMinutes;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
  }

  // 1단계: 헤더 라우팅 및 정책 검사 — ABAC + Rate Limit.
  check({ human_sub = null, agent_spiffe_id = null, mcp_name = null, target_env = TARGET_ENV.DEV, role = null, now = null } = {}) {
    const t = typeof now === 'number' ? now : this.clock();
    const tuple = principalTuple({ human_sub, agent_spiffe_id, mcp_name, target_env, role });
    const verdict = evaluatePolicy(tuple, { policies: this.policies, now: t, utcOffsetMinutes: this.utcOffsetMinutes });
    if (!verdict.allowed) return verdict;
    const key = `${agent_spiffe_id || 'anonymous'}|${mcp_name || 'unknown'}`;
    const rate = this.rateLimiter.check(key, t);
    if (!rate.allowed) return { ...rate, code: 'RATE_LIMITED', matched: verdict.matched };
    return { ...verdict, remaining: rate.remaining };
  }
}

// SPIFFE/SPIRE 목 — 워크로드 증명 후 5분 TTL 단명 SVID 발급·검증.
export class MockSpiffeAuthority {
  constructor({ trustDomain = 'keyhelm.local', ttlMs = 5 * 60_000, clock = () => Date.now() } = {}) {
    this.trustDomain = trustDomain;
    this.ttlMs = ttlMs;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.seq = 0;
  }

  attest({ workload, node = null, now = null } = {}) {
    if (!workload || typeof workload !== 'string') return { ok: false, error: 'workload_required' };
    const t = typeof now === 'number' ? now : this.clock();
    this.seq += 1;
    const spiffeId = `spiffe://${this.trustDomain}/workload/${workload}`;
    return {
      ok: true,
      svid: {
        spiffe_id: spiffeId,
        cert_serial: `svid-${this.seq}`,
        jwt_svid: `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: spiffeId, node, iat: t, exp: t + this.ttlMs })).toString('base64url')}.sig`,
        trust_domain: this.trustDomain,
        node,
        issued_at: t,
        expires_at: t + this.ttlMs,
        ttl_ms: this.ttlMs,
      },
    };
  }

  verify(svid, now = null) {
    if (!svid || !svid.spiffe_id) return { ok: false, error: 'invalid_svid' };
    const t = typeof now === 'number' ? now : this.clock();
    if (t >= svid.expires_at) return { ok: false, error: 'svid_expired', expires_at: svid.expires_at };
    return { ok: true, spiffe_id: svid.spiffe_id, remaining_ms: svid.expires_at - t };
  }
}

// HashiCorp Vault JIT 자격증명 중계 목 — 발급 시 평문 비밀을 돌려주지 않고, 워커가 세션에 주입할 때만 1회 사용.
export class MockVaultJit {
  constructor({ clock = () => Date.now(), defaultTtlSeconds = 300 } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.defaultTtlSeconds = defaultTtlSeconds;
    this.credentials = new Map();
    this.seq = 0;
  }

  issue({ role, target, ttlSeconds = null, now = null } = {}) {
    if (!role || !target) return { ok: false, error: 'role_and_target_required' };
    const t = typeof now === 'number' ? now : this.clock();
    const ttl = Number(ttlSeconds) > 0 ? Number(ttlSeconds) : this.defaultTtlSeconds;
    this.seq += 1;
    const leaseId = `jit_${this.seq}`;
    const injectRef = `vault://jit/${role}/${target}/${leaseId}`;
    this.credentials.set(injectRef, {
      lease_id: leaseId,
      role,
      target,
      ttl_seconds: ttl,
      expires_at: t + ttl * 1000,
      used: false,
      revoked: false,
      material: `redacted-${leaseId}`,
    });
    return {
      ok: true,
      lease_id: leaseId,
      inject_ref: injectRef,
      credential_type: 'ssh_certificate',
      ttl_seconds: ttl,
      expires_at: t + ttl * 1000,
      plaintext_exposed: false,
    };
  }

  // 워커가 세션에 주입할 때만 호출 — 1회용, 만료·폐기 검증.
  redeem(injectRef, now = null) {
    const c = this.credentials.get(injectRef);
    if (!c) return { ok: false, error: 'unknown_jit_credential' };
    if (c.revoked) return { ok: false, error: 'jit_credential_revoked' };
    const t = typeof now === 'number' ? now : this.clock();
    if (t >= c.expires_at) return { ok: false, error: 'jit_credential_expired' };
    if (c.used) return { ok: false, error: 'jit_credential_used' };
    c.used = true;
    return { ok: true, target: c.target, role: c.role, secret_material: c.material, expires_at: c.expires_at };
  }

  revoke(leaseId) {
    for (const c of this.credentials.values()) {
      if (c.lease_id === leaseId) { c.revoked = true; return { ok: true, revoked: leaseId }; }
    }
    return { ok: false, error: 'lease_not_found' };
  }

  list() {
    return Array.from(this.credentials.values()).map((c) => ({
      lease_id: c.lease_id, role: c.role, target: c.target, expires_at: c.expires_at, used: c.used, revoked: c.revoked,
    }));
  }
}

// HashiCorp Boundary 패턴 세션 프록시 목 — 타깃 사설 IP·경로를 단말에 노출하지 않는다.
export class MockSessionProxy {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.sessions = new Map();
    this.seq = 0;
  }

  open({ principal, target_id, ttlMs = 300_000, now = null } = {}) {
    if (!principal || !target_id) return { ok: false, error: 'principal_and_target_required' };
    const t = typeof now === 'number' ? now : this.clock();
    this.seq += 1;
    const id = `proxy_${this.seq}`;
    const session = {
      proxy_session_id: id,
      principal,
      target_id,
      opened_at: t,
      expires_at: t + ttlMs,
      exposed_routes: [],
      exposed_target_addresses: [],
      private_address_exposed: false,
    };
    this.sessions.set(id, session);
    return { ok: true, session: { ...session } };
  }

  close(proxySessionId) {
    if (!this.sessions.has(proxySessionId)) return { ok: false, error: 'unknown_proxy_session' };
    this.sessions.delete(proxySessionId);
    return { ok: true, closed: proxySessionId };
  }

  list() {
    return Array.from(this.sessions.values()).map((s) => ({ ...s }));
  }
}

// OAuth 2.1 / MCP OAuth 강화 SEP 메타데이터 스텁 (SEP-2468/2352/2350/2207/2351/837).
export const MCP_OAUTH_SEPS = Object.freeze({
  issuerValidation: 'SEP-2468',
  clientCredentialBinding: 'SEP-2352',
  stepUpScopeAccumulation: 'SEP-2350',
  refreshTokenStandardization: 'SEP-2207',
  wellKnownMetadataLocations: 'SEP-2351',
  cimdClientIdMetadataDocuments: 'SEP-837',
});

export function buildOAuthProtectedResourceMetadata({ resource = 'https://keyhelm.example/mcp', issuer = 'https://keyhelm.example', scopes = ['mcp:tools.read', 'mcp:tools.call', 'mcp:admin'] } = {}) {
  return {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [...scopes],
    metadata_locations: ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server'],
  };
}

export function buildOAuthAuthorizationServerMetadata({ issuer = 'https://keyhelm.example', resource = 'https://keyhelm.example/mcp' } = {}) {
  return {
    issuer,
    resource,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    scopes_supported: ['mcp:tools.read', 'mcp:tools.call', 'mcp:admin'],
    client_id_metadata_document_supported: true,
    dynamic_client_registration: 'deprecated',
    client_credentials_server_binding: 'pre_registered',
    scope_accumulation: 'step_up',
    issuer_validation_required: true,
    refresh_token_rotation: true,
    sep_compliance: MCP_OAUTH_SEPS,
  };
}

// SEP-2468: 토큰의 iss 가 메타데이터의 issuer 와 정확히 같아야 한다.
export function verifyIssuer({ metadataIssuer, tokenIss } = {}) {
  if (!metadataIssuer || !tokenIss) return { ok: false, error: 'issuer_required' };
  if (metadataIssuer !== tokenIss) return { ok: false, error: 'issuer_mismatch', metadataIssuer, tokenIss };
  return { ok: true, issuer: metadataIssuer };
}
