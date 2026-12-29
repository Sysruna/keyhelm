// Adapters HTTP API — 계열 선언·Capability 협상·세션 시작·입력 주입 (P3-01)
// 브로커 요청 처리기에서 호출되며, 처리했으면 true를 돌려준다.
import { ADAPTER_FAMILY } from '../adapters/node_adapter.mjs';

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (!body) return {};
  return JSON.parse(body);
}

function packetSummary(packets) {
  return packets.map((packet) => ({
    msgType: packet[1],
    bytes: packet.length,
    hex: Buffer.from(packet).toString('hex'),
  }));
}

// ctx: { req, res, url, nodes, adapters }
export async function handleAdaptersRequest({ req, res, url, nodes, adapters } = {}) {
  if (!url || !url.pathname || !url.pathname.startsWith('/api/adapters')) return false;
  if (!adapters) {
    send(res, 503, { ok: false, error: 'adapter_registry_unavailable' });
    return true;
  }

  const path = url.pathname;

  if (req.method === 'GET' && path === '/api/adapters') {
    send(res, 200, {
      ok: true,
      families: adapters.families(),
      bound: adapters.list(),
      node_count: nodes ? nodes.size : 0,
    });
    return true;
  }

  if (req.method === 'GET' && path === '/api/adapters/defaults') {
    const family = url.searchParams.get('family') || ADAPTER_FAMILY.DESKTOP;
    const result = adapters.defaultsFor(family);
    send(res, result.ok ? 200 : 400, result.ok ? { ok: true, family, defaults: result.capabilities } : result);
    return true;
  }

  if (req.method !== 'POST') {
    send(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    send(res, 400, { ok: false, error: 'invalid_json' });
    return true;
  }

  if (path === '/api/adapters/negotiate') {
    const nodeRecord = nodes ? nodes.get(body.node_id) : null;
    const result = nodeRecord
      ? adapters.negotiate({ nodeRecord, client: body.client, plan: body.plan })
      : { ok: false, error: 'unknown_node', node_id: body.node_id ?? null };
    send(res, result.ok ? 200 : 404, result);
    return true;
  }

  if (path === '/api/adapters/session/start') {
    const nodeRecord = nodes ? nodes.get(body.node_id) : null;
    if (!nodeRecord) {
      send(res, 404, { ok: false, error: 'unknown_node', node_id: body.node_id ?? null });
      return true;
    }
    const negotiated = adapters.negotiate({ nodeRecord, client: body.client, plan: body.plan });
    if (!negotiated.ok) {
      send(res, 409, negotiated);
      return true;
    }
    let adapter = adapters.get(nodeRecord.node_id);
    if (!adapter) {
      const bindResult = adapters.bind({ nodeRecord });
      if (!bindResult.ok) {
        send(res, 409, bindResult);
        return true;
      }
      adapter = bindResult.adapter;
    }
    const started = await adapter.startSession(negotiated.config);
    if (!started.ok) {
      send(res, 409, started);
      return true;
    }
    send(res, 200, {
      ok: true,
      node_id: nodeRecord.node_id,
      family: adapter.family,
      config: adapter.getConfig(),
      downgrades: negotiated.downgrades,
      packets: packetSummary(adapter.drain()),
    });
    return true;
  }

  if (path === '/api/adapters/input') {
    const adapter = adapters.get(body.node_id);
    if (!adapter) {
      send(res, 404, { ok: false, error: 'session_not_bound', node_id: body.node_id ?? null });
      return true;
    }
    const result = adapter.injectInput(body.event);
    send(res, result.accepted ? 200 : 409, { ...result, packets: packetSummary(adapter.drain()) });
    return true;
  }

  if (path === '/api/adapters/release') {
    const adapter = adapters.get(body.node_id);
    if (!adapter) {
      send(res, 404, { ok: false, error: 'session_not_bound', node_id: body.node_id ?? null });
      return true;
    }
    const result = adapter.releaseAllInputs();
    send(res, 200, { ok: true, ...result, packets: packetSummary(adapter.drain()) });
    return true;
  }

  if (path === '/api/adapters/session/stop') {
    const adapter = adapters.get(body.node_id);
    if (!adapter) {
      send(res, 404, { ok: false, error: 'session_not_bound', node_id: body.node_id ?? null });
      return true;
    }
    const reason = body.reason || 'api_stop';
    const result = await adapter.stopSession(reason);
    const packets = packetSummary(adapter.drain());
    await adapters.unbind(body.node_id, reason);
    send(res, 200, { ok: true, ...result, packets });
    return true;
  }

  send(res, 404, { ok: false, error: 'not_found', path });
  return true;
}
