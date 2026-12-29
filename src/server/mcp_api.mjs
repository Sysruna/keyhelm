// MCP 2026-07-28 Streamable HTTP + 감사·안전 상태 API (P6-02 / P4-02)
// 브로커 HTTP 서버에서 호출되며, 처리했으면 true를 돌려준다.
import {
  MCP_PROTOCOL_VERSION,
  TOOL_PROFILE,
} from './mcp_router.mjs';
import { buildOAuthAuthorizationServerMetadata, buildOAuthProtectedResourceMetadata } from './zero_trust_policy.mjs';

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    ...extraHeaders,
  });
  res.end(text);
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  return JSON.parse(raw);
}

// ctx: { req, res, url, router }
export async function handleMcpRequest({ req, res, url, router } = {}) {
  if (!url || !url.pathname || !router) return false;
  const path = url.pathname;

  if (path === '/mcp') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed', stateless: true }, { Allow: 'POST' });
      return true;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'invalid_json', data: { error: 'INVALID_REQUEST' } } });
      return true;
    }
    const out = await router.handle({ headers: req.headers, body });
    const status = Number(out.http_status) || 200;
    const { http_status: _status, ...payload } = out;
    // 무상태 — Mcp-Session-Id 응답 헤더를 절대 내보내지 않는다.
    sendJson(res, status, payload);
    return true;
  }

  if (req.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
    const issuer = url.searchParams.get('issuer') || `http://${req.headers.host || '127.0.0.1'}`;
    sendJson(res, 200, buildOAuthAuthorizationServerMetadata({ issuer }));
    return true;
  }

  if (req.method === 'GET' && path === '/.well-known/oauth-protected-resource') {
    const issuer = url.searchParams.get('issuer') || `http://${req.headers.host || '127.0.0.1'}`;
    sendJson(res, 200, buildOAuthProtectedResourceMetadata({ issuer }));
    return true;
  }

  if (req.method === 'GET' && path === '/api/mcp/tools') {
    const profile = url.searchParams.get('profile') || TOOL_PROFILE.AGENT;
    const list = router.listTools(profile);
    sendJson(res, list.ok ? 200 : 400, list);
    return true;
  }

  if (req.method === 'GET' && path === '/api/mcp/sessions') {
    sendJson(res, 200, { ok: true, sessions: router.listSessions() });
    return true;
  }

  if (req.method === 'GET' && path === '/api/mcp/tasks') {
    sendJson(res, 200, { ok: true, tasks: Array.from(router.tasks.values()).map((t) => ({ ...t })) });
    return true;
  }

  if (req.method === 'GET' && path === '/api/audit') {
    const verify = router.audit.verify();
    const traceId = url.searchParams.get('trace_id');
    const limit = Number(url.searchParams.get('limit')) || 100;
    const entries = traceId ? router.audit.trace(traceId) : router.audit.list(limit);
    sendJson(res, 200, { ok: true, verify, count: router.audit.size, entries });
    return true;
  }

  if (req.method === 'GET' && path === '/api/fence') {
    const nodeId = url.searchParams.get('node_id');
    if (nodeId) {
      sendJson(res, 200, { ok: true, snapshot: router.fence.snapshot(nodeId) });
      return true;
    }
    sendJson(res, 200, { ok: true, nodes: router.fence.nodes.size });
    return true;
  }

  if (req.method === 'POST' && path === '/api/safety/takeover') {
    let body;
    try { body = await readBody(req); } catch { sendJson(res, 400, { ok: false, error: 'invalid_json' }); return true; }
    if (!body.node_id) { sendJson(res, 400, { ok: false, error: 'node_id_required' }); return true; }
    let out;
    if (body.action === 'request') out = router.humanRequest(body.node_id, body);
    else if (body.action === 'activity') out = router.humanActivity(body.node_id, body);
    else if (body.action === 'release') out = router.humanRelease(body.node_id, body);
    else if (body.action === 'tick') out = router.humanTick(body.node_id, body);
    else if (body.action === 'snapshot') out = { ok: true, snapshot: router.takeover.snapshot(body.node_id), packet: router.takeover.packet(body.node_id) };
    else { sendJson(res, 400, { ok: false, error: 'unknown_takeover_action' }); return true; }
    sendJson(res, 200, out);
    return true;
  }

  return false;
}
