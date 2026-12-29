// Bridges API — pi4 아웃바운드 External Video/HID Bridge 의 접속·하트비트·프레임 통지 (P3-02)
// 브리지는 서버로 먼저 접속(아웃바운드)해 hello 로 링크를 열고, 하트비트로 살아 있음을 알린다.
// 링크가 STALE 이면 어댑터가 입력을 잠그므로, 여기서는 상태만 정확히 반영한다.
import { ADAPTER_FAMILY } from '../adapters/node_adapter.mjs';
import { BRIDGE_LINK_STATE } from '../adapters/external_bridge_adapter.mjs';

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

function linkView(adapter, nodeRecord) {
  return {
    node_id: adapter ? adapter.nodeId : nodeRecord.node_id,
    family: ADAPTER_FAMILY.EXTERNAL_BRIDGE,
    link: adapter ? adapter.getLink() : { state: BRIDGE_LINK_STATE.OFFLINE },
    session: adapter ? adapter.getState() : 'UNBOUND',
    frames: adapter ? adapter.getStats().frames : { frames: 0, bytes: 0, seq: 0 },
  };
}

// ctx: { req, res, url, nodes, adapters }
export async function handleBridgesRequest({ req, res, url, nodes, adapters } = {}) {
  if (!url || !url.pathname || !url.pathname.startsWith('/api/bridges')) return false;
  if (!adapters) {
    send(res, 503, { ok: false, error: 'adapter_registry_unavailable' });
    return true;
  }

  const path = url.pathname;

  if (req.method === 'GET' && path === '/api/bridges') {
    const list = [];
    if (nodes) {
      for (const nodeRecord of nodes.values()) {
        if (nodeRecord.adapter_family !== ADAPTER_FAMILY.EXTERNAL_BRIDGE) continue;
        list.push(linkView(adapters.get(nodeRecord.node_id), nodeRecord));
      }
    }
    send(res, 200, { ok: true, bridges: list, link_states: Object.values(BRIDGE_LINK_STATE) });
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

  const nodeRecord = nodes && body.node_id ? nodes.get(body.node_id) : null;
  const looksLikeBridgeEndpoint = ['/api/bridges/hello', '/api/bridges/heartbeat', '/api/bridges/frame'].includes(path);

  if (looksLikeBridgeEndpoint) {
    if (!body.node_id) {
      send(res, 400, { ok: false, error: 'node_id_required' });
      return true;
    }
    if (!nodeRecord) {
      send(res, 404, { ok: false, error: 'unknown_node', node_id: body.node_id });
      return true;
    }
    if (nodeRecord.adapter_family !== ADAPTER_FAMILY.EXTERNAL_BRIDGE) {
      send(res, 409, { ok: false, error: 'not_external_bridge', adapter_family: nodeRecord.adapter_family });
      return true;
    }
  }

  if (path === '/api/bridges/hello') {
    let adapter = adapters.get(body.node_id);
    if (!adapter) {
      const bindResult = adapters.bind({ nodeRecord });
      if (!bindResult.ok) {
        send(res, 409, bindResult);
        return true;
      }
      adapter = bindResult.adapter;
    }
    const result = adapter.attach({
      bridgeId: body.bridge_id,
      agentVersion: body.agent_version ?? null,
      endpoint: body.endpoint ?? null,
      now: Number.isFinite(Number(body.now)) ? Number(body.now) : null,
    });
    if (!result.ok) {
      send(res, 409, result);
      return true;
    }
    send(res, 200, {
      ok: true,
      node_id: body.node_id,
      link: result.link,
      resumed: result.resumed,
      heartbeat_ms: adapter.heartbeatMs,
      link_timeout_ms: adapter.linkTimeoutMs,
      next_reconnect_ms: adapter.nextReconnectDelayMs(),
      packets: packetSummary(adapter.drain()),
    });
    return true;
  }

  if (path === '/api/bridges/heartbeat') {
    const adapter = adapters.get(body.node_id);
    if (!adapter) {
      send(res, 404, { ok: false, error: 'bridge_not_linked', node_id: body.node_id });
      return true;
    }
    const result = adapter.heartbeat({
      bridgeId: body.bridge_id,
      fps: body.fps ?? null,
      rttMs: body.rtt_ms ?? null,
      now: Number.isFinite(Number(body.now)) ? Number(body.now) : null,
    });
    send(res, result.ok ? 200 : 409, { ...result, packets: packetSummary(adapter.drain()) });
    return true;
  }

  if (path === '/api/bridges/frame') {
    const adapter = adapters.get(body.node_id);
    if (!adapter) {
      send(res, 404, { ok: false, error: 'bridge_not_linked', node_id: body.node_id });
      return true;
    }
    const result = adapter.ingestFrame({
      bytes: body.bytes ?? 0,
      tiles: body.tiles ?? 0,
      lossless: Boolean(body.lossless),
      keyframe: body.keyframe !== false,
      ptsUs: body.pts_us ?? 0,
      now: Number.isFinite(Number(body.now)) ? Number(body.now) : null,
    });
    send(res, result.ok ? 200 : 409, { ...result, packets: packetSummary(adapter.drain()) });
    return true;
  }

  if (path === '/api/bridges/tick') {
    const adapter = body.node_id ? adapters.get(body.node_id) : null;
    if (body.node_id && !adapter) {
      send(res, 404, { ok: false, error: 'bridge_not_linked', node_id: body.node_id });
      return true;
    }
    const now = Number.isFinite(Number(body.now)) ? Number(body.now) : null;
    const targets = adapter ? [adapter] : adapters.list()
      .filter((entry) => entry.family === ADAPTER_FAMILY.EXTERNAL_BRIDGE)
      .map((entry) => adapters.get(entry.nodeId));
    const results = targets.filter(Boolean).map((target) => ({
      node_id: target.nodeId,
      ...target.tick(now),
      packets: packetSummary(target.drain()),
    }));
    send(res, 200, { ok: true, results });
    return true;
  }

  if (path === '/api/bridges/close') {
    const adapter = adapters.get(body.node_id);
    if (!adapter) {
      send(res, 404, { ok: false, error: 'bridge_not_linked', node_id: body.node_id });
      return true;
    }
    const result = adapter.detach({ reason: body.reason || 'bridge_close', now: Number.isFinite(Number(body.now)) ? Number(body.now) : null });
    const packets = packetSummary(adapter.drain());
    await adapters.unbind(body.node_id, body.reason || 'bridge_close');
    send(res, result.ok ? 200 : 409, { ...result, packets });
    return true;
  }

  send(res, 404, { ok: false, error: 'not_found', path });
  return true;
}
