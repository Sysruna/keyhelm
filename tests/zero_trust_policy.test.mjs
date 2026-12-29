import test from 'node:test';
import assert from 'node:assert/strict';

import {
  principalTuple,
  evaluatePolicy,
  PolicyEngine,
  RateLimiter,
  isBusinessHours,
  kstParts,
  MockSpiffeAuthority,
  MockVaultJit,
  MockSessionProxy,
  buildOAuthAuthorizationServerMetadata,
  buildOAuthProtectedResourceMetadata,
  verifyIssuer,
  MCP_OAUTH_SEPS,
  OPA_REGO_DRAFT,
  CEDAR_DRAFT,
  TARGET_ENV,
} from '../src/server/zero_trust_policy.mjs';

// 2026-12-21(월) 10:00 KST = 01:00 UTC
const MON_10_KST = Date.UTC(2026, 11, 21, 1, 0, 0);
// 2026-12-21(월) 20:00 KST = 11:00 UTC
const MON_20_KST = Date.UTC(2026, 11, 21, 11, 0, 0);
// 2026-12-19(토) 10:00 KST = 01:00 UTC
const SAT_10_KST = Date.UTC(2026, 11, 19, 1, 0, 0);

const AGENT = 'spiffe://keyhelm.local/workload/agent-1';

test('dev/test permits a known agent for any tool; missing agent identity is always forbidden', () => {
  const ok = evaluatePolicy(principalTuple({ human_sub: 'human:master', agent_spiffe_id: AGENT, mcp_name: 'remote_click', target_env: 'dev' }), { now: MON_10_KST });
  assert.equal(ok.allowed, true);
  assert.ok(ok.matched.includes('permit-dev-test-agent'));

  const noAgent = evaluatePolicy(principalTuple({ human_sub: 'human:master', agent_spiffe_id: null, mcp_name: 'remote_click', target_env: 'dev' }), { now: MON_10_KST });
  assert.equal(noAgent.allowed, false);
  assert.equal(noAgent.error, 'POLICY_DENIED');
  assert.ok(noAgent.matched.includes('forbid-missing-agent-identity'));
});

test('prod read-only tools are permitted, unknown prod tools default-deny', () => {
  const read = evaluatePolicy(principalTuple({ agent_spiffe_id: AGENT, mcp_name: 'remote_capture', target_env: 'prod' }), { now: MON_20_KST });
  assert.equal(read.allowed, true);
  assert.ok(read.matched.includes('permit-prod-readonly'));

  const unknown = evaluatePolicy(principalTuple({ human_sub: 'human:master', agent_spiffe_id: AGENT, mcp_name: 'made_up_tool', target_env: 'prod' }), { now: MON_10_KST });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.reason, 'default_deny');
});

test('prod destructive calls need both business hours (KST weekday 09-18) and a human principal', () => {
  const inHoursHuman = evaluatePolicy(principalTuple({ human_sub: 'human:master', agent_spiffe_id: AGENT, mcp_name: 'power_action', target_env: 'prod' }), { now: MON_10_KST });
  assert.equal(inHoursHuman.allowed, true);

  const noHuman = evaluatePolicy(principalTuple({ human_sub: null, agent_spiffe_id: AGENT, mcp_name: 'power_action', target_env: 'prod' }), { now: MON_10_KST });
  assert.equal(noHuman.allowed, false);
  assert.equal(noHuman.reason, 'forbidden_by:forbid-prod-destructive-no-human');

  const outside = evaluatePolicy(principalTuple({ human_sub: 'human:master', agent_spiffe_id: AGENT, mcp_name: 'power_action', target_env: 'prod' }), { now: MON_20_KST });
  assert.equal(outside.allowed, false);
  assert.equal(outside.reason, 'forbidden_by:forbid-prod-destructive-outside-window');

  const weekend = evaluatePolicy(principalTuple({ human_sub: 'human:master', agent_spiffe_id: AGENT, mcp_name: 'remote_click', target_env: 'prod' }), { now: SAT_10_KST });
  assert.equal(weekend.allowed, false);
  assert.equal(weekend.reason, 'forbidden_by:forbid-prod-destructive-outside-window');
});

test('time window helpers handle KST conversion, boundaries and overnight windows', () => {
  assert.deepEqual(kstParts(MON_10_KST), { weekday: 1, hour: 10, minute: 0 });
  assert.equal(isBusinessHours({ weekday: 1, hour: 9 }), true);
  assert.equal(isBusinessHours({ weekday: 1, hour: 18 }), false);
  assert.equal(isBusinessHours({ weekday: 0, hour: 10 }), false);
  assert.equal(isBusinessHours({ weekday: 1, hour: 23, startHour: 22, endHour: 6 }), true);
  assert.equal(isBusinessHours({ weekday: 1, hour: 3, startHour: 22, endHour: 6 }), true);
  assert.equal(isBusinessHours({ weekday: 1, hour: 12, startHour: 22, endHour: 6 }), false);
});

