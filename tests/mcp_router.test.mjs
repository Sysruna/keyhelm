import test from 'node:test';
import assert from 'node:assert/strict';

import { createBroker } from '../src/server/broker.mjs';
import { McpRouter, MCP_PROTOCOL_VERSION, MCP_ERROR, TOOL_PACKS } from '../src/server/mcp_router.mjs';
import { peekRequestState } from '../src/server/mrtr_approval.mjs';
import { RateLimiter, PolicyEngine } from '../src/server/zero_trust_policy.mjs';

const AGENT = 'spiffe://keyhelm.local/workload/agent-1';

async function withBroker(fn) {
  const broker = createBroker({ port: 0 });
  const addr = await broker.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await fn({ broker, base });
  } finally {
    await broker.close();
  }
}

function headers(method, name = null, extra = {}) {
  const h = {
    'Content-Type': 'application/json',
    'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    'Mcp-Method': method,
  };
  if (name) h['Mcp-Name'] = name;
  return { ...h, ...extra };
}

function meta(over = {}) {
  return {
    human_sub: 'human:master',
    agent_spiffe_id: AGENT,
    target_env: 'dev',
    profile: 'agent',
    trace_id: 'tr-mcp-1',
    ...over,
  };
}

async function mcp(base, method, name, params = {}, metaOver = {}, extraHeaders = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: headers(method, name, extraHeaders),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params, _meta: meta(metaOver) }),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

function sc(body) {
  return body.result?.structuredContent;
}

test('stateless header contract rejects missing/wrong protocol version, session id, mismatched method/name', async () => {
  await withBroker(async ({ base }) => {
    const noVersion = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Method': 'server/discover' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
    });
    assert.equal(noVersion.status, 400);
    const nvBody = await noVersion.json();
    assert.equal(nvBody.error.data.error, MCP_ERROR.UNSUPPORTED_PROTOCOL_VERSION);

    const oldVersion = await mcp(base, 'server/discover', null, {}, {}, { 'MCP-Protocol-Version': '2025-11-25' });
    assert.equal(oldVersion.status, 400);
    assert.equal(oldVersion.body.error.data.error, MCP_ERROR.UNSUPPORTED_PROTOCOL_VERSION);

    const withSession = await mcp(base, 'server/discover', null, {}, {}, { 'Mcp-Session-Id': 'sticky-123' });
    assert.equal(withSession.status, 400);
    assert.equal(withSession.body.error.data.error, MCP_ERROR.STATELESS_SESSION_ID_NOT_ACCEPTED);
    assert.equal(withSession.headers.get('mcp-session-id'), null);

    const mismatch = await mcp(base, 'server/discover', null, {}, {}, {});
    assert.equal(mismatch.body.result.protocolVersion, MCP_PROTOCOL_VERSION);

    const wrongBodyMethod = await fetch(`${base}/mcp`, {
      method: 'POST', headers: headers('server/discover'),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(wrongBodyMethod.status, 400);
    assert.equal((await wrongBodyMethod.json()).error.data.error, MCP_ERROR.MCP_METHOD_MISMATCH);

    const noName = await fetch(`${base}/mcp`, {
      method: 'POST', headers: headers('tools/call'),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remote_connect', arguments: {} } }),
    });
    assert.equal(noName.status, 400);
    assert.equal((await noName.json()).error.data.error, MCP_ERROR.MISSING_MCP_NAME);

    const nameMismatch = await fetch(`${base}/mcp`, {
      method: 'POST', headers: headers('tools/call', 'remote_connect'),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remote_click', arguments: {} } }),
    });
    assert.equal(nameMismatch.status, 400);
    assert.equal((await nameMismatch.json()).error.data.error, MCP_ERROR.MCP_NAME_MISMATCH);
  });
});

