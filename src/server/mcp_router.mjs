// MCP 2026-07-28 무상태 제어 평면 — Stateless MCP Router + Explicit Handle + Tool Pack (P6-02)
// 설계서 05 §1.6: initialize 핸드셰이크·Mcp-Session-Id Sticky Session 을 제거하고,
// Streamable HTTP 헤더(MCP-Protocol-Version / Mcp-Method / Mcp-Name)로 라우팅한다.
// 실제 원격 세션은 remote_connect 가 발급한 명시적 session_handle 로 워커에 즉시 중계한다.
// 이 라우터는 4단계 안전 불변식(정책·세대 펜싱·MRTR 승인·인간 제어권)과 Plane 4 감사를 순서대로 통과시킨다.
import crypto from 'node:crypto';
import { AuditLog, AUDIT_EVENT, otelSpanAttributes } from './audit_log.mjs';
import { GenerationFence } from './generation_fence.mjs';
import { InputSequencer } from './input_sequencer.mjs';
import { HumanTakeover, TAKEOVER_STATE } from './human_takeover.mjs';
import { ApprovalGate, APPROVAL_TOOL, canonicalJson } from './mrtr_approval.mjs';
import { PolicyEngine, buildOAuthAuthorizationServerMetadata, buildOAuthProtectedResourceMetadata } from './zero_trust_policy.mjs';
import {
  RPC_METHOD,
  POWER_ACTION,
  MEDIA_ACTION,
  HID_ACTION,
  validateRequest,
  requiresApproval,
  invokeAdapterRpc,
  errorResponse,
} from '../adapters/unified_contract.mjs';

export const MCP_PROTOCOL_VERSION = '2026-07-28';

export const MCP_HEADER = Object.freeze({
  PROTOCOL_VERSION: 'mcp-protocol-version',
  METHOD: 'mcp-method',
  NAME: 'mcp-name',
  PROFILE: 'mcp-profile',
  SESSION_ID: 'mcp-session-id',
});

export const MCP_ERROR = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  UNSUPPORTED_PROTOCOL_VERSION: 'UNSUPPORTED_PROTOCOL_VERSION',
  MISSING_MCP_METHOD: 'MISSING_MCP_METHOD',
  MISSING_MCP_NAME: 'MISSING_MCP_NAME',
  MCP_METHOD_MISMATCH: 'MCP_METHOD_MISMATCH',
  MCP_NAME_MISMATCH: 'MCP_NAME_MISMATCH',
  STATELESS_SESSION_ID_NOT_ACCEPTED: 'STATELESS_SESSION_ID_NOT_ACCEPTED',
  UNKNOWN_METHOD: 'UNKNOWN_METHOD',
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  TOOL_NOT_IN_PROFILE: 'TOOL_NOT_IN_PROFILE',
  UNKNOWN_PROFILE: 'UNKNOWN_PROFILE',
  INVALID_PARAMS: 'INVALID_PARAMS',
  UNKNOWN_NODE: 'UNKNOWN_NODE',
  SESSION_HANDLE_INVALID: 'SESSION_HANDLE_INVALID',
  SESSION_HANDLE_EXPIRED: 'SESSION_HANDLE_EXPIRED',
  POLICY_DENIED: 'POLICY_DENIED',
  RATE_LIMITED: 'RATE_LIMITED',
  SCREEN_CHANGED: 'SCREEN_CHANGED',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  HUMAN_CONTROL_ACTIVE: 'HUMAN_CONTROL_ACTIVE',
  MEDIA_NOT_SUPPORTED: 'MEDIA_NOT_SUPPORTED',
  UNKNOWN_TASK: 'UNKNOWN_TASK',
});

export const TOOL_PROFILE = Object.freeze({ VIEWER: 'viewer', AGENT: 'agent', ADMIN: 'admin' });