test('PolicyEngine enforces a per-agent/tool rate limit on stage-1 header checks', () => {
  const engine = new PolicyEngine({ rateLimiter: new RateLimiter({ windowMs: 1000, maxCalls: 2 }), clock: () => 100_000 });
  const call = () => engine.check({ agent_spiffe_id: AGENT, mcp_name: 'remote_click', target_env: TARGET_ENV.DEV, now: 100_000 });
  assert.equal(call().allowed, true);
  assert.equal(call().remaining, 0);
  const limited = call();
  assert.equal(limited.allowed, false);
  assert.equal(limited.error, 'RATE_LIMITED');
  assert.equal(limited.code, 'RATE_LIMITED');
  assert.ok(limited.retry_after_ms > 0);
  const afterWindow = engine.check({ agent_spiffe_id: AGENT, mcp_name: 'remote_click', target_env: TARGET_ENV.DEV, now: 101_001 });
  assert.equal(afterWindow.allowed, true);
});

test('MockSpiffeAuthority issues 5-minute SVIDs and rejects expired ones', () => {
  const spiffe = new MockSpiffeAuthority({ clock: () => 50_000 });
  const res = spiffe.attest({ workload: 'agent-1', node: 'node-1', now: 50_000 });
  assert.equal(res.ok, true);
  assert.equal(res.svid.spiffe_id, 'spiffe://keyhelm.local/workload/agent-1');
  assert.equal(res.svid.ttl_ms, 300_000);
  assert.equal(res.svid.expires_at, 350_000);
  assert.equal(spiffe.verify(res.svid, 349_999).ok, true);
  assert.equal(spiffe.verify(res.svid, 350_000).error, 'svid_expired');
  assert.equal(spiffe.attest({}).ok, false);
});

test('MockVaultJit never returns plaintext on issue and redeems credentials once within TTL', () => {
  const vault = new MockVaultJit({ clock: () => 10_000 });
  const issued = vault.issue({ role: 'ssh-readonly', target: 'srv-01', ttlSeconds: 60, now: 10_000 });
  assert.equal(issued.ok, true);
  assert.equal(issued.plaintext_exposed, false);
  assert.equal(issued.secret_material, undefined);
  assert.match(issued.inject_ref, /^vault:\/\/jit\//);

  const redeemed = vault.redeem(issued.inject_ref, 10_500);
  assert.equal(redeemed.ok, true);
  assert.equal(redeemed.target, 'srv-01');
  assert.ok(redeemed.secret_material);
  assert.equal(vault.redeem(issued.inject_ref, 10_600).error, 'jit_credential_used');

  const short = vault.issue({ role: 'r', target: 't', ttlSeconds: 1, now: 10_000 });
  assert.equal(vault.redeem(short.inject_ref, 11_001).error, 'jit_credential_expired');
  const revoked = vault.issue({ role: 'r', target: 't', ttlSeconds: 60, now: 10_000 });
  vault.revoke(revoked.lease_id);
  assert.equal(vault.redeem(revoked.inject_ref, 10_100).error, 'jit_credential_revoked');
  assert.equal(vault.list().length, 3);
});

test('MockSessionProxy exposes no target private addresses or routes to the client', () => {
  const proxy = new MockSessionProxy({ clock: () => 1_000 });
  const opened = proxy.open({ principal: 'agent-1', target_id: 'srv-01', ttlMs: 60_000, now: 1_000 });
  assert.equal(opened.ok, true);
  assert.equal(opened.session.private_address_exposed, false);
  assert.deepEqual(opened.session.exposed_target_addresses, []);
  assert.deepEqual(opened.session.exposed_routes, []);
  assert.equal(proxy.open({}).ok, false);
  assert.equal(proxy.close(opened.session.proxy_session_id).ok, true);
  assert.equal(proxy.list().length, 0);
});

test('OAuth metadata advertises CIMD, deprecated DCR, SEP compliance and issuer validation', () => {
  const meta = buildOAuthAuthorizationServerMetadata({ issuer: 'https://issuer.example' });
  assert.equal(meta.client_id_metadata_document_supported, true);
  assert.equal(meta.dynamic_client_registration, 'deprecated');
  assert.equal(meta.scope_accumulation, 'step_up');
  assert.equal(meta.issuer_validation_required, true);
  assert.equal(meta.refresh_token_rotation, true);
  assert.deepEqual(meta.sep_compliance, MCP_OAUTH_SEPS);
  assert.equal(MCP_OAUTH_SEPS.issuerValidation, 'SEP-2468');
  assert.equal(MCP_OAUTH_SEPS.cimdClientIdMetadataDocuments, 'SEP-837');

  const pr = buildOAuthProtectedResourceMetadata({ resource: 'https://keyhelm.example/mcp', issuer: 'https://issuer.example' });
  assert.equal(pr.resource, 'https://keyhelm.example/mcp');
  assert.deepEqual(pr.authorization_servers, ['https://issuer.example']);
  assert.ok(pr.metadata_locations.includes('/.well-known/oauth-protected-resource'));

  assert.equal(verifyIssuer({ metadataIssuer: 'https://issuer.example', tokenIss: 'https://issuer.example' }).ok, true);
  assert.equal(verifyIssuer({ metadataIssuer: 'https://issuer.example', tokenIss: 'https://evil.example' }).error, 'issuer_mismatch');
});

test('policy DSL drafts carry permit and forbid rules', () => {
  assert.match(OPA_REGO_DRAFT, /default allow := false/);
  assert.match(OPA_REGO_DRAFT, /package keyhelm\.authz/);
  assert.match(CEDAR_DRAFT, /permit \(principal/);
  assert.match(CEDAR_DRAFT, /forbid \(principal/);
});