test('server/discover advertises 2026-07-28 capabilities, tool packs and no session handshake', async () => {
  await withBroker(async ({ base }) => {
    const { status, body } = await mcp(base, 'server/discover');
    assert.equal(status, 200);
    const r = body.result;
    assert.equal(r.protocolVersion, '2026-07-28');
    assert.equal(r.stateless, true);
    assert.equal(r.sessionHandshake, 'none');
    assert.ok(r.capabilities.tools);
    assert.equal(r.capabilities.tasks.extension, 'io.modelcontextprotocol/tasks');
    assert.equal(r.capabilities.subscriptions.listen, true);
    assert.equal(r.capabilities.elicitation.mrtr, true);
    assert.deepEqual(Object.keys(r.toolPacks).sort(), ['admin', 'agent', 'viewer']);
    assert.equal(r.auth.cimd, true);
  });
});

test('tools/list is a profiled Tool Pack with ttlMs and cacheScope on every tool', async () => {
  await withBroker(async ({ base }) => {
    const agent = await mcp(base, 'tools/list', null, { profile: 'agent' });
    const tools = agent.body.result.tools;
    assert.equal(agent.body.result.ttlMs, 60000);
    assert.equal(agent.body.result.cacheScope, 'session');
    assert.ok(tools.length >= 10);
    for (const t of tools) {
      assert.equal(t.ttlMs, 60000);
      assert.equal(t.cacheScope, 'session');
      assert.ok(t.inputSchema);
    }
    assert.ok(tools.some((t) => t.name === 'remote_click'));

    const viewer = await mcp(base, 'tools/list', null, { profile: 'viewer' });
    assert.deepEqual(viewer.body.result.tools.map((t) => t.name), [...TOOL_PACKS.viewer]);

    const headerProfileRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: headers('tools/list', null, { 'Mcp-Profile': 'viewer' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const headerProfile = { body: await headerProfileRes.json() };
    assert.deepEqual(headerProfile.body.result.tools.map((t) => t.name), [...TOOL_PACKS.viewer]);

    const unknown = await mcp(base, 'tools/list', null, { profile: 'superuser' });
    assert.equal(unknown.body.error.data.error, MCP_ERROR.UNKNOWN_PROFILE);
  });
});

test('unknown tool and tools outside the profile are refused', async () => {
  await withBroker(async ({ base }) => {
    const unknown = await mcp(base, 'tools/call', 'no_such_tool', { arguments: {} });
    assert.equal(unknown.body.error.data.error, MCP_ERROR.UNKNOWN_TOOL);

    const notInProfile = await mcp(base, 'tools/call', 'remote_click', { arguments: {} }, { profile: 'viewer' });
    assert.equal(notInProfile.body.error.data.error, MCP_ERROR.TOOL_NOT_IN_PROFILE);
  });
});

test('stage 1 policy denies requests without an agent identity and records the denial in the audit chain', async () => {
  await withBroker(async ({ base, broker }) => {
    const denied = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'n1' } }, { agent_spiffe_id: null, trace_id: 'tr-denied' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.data.error, MCP_ERROR.POLICY_DENIED);
    const audit = broker.mcpRouter.audit.query({ trace_id: 'tr-denied' });
    assert.ok(audit.some((e) => e.event === 'stage1.policy_denied'));
    assert.equal(broker.mcpRouter.audit.verify().ok, true);
  });
});

test('stage 1 rate limit returns RATE_LIMITED through the router', async () => {
  const router = new McpRouter({ policy: new PolicyEngine({ rateLimiter: new RateLimiter({ windowMs: 60_000, maxCalls: 1 }) }) });
  const h = headers('tools/call', 'remote_connect');
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remote_connect', arguments: { node_id: 'n1' } }, _meta: meta() };
  const first = await router.handle({ headers: h, body });
  assert.ok(first.result.structuredContent.session_handle);
  const second = await router.handle({ headers: h, body });
  assert.equal(second.error.data.error, MCP_ERROR.RATE_LIMITED);
  assert.equal(second.http_status, 429);
});