export const TASK_STATUS = Object.freeze({
  WORKING: 'working',
  INPUT_REQUIRED: 'input_required',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

const TOOL_DEFS = Object.freeze([
  {
    name: 'remote_connect',
    description: 'Issue a stateless session_handle for a target node. Include this handle in subsequent tool calls.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string' },
        role: { type: 'string', enum: ['agent', 'viewer'] },
        client: { type: 'object' },
        plan: { type: 'object' },
      },
    },
    safety_stage: null,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'remote_disconnect',
    description: 'Invalidate and close an active session_handle.',
    inputSchema: { type: 'object', required: ['session_handle'], properties: { session_handle: { type: 'string' } } },
    safety_stage: null,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'remote_capture',
    description: 'Capture the current screen and return a generation_id required for click/type/key actions.',
    inputSchema: {
      type: 'object',
      required: ['session_handle'],
      properties: {
        session_handle: { type: 'string' },
        format: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
        region: { type: 'object' },
      },
    },
    safety_stage: null,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'remote_move',
    description: 'Move the remote pointer (no generation check required).',
    inputSchema: {
      type: 'object',
      required: ['session_handle', 'x', 'y'],
      properties: { session_handle: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, space: { type: 'string' } },
    },
    safety_stage: null,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'remote_click',
    description: 'Click at coordinates. Rejected with SCREEN_CHANGED if generation_id is stale after a repaint.',
    inputSchema: {
      type: 'object',
      required: ['session_handle', 'x', 'y', 'generation_id'],
      properties: {
        session_handle: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        generation_id: { type: 'integer' },
      },
    },
    safety_stage: 2,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'remote_type',
    description: 'Type text into the remote node. Rejected with SCREEN_CHANGED after a major repaint.',
    inputSchema: {
      type: 'object',
      required: ['session_handle', 'text', 'generation_id'],
      properties: { session_handle: { type: 'string' }, text: { type: 'string' }, generation_id: { type: 'integer' } },
    },
    safety_stage: 2,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'remote_key',
    description: 'Press or release a scancode key. Requires a current generation_id.',
    inputSchema: {
      type: 'object',
      required: ['session_handle', 'generation_id'],
      properties: {
        session_handle: { type: 'string' },
        scancode: { type: 'integer' },
        key: { type: 'string' },
        pressed: { type: 'boolean' },
        generation_id: { type: 'integer' },
      },
    },
    safety_stage: 2,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'panic_release_all',
    description: 'Release all held keys and buttons and emit an all-zeros HID safety report.',
    inputSchema: {
      type: 'object',
      required: ['session_handle'],
      properties: { session_handle: { type: 'string' }, reason: { type: 'string' } },
    },
    safety_stage: null,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'power_action',
    description: 'Perform power action (on/off/reset/status). Hard power actions require MRTR human approval.',
    inputSchema: {
      type: 'object',
      required: ['session_handle', 'action'],
      properties: {
        session_handle: { type: 'string' },
        action: { type: 'string', enum: Object.values(POWER_ACTION) },
        approval: { type: 'object' },
      },
    },
    safety_stage: 3,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: 'mount_virtual_media',
    description: 'List, insert, remove, or delete virtual media. delete and eject require MRTR human approval.',
    inputSchema: {
      type: 'object',
      required: ['session_handle', 'action'],
      properties: {
        session_handle: { type: 'string' },
        action: { type: 'string', enum: Object.values(MEDIA_ACTION) },
        media_id: { type: 'string' },
        source: { type: 'string' },
        url: { type: 'string' },
        image_id: { type: 'string' },
        boot_once: { type: 'boolean' },
        approval: { type: 'object' },
      },
    },
    safety_stage: 3,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
]);

export const TOOL_BY_NAME = Object.freeze(Object.fromEntries(TOOL_DEFS.map((t) => [t.name, t])));

// 프로필별 Tool Pack — 세션 권한 프로필에 따라 노출 도구가 다르다.
export const TOOL_PACKS = Object.freeze({
  viewer: Object.freeze(['remote_capture']),
  agent: Object.freeze([
    'remote_connect', 'remote_disconnect', 'remote_capture', 'remote_move', 'remote_click',
    'remote_type', 'remote_key', 'panic_release_all', 'power_action', 'mount_virtual_media',
  ]),
  admin: Object.freeze([
    'remote_connect', 'remote_disconnect', 'remote_capture', 'remote_move', 'remote_click',
    'remote_type', 'remote_key', 'panic_release_all', 'power_action', 'mount_virtual_media',
  ]),
});

export const TOOL_LIST_TTL_MS = 60_000;

function normalizeHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = String(k).toLowerCase();
    out[key] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}

function jsonRpcOk(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcErr(id, code, errorCode, message, data = {}, httpStatus = 200) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, data: { error: errorCode, ...data } },
    http_status: httpStatus,
  };
}