test('explicit session_handle lifecycle: connect, capture, click with generation fence, repaint block, disconnect', async () => {
  await withBroker(async ({ base }) => {
    const conn = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'node-1' } });
    const session = sc(conn.body);
    assert.match(session.session_handle, /^sh_/);
    assert.equal(session.node_id, 'node-1');
    assert.equal(session.stateless, true);
    assert.ok(session.otel['mcp.name'] === 'remote_connect');
    const handle = session.session_handle;

    const noGen = await mcp(base, 'tools/call', 'remote_click', { arguments: { session_handle: handle, x: 0.5, y: 0.5, generation_id: 1 } });
    assert.equal(noGen.body.error.data.error, MCP_ERROR.SCREEN_CHANGED);
    assert.equal(noGen.body.error.data.reason, 'no_frame_generation');

    const cap = await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });
    assert.equal(sc(cap.body).gen_id, 1);

    const click = await mcp(base, 'tools/call', 'remote_click', { arguments: { session_handle: handle, x: 0.5, y: 0.5, generation_id: 1 } });
    assert.equal(click.body.error, undefined);
    const clickRes = sc(click.body);
    assert.equal(clickRes.accepted, true);
    assert.deepEqual(clickRes.ops.map((o) => o.op), ['move', 'button_down', 'button_up']);
    assert.equal(clickRes.due_ops.length, 1, 'only the move is due immediately; button_down/up are delayed');

    const stale = await mcp(base, 'tools/call', 'remote_click', { arguments: { session_handle: handle, x: 0.5, y: 0.5, generation_id: 99 } });
    assert.equal(stale.body.error.data.error, MCP_ERROR.SCREEN_CHANGED);
    assert.equal(stale.body.error.data.reason, 'generation_mismatch');

    // 대규모 리페인트를 흉내 낸다 — 다음 타이핑은 새 캡처 없이는 거부돼야 한다.
    const disc = await mcp(base, 'tools/call', 'remote_disconnect', { arguments: { session_handle: handle } });
    assert.equal(sc(disc.body).disconnected, true);
    const after = await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });
    assert.equal(after.body.error.data.error, MCP_ERROR.SESSION_HANDLE_INVALID);
  });
});

test('a large repaint forces a fresh capture before typing through the MCP router', async () => {
  await withBroker(async ({ base, broker }) => {
    const conn = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'node-repaint' } });
    const handle = sc(conn.body).session_handle;
    const cap1 = await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });
    assert.equal(sc(cap1.body).gen_id, 1);

    broker.mcpRouter.fence.issueFrame('node-repaint', { changedRatio: 0.9 });

    const blocked = await mcp(base, 'tools/call', 'remote_type', { arguments: { session_handle: handle, text: 'hello', generation_id: 1 } });
    assert.equal(blocked.body.error.data.error, MCP_ERROR.SCREEN_CHANGED);
    assert.equal(blocked.body.error.data.reason, 'repaint_detected');

    const cap2 = await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });
    assert.equal(sc(cap2.body).gen_id, 3, 'gen 1 + large repaint (gen 2) + fresh capture (gen 3)');
    const typed = await mcp(base, 'tools/call', 'remote_type', { arguments: { session_handle: handle, text: 'hello', generation_id: 3 } });
    assert.equal(typed.body.error, undefined);
    assert.deepEqual(sc(typed.body).ops.map((o) => o.op), ['type_text']);
  });
});

test('stage 3 MRTR: reset_hard returns InputRequiredResult, approves once with confirm_phrase, rejects replay', async () => {
  await withBroker(async ({ base, broker }) => {
    const conn = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'srv-01' } }, { profile: 'admin' });
    const handle = sc(conn.body).session_handle;

    const first = await mcp(base, 'tools/call', 'power_action', { arguments: { session_handle: handle, action: 'reset_hard' } }, { profile: 'admin' });
    const pending = sc(first.body);
    assert.equal(pending.status, 'input_required');
    assert.equal(pending.resultType, 'InputRequiredResult');
    assert.equal(pending.tool, 'PowerAction');
    assert.equal(pending.target, 'srv-01');
    assert.ok(pending.requestState.includes('.'));
    assert.equal(pending.confirm_phrase, undefined, 'phrase must not be handed to the agent');
    const peek = peekRequestState(pending.requestState);
    assert.equal(peek.verb, 'RESET');
    assert.match(peek.confirm_phrase, /^RESET srv-01 #[0-9a-f]{4}$/);

    const wrong = await mcp(base, 'tools/call', 'power_action', {
      arguments: { session_handle: handle, action: 'reset_hard', approval: { request_state: pending.requestState, confirm_phrase: 'RESET srv-01 #0000', approver: 'human:master' } },
    }, { profile: 'admin' });
    assert.equal(wrong.body.error.data.error, 'CONFIRM_PHRASE_MISMATCH');

    const approved = await mcp(base, 'tools/call', 'power_action', {
      arguments: { session_handle: handle, action: 'reset_hard', approval: { request_state: pending.requestState, confirm_phrase: peek.confirm_phrase, approver: 'human:master' } },
    }, { profile: 'admin' });
    assert.equal(approved.body.error, undefined);
    assert.equal(sc(approved.body).executed, true);
    assert.equal(sc(approved.body).simulated, true);
    assert.equal(sc(approved.body).action, 'reset_hard');

    const replay = await mcp(base, 'tools/call', 'power_action', {
      arguments: { session_handle: handle, action: 'reset_hard', approval: { request_state: pending.requestState, confirm_phrase: peek.confirm_phrase, approver: 'human:master' } },
    }, { profile: 'admin' });
    assert.equal(replay.body.error.data.error, 'APPROVAL_REPLAYED');

    // 승인 없이 soft reset 은 그대로 허용된다.
    const soft = await mcp(base, 'tools/call', 'power_action', { arguments: { session_handle: handle, action: 'reset' } }, { profile: 'admin' });
    assert.equal(soft.body.error, undefined);
    assert.equal(sc(soft.body).action, 'reset');

    const auditEvents = broker.mcpRouter.audit.query({ trace_id: 'tr-mcp-1' }).map((e) => e.event);
    assert.ok(auditEvents.includes('stage3.approval_required'));
    assert.ok(auditEvents.includes('stage3.approval_denied'));
    assert.ok(auditEvents.includes('stage3.approved'));
    assert.equal(broker.mcpRouter.audit.verify().ok, true);
  });
});

test('stage 4 human takeover blocks agent input and panic releases until released', async () => {
  await withBroker(async ({ base, broker }) => {
    const conn = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'node-h' } });
    const handle = sc(conn.body).session_handle;
    await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });

    broker.mcpRouter.humanRequest('node-h', { reason: 'human_grab' });
    const blockedDuringCountdown = await mcp(base, 'tools/call', 'remote_click', { arguments: { session_handle: handle, x: 0.1, y: 0.1, generation_id: 1 } });
    assert.equal(blockedDuringCountdown.body.error.data.error, MCP_ERROR.HUMAN_CONTROL_ACTIVE);

    const activity = broker.mcpRouter.humanActivity('node-h', { kind: 'click' });
    assert.equal(activity.packet.state, 'HUMAN');
    assert.equal(activity.panic_release.all_zeros, true);

    const captureStillAllowed = await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });
    assert.equal(captureStillAllowed.body.error, undefined);

    broker.mcpRouter.humanRelease('node-h');
    const cap = await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });
    const click = await mcp(base, 'tools/call', 'remote_click', { arguments: { session_handle: handle, x: 0.1, y: 0.1, generation_id: sc(cap.body).gen_id } });
    assert.equal(click.body.error, undefined);
    assert.ok(broker.mcpRouter.audit.query({ event: 'stage4.human_takeover' }).length >= 1);
  });
});

test('tasks extension records async tool calls, supports tasks/get, tasks/list and tasks/cancel', async () => {
  await withBroker(async ({ base }) => {
    const conn = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'node-t' } });
    const handle = sc(conn.body).session_handle;
    const move = await mcp(base, 'tools/call', 'remote_move', { arguments: { session_handle: handle, x: 0.3, y: 0.4 } }, { task: true });
    const task = move.body.result.task;
    assert.match(task.task_id, /^task_/);
    assert.equal(task.extension, 'io.modelcontextprotocol/tasks');
    assert.equal(task.status, 'completed');

    const got = await mcp(base, 'tasks/get', null, { task_id: task.task_id });
    assert.equal(got.body.result.task.task_id, task.task_id);
    const list = await mcp(base, 'tasks/list');
    assert.ok(list.body.result.tasks.some((t) => t.task_id === task.task_id));

    const pending = await mcp(base, 'tools/call', 'power_action', { arguments: { session_handle: handle, action: 'off_hard' } }, { task: true, profile: 'admin' });
    const pendingTask = pending.body.result.task;
    assert.equal(pendingTask.status, 'input_required');
    const cancelled = await mcp(base, 'tasks/cancel', null, { task_id: pendingTask.task_id });
    assert.equal(cancelled.body.result.cancelled, true);
    assert.equal(cancelled.body.result.task.status, 'cancelled');
  });
});