function toolResult(structured) {
  return {
    content: [{ type: 'text', text: typeof structured === 'string' ? structured : JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function randomId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function sanitizeArgsForAudit(args = {}) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'approval') { out[k] = '[approval omitted]'; continue; }
    if (k === 'text') { out.text = typeof v === 'string' ? `${v.slice(0, 48)}…(${v.length})` : v; continue; }
    out[k] = v;
  }
  return out;
}

export class McpRouter {
  constructor({
    clock = () => Date.now(),
    audit = null,
    fence = null,
    sequencer = null,
    takeover = null,
    approvals = null,
    policy = null,
    adapters = null,
    nodes = null,
    sessionTtlMs = 30 * 60_000,
    maxSubscriptionWaitMs = 25_000,
  } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.audit = audit || new AuditLog({ clock: this.clock });
    this.fence = fence || new GenerationFence({ clock: this.clock });
    this.sequencer = sequencer || new InputSequencer({ clock: this.clock });
    this.takeover = takeover || new HumanTakeover({ clock: this.clock, sequencer: this.sequencer });
    this.approvals = approvals || new ApprovalGate({ clock: this.clock });
    this.policy = policy || new PolicyEngine({ clock: this.clock });
    this.adapters = adapters || null;
    this.nodes = nodes || null;
    this.sessionTtlMs = sessionTtlMs;
    this.maxSubscriptionWaitMs = maxSubscriptionWaitMs;
    this.sessions = new Map();
    this.tasks = new Map();
    this.events = [];
    this.eventSeq = 0;
    this.eventWaiters = new Set();
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  listTools(profile = TOOL_PROFILE.AGENT) {
    const pack = TOOL_PACKS[profile];
    if (!pack) return { ok: false, error: MCP_ERROR.UNKNOWN_PROFILE, profile, known: Object.keys(TOOL_PACKS) };
    const tools = pack.map((name) => {
      const t = TOOL_BY_NAME[name];
      return { ...t, ttlMs: TOOL_LIST_TTL_MS, cacheScope: 'session' };
    });
    return { ok: true, profile, tools, ttlMs: TOOL_LIST_TTL_MS, cacheScope: 'session' };
  }

  discover() {
    return {
      protocolVersion: MCP_PROTOCOL_VERSION,
      stateless: true,
      sessionHandshake: 'none',
      serverInfo: { name: 'KeyHelm MCP', version: '1.0.0', contract: '1.0' },
      capabilities: {
        tools: { listChanged: false, ttlMs: TOOL_LIST_TTL_MS, cacheScope: 'session' },
        tasks: { extension: 'io.modelcontextprotocol/tasks', get: true, cancel: true, list: true },
        subscriptions: { listen: true, longPoll: true },
        elicitation: { inputRequired: true, mrtr: true, confirmPhrase: true },
      },
      toolPacks: Object.fromEntries(Object.entries(TOOL_PACKS).map(([k, v]) => [k, [...v]])),
      auth: {
        oauthAuthorizationServer: '/.well-known/oauth-authorization-server',
        oauthProtectedResource: '/.well-known/oauth-protected-resource',
        cimd: true,
        dcr: 'deprecated',
      },
      headers: { protocolVersion: 'MCP-Protocol-Version', method: 'Mcp-Method', name: 'Mcp-Name' },
    };
  }

  // 구독 이벤트 게시 + 대기 중인 long-poll 깨우기.
  publishEvent({ type, node_id = null, data = null, now = null } = {}) {
    const t = this._now(now);
    this.eventSeq += 1;
    const event = { seq: this.eventSeq, type, node_id, data, at: t };
    this.events.push(event);
    if (this.events.length > 500) this.events.shift();
    for (const waiter of Array.from(this.eventWaiters)) waiter();
    return event;
  }

  _eventsSince(cursor) {
    return this.events.filter((e) => e.seq > cursor);
  }

  // subscriptions/listen — cursor 이후 이벤트를 단일 롱폴 응답으로 돌려준다.
  listen({ cursor = 0, timeoutMs = 1000, now = null } = {}) {
    const c = Number.isFinite(Number(cursor)) ? Number(cursor) : 0;
    const waitMs = Math.max(0, Math.min(Number(timeoutMs) || 0, this.maxSubscriptionWaitMs));
    const immediate = this._eventsSince(c);
    const finalize = (timedOut) => {
      const events = this._eventsSince(c);
      return {
        events,
        cursor: events.length ? events[events.length - 1].seq : c,
        has_more: false,
        timeout_reached: timedOut,
        protocol: MCP_PROTOCOL_VERSION,
        stateless: true,
      };
    };
    if (immediate.length > 0 || waitMs === 0) return Promise.resolve(finalize(false));
    return new Promise((resolve) => {
      let done = false;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.eventWaiters.delete(wake);
        resolve(finalize(timedOut));
      };
      const wake = () => { if (this._eventsSince(c).length > 0) finish(false); };
      const timer = setTimeout(() => finish(true), waitMs);
      timer.unref?.();
      this.eventWaiters.add(wake);
    });
  }

  _issueSession({ node_id, role = 'agent', human_sub = null, agent_spiffe_id = null, target_env = 'dev', trace_id = null, now }) {
    const handle = randomId('sh');
    const session = {
      session_handle: handle,
      node_id,
      role,
      human_sub,
      agent_spiffe_id,
      target_env,
      trace_id,
      created_at: now,
      expires_at: now + this.sessionTtlMs,
    };
    this.sessions.set(handle, session);
    return session;
  }

  _resolveSession(handle, now) {
    const s = this.sessions.get(handle);
    if (!s) return { ok: false, error: MCP_ERROR.SESSION_HANDLE_INVALID };
    if (now >= s.expires_at) {
      this.sessions.delete(handle);
      return { ok: false, error: MCP_ERROR.SESSION_HANDLE_EXPIRED, expires_at: s.expires_at };
    }
    return { ok: true, session: s };
  }

  getSession(handle) {
    const s = this.sessions.get(handle);
    return s ? { ...s } : null;
  }

  listSessions() {
    return Array.from(this.sessions.values()).map((s) => ({
      session_handle: s.session_handle.slice(0, 10) + '…', node_id: s.node_id, role: s.role, created_at: s.created_at, expires_at: s.expires_at,
    }));
  }

  _audit(event, { trace_id = null, actor = null, role = null, agent_spiffe_id = null, mcp_method = null, mcp_name = null, target = null, data = null, now = null } = {}) {
    return this.audit.append({ trace_id, actor, role, agent_spiffe_id, mcp_method, mcp_name, event, target, data, now });
  }

  _findTask(taskId) {
    return this.tasks.get(taskId) || null;
  }

  // 인간 제어권 회수 편의 API — 감사·구독 이벤트까지 함께 남긴다.
  humanRequest(nodeId, opts = {}) {
    const t = this._now(opts.now);
    const res = this.takeover.requestHuman(nodeId, { ...opts, now: t });
    this.publishEvent({ type: 'takeover.state', node_id: nodeId, data: res.packet, now: t });
    return res;
  }

  humanActivity(nodeId, opts = {}) {
    const t = this._now(opts.now);
    const res = this.takeover.humanActivity(nodeId, { ...opts, now: t });
    this._audit(AUDIT_EVENT.STAGE4_HUMAN_TAKEOVER, {
      trace_id: opts.trace_id || null, actor: opts.actor || null, mcp_method: 'human/takeover', mcp_name: 'human_activity', target: nodeId,
      data: { kind: opts.kind || 'input', shortcut: opts.shortcut || null, released_keys: res.panic_release?.released_keys, released_buttons: res.panic_release?.released_buttons, all_zeros_hid: true },
      now: t,
    });
    this.publishEvent({ type: 'takeover.state', node_id: nodeId, data: res.packet, now: t });
    return res;
  }

  humanTick(nodeId, opts = {}) {
    const t = this._now(opts.now);
    const res = this.takeover.tick(nodeId, t);
    if (res.changed) {
      this._audit(AUDIT_EVENT.STAGE4_HUMAN_TAKEOVER, {
        trace_id: opts.trace_id || null, actor: 'system', mcp_method: 'human/takeover', mcp_name: 'countdown_elapsed', target: nodeId,
        data: { countdown_elapsed: true }, now: t,
      });
      this.publishEvent({ type: 'takeover.state', node_id: nodeId, data: res.packet, now: t });
    }
    return res;
  }

  humanRelease(nodeId, opts = {}) {
    const t = this._now(opts.now);
    const res = this.takeover.releaseToAgent(nodeId, { now: t });
    this.publishEvent({ type: 'takeover.state', node_id: nodeId, data: res.packet, now: t });
    return res;
  }

  // Streamable HTTP 한 요청 처리 진입점.
  async handle({ headers = {}, body = {}, now = null } = {}) {
    const t = this._now(now);
    const h = normalizeHeaders(headers);
    const id = body?.id ?? null;

    if (h[MCP_HEADER.SESSION_ID]) {
      return jsonRpcErr(id, -32600, MCP_ERROR.STATELESS_SESSION_ID_NOT_ACCEPTED,
        'MCP 2026-07-28 is stateless: use the explicit session_handle issued by remote_connect, not Mcp-Session-Id.',
        {}, 400);
    }
    const version = h[MCP_HEADER.PROTOCOL_VERSION];
    if (!version || version !== MCP_PROTOCOL_VERSION) {
      return jsonRpcErr(id, -32600, MCP_ERROR.UNSUPPORTED_PROTOCOL_VERSION,
        `MCP-Protocol-Version must be ${MCP_PROTOCOL_VERSION}.`, { got: version || null, supported: [MCP_PROTOCOL_VERSION] }, 400);
    }
    const headerMethod = h[MCP_HEADER.METHOD];
    if (!headerMethod) {
      return jsonRpcErr(id, -32600, MCP_ERROR.MISSING_MCP_METHOD, 'Mcp-Method header is required.', {}, 400);
    }
    if (body?.method && body.method !== headerMethod) {
      return jsonRpcErr(id, -32600, MCP_ERROR.MCP_METHOD_MISMATCH, 'Body method must match the Mcp-Method header.',
        { header: headerMethod, body: body.method }, 400);
    }
    const method = headerMethod;
    const params = body?.params && typeof body.params === 'object' ? body.params : {};
    const meta = body?._meta && typeof body._meta === 'object' ? body._meta : {};

    if (method === 'server/discover') {
      return jsonRpcOk(id, this.discover());
    }

    if (method === 'tools/list') {
      const profile = params.profile || meta.profile || h[MCP_HEADER.PROFILE] || TOOL_PROFILE.AGENT;
      const res = this.listTools(profile);
      if (!res.ok) return jsonRpcErr(id, -32602, res.error, `Unknown profile: ${profile}`, { known: Object.keys(TOOL_PACKS) });
      return jsonRpcOk(id, res);
    }

    if (method === 'tools/call') {
      const headerName = h[MCP_HEADER.NAME];
      const name = params.name;
      if (!headerName) {
        return jsonRpcErr(id, -32600, MCP_ERROR.MISSING_MCP_NAME, 'Mcp-Name header is required for tools/call.', {}, 400);
      }
      if (name && name !== headerName) {
        return jsonRpcErr(id, -32600, MCP_ERROR.MCP_NAME_MISMATCH, 'tools/call params.name must match the Mcp-Name header.',
          { header: headerName, body: name }, 400);
      }
      return this._callTool({ id, name: headerName, params, meta, now: t });
    }

    if (method === 'tasks/get') {
      const task = this._findTask(params.task_id);
      if (!task) return jsonRpcErr(id, -32602, MCP_ERROR.UNKNOWN_TASK, 'Unknown task_id.', { task_id: params.task_id ?? null });
      return jsonRpcOk(id, { task: { ...task } });
    }

    if (method === 'tasks/list') {
      return jsonRpcOk(id, { tasks: Array.from(this.tasks.values()).map((x) => ({ ...x })), ttlMs: 1000, cacheScope: 'session' });
    }

    if (method === 'tasks/cancel') {
      const task = this._findTask(params.task_id);
      if (!task) return jsonRpcErr(id, -32602, MCP_ERROR.UNKNOWN_TASK, 'Unknown task_id.', { task_id: params.task_id ?? null });
      if (task.status === TASK_STATUS.COMPLETED || task.status === TASK_STATUS.CANCELLED) {
        return jsonRpcOk(id, { task: { ...task }, cancelled: false });
      }
      task.status = TASK_STATUS.CANCELLED;
      task.updated_at = t;
      return jsonRpcOk(id, { task: { ...task }, cancelled: true });
    }

    if (method === 'subscriptions/listen') {
      const res = await this.listen({ cursor: params.cursor || 0, timeoutMs: params.timeoutMs ?? 0, now: t });
      return jsonRpcOk(id, res);
    }

    return jsonRpcErr(id, -32601, MCP_ERROR.UNKNOWN_METHOD, `Unknown MCP method: ${method}`, { method });
  }

  _ctxFrom(meta, headersName, now) {
    return {
      human_sub: meta.human_sub || null,
      agent_spiffe_id: meta.agent_spiffe_id || null,
      actor: meta.actor || meta.agent_spiffe_id || 'anonymous',
      target_env: meta.target_env || 'dev',
      profile: meta.profile || TOOL_PROFILE.AGENT,
      trace_id: meta.trace_id || randomId('tr'),
      approval: meta.approval || null,
      task: meta.task === true || meta.async === true,
      now,
    };
  }

  async _callTool({ id, name, params, meta, now }) {
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const ctx = this._ctxFrom(meta, name, now);
    const tool = TOOL_BY_NAME[name];
    if (!tool) {
      return jsonRpcErr(id, -32602, MCP_ERROR.UNKNOWN_TOOL, `Unknown tool: ${name}`, { name });
    }
    if (!TOOL_PACKS[ctx.profile]) {
      return jsonRpcErr(id, -32602, MCP_ERROR.UNKNOWN_PROFILE, `Unknown profile: ${ctx.profile}`, { known: Object.keys(TOOL_PACKS) });
    }
    if (!TOOL_PACKS[ctx.profile].includes(name)) {
      return jsonRpcErr(id, -32602, MCP_ERROR.TOOL_NOT_IN_PROFILE, `Tool ${name} is not exposed in profile ${ctx.profile}`, { profile: ctx.profile, name });
    }

    const auditBase = {
      trace_id: ctx.trace_id, actor: ctx.actor, role: ctx.profile, agent_spiffe_id: ctx.agent_spiffe_id,
      mcp_method: 'tools/call', mcp_name: name, now,
    };

    // 1단계: SEP-2243 헤더 라우팅 + Dual-Principal ABAC + Rate Limit (본문 실행 전).
    const policyRes = this.policy.check({
      human_sub: ctx.human_sub, agent_spiffe_id: ctx.agent_spiffe_id, mcp_name: name, target_env: ctx.target_env, role: ctx.profile, now,
    });
    if (!policyRes.allowed) {
      this._audit(AUDIT_EVENT.STAGE1_DENIED, { ...auditBase, target: args.node_id || null, data: { reason: policyRes.reason, code: policyRes.code || policyRes.error } });
      const code = policyRes.error === 'RATE_LIMITED' ? MCP_ERROR.RATE_LIMITED : MCP_ERROR.POLICY_DENIED;
      return jsonRpcErr(id, -32003, code, policyRes.reason || code, { reason: policyRes.reason, matched: policyRes.matched || [], retry_after_ms: policyRes.retry_after_ms }, code === MCP_ERROR.POLICY_DENIED ? 403 : 429);
    }

    this._audit(AUDIT_EVENT.REQUEST_RECEIVED, { ...auditBase, target: args.node_id || null, data: { arguments: sanitizeArgsForAudit(args), target_env: ctx.target_env } });

    const respond = (structured, extra = {}) => {
      if (ctx.task) {
        const taskId = randomId('task');
        const status = structured?.status === 'input_required' ? TASK_STATUS.INPUT_REQUIRED : TASK_STATUS.COMPLETED;
        const task = {
          task_id: taskId, extension: 'io.modelcontextprotocol/tasks', tool: name, status,
          created_at: now, updated_at: now, trace_id: ctx.trace_id,
          result: structured, ...extra,
        };
        this.tasks.set(taskId, task);
        this._audit(AUDIT_EVENT.TASK_EVENT, { ...auditBase, target: args.node_id || null, data: { task_id: taskId, status } });
        return jsonRpcOk(id, { ...toolResult(structured), task: { ...task } });
      }
      return jsonRpcOk(id, toolResult(structured));
    };

    const fail = (errorCode, message, data = {}, httpStatus = 200) => jsonRpcErr(id, -32000, errorCode, message, data, httpStatus);

    // remote_connect 는 세션 핸들이 없다.
    if (name === 'remote_connect') {
      if (!args.node_id || typeof args.node_id !== 'string') {
        return fail(MCP_ERROR.INVALID_PARAMS, 'node_id is required', {});
      }
      if (this.nodes && this.nodes.size > 0 && !this.nodes.has(args.node_id)) {
        return fail(MCP_ERROR.UNKNOWN_NODE, `unknown node: ${args.node_id}`, { node_id: args.node_id });
      }
      const role = args.role === 'viewer' ? 'agent_viewer' : 'agent';
      const session = this._issueSession({
        node_id: args.node_id, role: ctx.profile === 'viewer' ? 'agent_viewer' : role,
        human_sub: ctx.human_sub, agent_spiffe_id: ctx.agent_spiffe_id, target_env: ctx.target_env, trace_id: ctx.trace_id, now,
      });
      this._audit(AUDIT_EVENT.SESSION_EVENT, { ...auditBase, target: args.node_id, data: { event: 'created', session: session.session_handle.slice(0, 10) + '…', expires_at: session.expires_at } });
      return respond({
        session_handle: session.session_handle,
        node_id: session.node_id,
        expires_at: session.expires_at,
        stateless: true,
        trace_id: ctx.trace_id,
        otel: otelSpanAttributes({ trace_id: ctx.trace_id, human_sub: ctx.human_sub, agent_spiffe_id: ctx.agent_spiffe_id, mcp_method: 'tools/call', mcp_name: name, target_env: ctx.target_env, node_id: args.node_id }),
      });
    }

    // 나머지 도구는 명시적 session_handle 필수.
    const handle = args.session_handle;
    if (!handle || typeof handle !== 'string') {
      return fail(MCP_ERROR.INVALID_PARAMS, 'session_handle is required', {});
    }
    const sess = this._resolveSession(handle, now);
    if (!sess.ok) {
      this._audit(AUDIT_EVENT.TOOL_FAILED, { ...auditBase, target: args.node_id || null, data: { error: sess.error } });
      return fail(sess.error, sess.error === MCP_ERROR.SESSION_HANDLE_EXPIRED ? 'session_handle expired' : 'unknown session_handle', { session_handle: handle, expires_at: sess.expires_at });
    }
    const session = sess.session;
    const nodeId = session.node_id;

    if (name === 'remote_disconnect') {
      this.sessions.delete(handle);
      this._audit(AUDIT_EVENT.SESSION_EVENT, { ...auditBase, target: nodeId, data: { event: 'closed', session: handle.slice(0, 10) + '…' } });
      return respond({ disconnected: true, node_id: nodeId, session_handle: handle });
    }

    // 4단계: 인간이 제어권을 쥐고 있으면 에이전트 입력·전원·미디어를 거부한다. (capture 는 허용)
    if (name !== 'remote_capture') {
      const allowed = this.takeover.checkAgentAllowed(nodeId);
      if (!allowed.allowed) {
        this._audit(AUDIT_EVENT.TOOL_FAILED, { ...auditBase, target: nodeId, data: { error: MCP_ERROR.HUMAN_CONTROL_ACTIVE, takeover: allowed.state } });
        return fail(MCP_ERROR.HUMAN_CONTROL_ACTIVE, 'human has took control', { takeover_state: allowed.state, node_id: nodeId });
      }
    }

    if (name === 'remote_capture') {
      const capArgs = {
        node_id: nodeId,
        format: args.format,
        region: args.region,
      };
      const req = validateRequest(RPC_METHOD.CAPTURE_FRAME, capArgs);
      if (!req.ok) return fail(MCP_ERROR.INVALID_PARAMS, 'invalid CaptureFrame params', { details: req.details });
      const cap = this.fence.capture(nodeId, { format: args.format || 'png', width: args.width || null, height: args.height || null, now });
      // 어댑터가 바인딩돼 있고 captureFrame 을 제공하면 함께 호출한다(없으면 잡음).
      let adapterCapture = null;
      const adapter = this.adapters ? this.adapters.get(nodeId) : null;
      if (adapter && typeof adapter.captureFrame === 'function' && adapter.state === 'RUNNING') {
        const r = invokeAdapterRpc(adapter, RPC_METHOD.CAPTURE_FRAME, req.params);
        if (r.ok) adapterCapture = r;
      }
      const structured = {
        node_id: nodeId, gen_id: cap.gen_id, generation_id: cap.generation_id, captured_at: cap.captured_at,
        format: cap.format, width: cap.width, height: cap.height, region: args.region || null,
        adapter_capture: adapterCapture,
      };
      this._audit(AUDIT_EVENT.TOOL_EXECUTED, { ...auditBase, target: nodeId, data: { gen_id: cap.gen_id, format: cap.format } });
      return respond(structured);
    }

    // 2단계: 화면 세대·리페인트 펜싱 (click/type/key).
    const hidMap = {
      remote_click: HID_ACTION.CLICK,
      remote_type: HID_ACTION.TYPE_TEXT,
      remote_key: HID_ACTION.KEY,
      remote_move: HID_ACTION.POINTER_MOVE,
    };
    if (name === 'remote_click' || name === 'remote_type' || name === 'remote_key') {
      const fenceRes = this.fence.validateHid(nodeId, { action: hidMap[name], generation_id: args.generation_id, override: args.override, now });
      if (!fenceRes.ok) {
        this._audit(AUDIT_EVENT.STAGE2_DENIED, { ...auditBase, target: nodeId, data: { error: fenceRes.error, reason: fenceRes.reason, generation_id: args.generation_id ?? null, current_generation_id: fenceRes.current_generation_id } });
        return fail(MCP_ERROR.SCREEN_CHANGED, 'screen changed — capture a fresh frame before acting', {
          reason: fenceRes.reason, current_generation_id: fenceRes.current_generation_id, override_attempted: fenceRes.override_attempted,
        });
      }
    }

    // 도구별 파라미터 검증과 3단계 MRTR 승인.
    if (name === 'remote_move') {
      const req = validateRequest(RPC_METHOD.INJECT_HID, { node_id: nodeId, action: HID_ACTION.POINTER_MOVE, x: args.x, y: args.y, space: args.space });
      if (!req.ok) return fail(MCP_ERROR.INVALID_PARAMS, 'invalid remote_move params', { details: req.details });
      const enq = this.sequencer.enqueue(nodeId, { kind: 'pointer_move', x: args.x, y: args.y, space: args.space || 'normalized' }, { now });
      const dueOps = this.sequencer.flush(nodeId, now);
      this._audit(AUDIT_EVENT.TOOL_EXECUTED, { ...auditBase, target: nodeId, data: { action: 'pointer_move', ops: dueOps.length } });
      return respond({ accepted: enq.accepted, node_id: nodeId, ops: enq.ops || [], due_ops: dueOps });
    }

    if (name === 'remote_click' || name === 'remote_type' || name === 'remote_key') {
      const hid = name === 'remote_click'
        ? { node_id: nodeId, action: HID_ACTION.CLICK, x: args.x, y: args.y, button: args.button, generation_id: args.generation_id }
        : name === 'remote_type'
          ? { node_id: nodeId, action: HID_ACTION.TYPE_TEXT, text: args.text, generation_id: args.generation_id }
          : { node_id: nodeId, action: HID_ACTION.KEY, scancode: args.scancode, key: args.key, pressed: args.pressed, generation_id: args.generation_id };
      const req = validateRequest(RPC_METHOD.INJECT_HID, hid);
      if (!req.ok) return fail(MCP_ERROR.INVALID_PARAMS, `invalid ${name} params`, { details: req.details });
      const event = name === 'remote_click'
        ? { kind: 'click', x: args.x, y: args.y, button: args.button || 'left' }
        : name === 'remote_type'
          ? { kind: 'type_text', text: args.text }
          : { kind: 'key', scancode: args.scancode, key: args.key, pressed: args.pressed !== false };
      const enq = this.sequencer.enqueue(nodeId, event, { now });
      if (!enq.accepted) return fail(MCP_ERROR.HUMAN_CONTROL_ACTIVE, 'agent input is fenced out', { reason: enq.reason });
      const dueOps = this.sequencer.flush(nodeId, now);
      this._audit(AUDIT_EVENT.TOOL_EXECUTED, { ...auditBase, target: nodeId, data: { action: hid.action, generation_id: args.generation_id, ops: enq.ops.length } });
      return respond({ accepted: true, node_id: nodeId, ops: enq.ops, due_ops: dueOps });
    }

    if (name === 'panic_release_all') {
      const rel = this.sequencer.panicRelease(nodeId, { reason: args.reason || 'mcp_panic_release', now });
      this._audit(AUDIT_EVENT.TOOL_EXECUTED, { ...auditBase, target: nodeId, data: { released_keys: rel.released_keys, released_buttons: rel.released_buttons, all_zeros_hid: true } });
      return respond({ ok: true, node_id: nodeId, ops: rel.ops, released_keys: rel.released_keys, released_buttons: rel.released_buttons, all_zeros_hid: true });
    }

    if (name === 'power_action' || name === 'mount_virtual_media') {
      const rpcMethod = name === 'power_action' ? RPC_METHOD.POWER_ACTION : RPC_METHOD.MOUNT_VIRTUAL_MEDIA;
      const rpcParams = { ...args, node_id: nodeId };
      delete rpcParams.session_handle;
      delete rpcParams.approval;
      delete rpcParams.profile;
      const req = validateRequest(rpcMethod, rpcParams);
      if (!req.ok) return fail(MCP_ERROR.INVALID_PARAMS, `invalid ${name} params`, { details: req.details });

      if (requiresApproval(rpcMethod, rpcParams)) {
        const approvalTool = name === 'power_action' ? APPROVAL_TOOL.POWER_ACTION : APPROVAL_TOOL.MOUNT_VIRTUAL_MEDIA;
        const target = name === 'power_action' ? nodeId : (rpcParams.media_id || nodeId);
        const approvalPayload = ctx.approval || args.approval || (params._meta && params._meta.approval) || null;
        if (!approvalPayload) {
          const evalRes = this.approvals.evaluate({
            tool: approvalTool, target, params: rpcParams, actor: ctx.actor, trace_id: ctx.trace_id, now,
          });
          if (evalRes.status === 'input_required') {
            this._audit(AUDIT_EVENT.STAGE3_APPROVAL_REQUIRED, { ...auditBase, target, data: { tool: approvalTool, expires_at: evalRes.expires_at } });
            return respond({
              status: 'input_required',
              resultType: 'InputRequiredResult',
              requestState: evalRes.request_state,
              tool: approvalTool,
              target,
              expiresAt: evalRes.expires_at,
              prompt: evalRes.prompt,
            });
          }
          if (evalRes.status === 'error') return fail(evalRes.error || MCP_ERROR.INVALID_PARAMS, evalRes.detail || 'approval evaluate failed', {});
        } else {
          const ver = this.approvals.verify({
            request_state: approvalPayload.request_state || approvalPayload.requestState,
            confirm_phrase: approvalPayload.confirm_phrase || approvalPayload.confirmPhrase,
            approver: approvalPayload.approver,
            tool: approvalTool,
            target,
            params: rpcParams,
            now,
          });
          if (ver.status !== 'approved') {
            this._audit(AUDIT_EVENT.STAGE3_APPROVAL_DENIED, { ...auditBase, target, data: { error: ver.error, detail: ver.detail || null } });
            return fail(ver.error || MCP_ERROR.APPROVAL_REQUIRED, 'human approval verification failed', { error: ver.error, detail: ver.detail || null });
          }
          this._audit(AUDIT_EVENT.STAGE3_APPROVED, { ...auditBase, target, data: { approval_id: ver.approval_id, approver: ver.approver } });
        }
      }

      const adapter = this.adapters ? this.adapters.get(nodeId) : null;
      let exec;
      if (adapter) {
        exec = invokeAdapterRpc(adapter, rpcMethod, req.params);
        if (!exec.ok) {
          this._audit(AUDIT_EVENT.TOOL_FAILED, { ...auditBase, target: nodeId, data: { error: exec.error } });
          return fail(exec.error || MCP_ERROR.INVALID_PARAMS, `adapter rejected ${name}`, { detail: exec.details || exec.detail || null });
        }
      } else {
        exec = { ok: true, simulated: true, method: rpcMethod, result: req.params };
      }
      this._audit(AUDIT_EVENT.TOOL_EXECUTED, { ...auditBase, target: nodeId, data: { action: req.params.action, simulated: Boolean(exec.simulated) } });
      return respond({ ok: true, node_id: nodeId, action: req.params.action, executed: true, simulated: Boolean(exec.simulated), result: exec });
    }

    return fail(MCP_ERROR.UNKNOWN_TOOL, `Unknown tool: ${name}`, { name });
  }
}

export function oauthMetadata({ issuer, resource } = {}) {
  return {
    authorizationServer: buildOAuthAuthorizationServerMetadata({ issuer, resource }),
    protectedResource: buildOAuthProtectedResourceMetadata({ issuer, resource }),
  };
}