test('subscriptions/listen long-polls and returns events published after the cursor', async () => {
  const router = new McpRouter({ maxSubscriptionWaitMs: 500 });
  const timeout = await router.listen({ cursor: 0, timeoutMs: 15 });
  assert.equal(timeout.timeout_reached, true);
  assert.deepEqual(timeout.events, []);

  router.publishEvent({ type: 'takeover.state', node_id: 'n1', data: { state: 'HUMAN' } });
  const got = await router.listen({ cursor: 0, timeoutMs: 15 });
  assert.equal(got.timeout_reached, false);
  assert.equal(got.events.length, 1);
  assert.equal(got.events[0].type, 'takeover.state');
  assert.equal(got.cursor, 1);
  const noneNew = await router.listen({ cursor: 1, timeoutMs: 0 });
  assert.deepEqual(noneNew.events, []);

  // HTTP 경유: 이벤트가 없으면 timeoutMs=0 으로 즉시 응답.
  await withBroker(async ({ base }) => {
    const res = await mcp(base, 'subscriptions/listen', null, { cursor: 0, timeoutMs: 0 });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.protocol, '2026-07-28');
    assert.equal(Array.isArray(res.body.result.events), true);
  });
});

test('OAuth metadata endpoints and read-only audit/fence APIs are reachable over HTTP', async () => {
  await withBroker(async ({ base }) => {
    const as = await fetch(`${base}/.well-known/oauth-authorization-server`);
    const asBody = await as.json();
    assert.equal(asBody.client_id_metadata_document_supported, true);
    assert.equal(asBody.dynamic_client_registration, 'deprecated');
    const pr = await fetch(`${base}/.well-known/oauth-protected-resource`);
    const prBody = await pr.json();
    assert.ok(Array.isArray(prBody.authorization_servers));

    const conn = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'node-a' } });
    const handle = sc(conn.body).session_handle;
    await mcp(base, 'tools/call', 'remote_capture', { arguments: { session_handle: handle } });

    const audit = await fetch(`${base}/api/audit?trace_id=tr-mcp-1`);
    const auditBody = await audit.json();
    assert.equal(auditBody.ok, true);
    assert.equal(auditBody.verify.ok, true);
    assert.ok(auditBody.entries.length >= 2);
    assert.ok(auditBody.entries.every((e) => e.prev_hash && e.hash));

    const fence = await fetch(`${base}/api/fence?node_id=node-a`);
    const fenceBody = await fence.json();
    assert.equal(fenceBody.snapshot.generation_id, 1);

    const tools = await fetch(`${base}/api/mcp/tools?profile=viewer`);
    const toolsBody = await tools.json();
    assert.deepEqual(toolsBody.tools.map((t) => t.name), ['remote_capture']);

    const takeover = await fetch(`${base}/api/safety/takeover`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: 'node-a', action: 'request', reason: 'test' }),
    });
    const takeoverBody = await takeover.json();
    assert.equal(takeoverBody.packet.state, 'COUNTDOWN');
    assert.equal(takeoverBody.packet.border, 'amber');
  });
});

test('McpRouter can integrate with the adapter registry and rejects unknown nodes when nodes are registered', async () => {
  await withBroker(async ({ base, broker }) => {
    const reg = await fetch(`${base}/api/nodes/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_id: 'reg-node', adapter_family: 'desktop', capabilities: {} }),
    });
    assert.equal(reg.status, 200);
    const missing = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'ghost-node' } });
    assert.equal(missing.body.error.data.error, MCP_ERROR.UNKNOWN_NODE);
    const ok = await mcp(base, 'tools/call', 'remote_connect', { arguments: { node_id: 'reg-node' } });
    assert.equal(ok.body.error, undefined);
    assert.ok(broker.mcpRouter.audit.size >= 2);
  });
});
