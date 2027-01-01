import fs from "node:fs"; import path from "node:path";
import http from 'node:http';
import { URL, fileURLToPath } from 'node:url';
import { decodePacket, encodePacket, MSG_TYPE } from '../protocol/framing.mjs';
import { GovernorRegistry } from './governor.mjs';
import { acceptWebSocket, encodeWsFrame } from '../protocol/ws.mjs';
import { LeaseManager } from './lease_manager.mjs';
import { InputFailsafe } from './input_failsafe.mjs';
import { createAdapterRegistry } from '../adapters/registry.mjs';
import { handleAdaptersRequest } from './adapters_api.mjs';
import { handleBridgesRequest } from './bridges_api.mjs';
import { McpRouter } from './mcp_router.mjs';
import { handleMcpRequest } from './mcp_api.mjs';
import { ConnectionStore, LayoutStore, handleVncApiRequest } from './vnc_store.mjs';
import { createVncProxySession } from './vnc_proxy.mjs';
import { createSshProxySession } from './ssh_proxy.mjs';
import { createRdpProxySession } from './rdp_proxy.mjs';
import { StreamAdapter } from './stream_adapter.mjs';
import { handleStreamsRequest } from './streams_api.mjs';
import { handleAssistantRequest } from './assistant_api.mjs';

export function createBrokerServer({ port = 8806, host = '127.0.0.1', leaseTtlMs = 10000, dataDir = process.env.KEYHELM_DATA_DIR, llmConfig } = {}) {
  const nodes = new Map();
  // VNC connection profiles & wall layouts persist outside the repo (mode 0600).
  const connections = new ConnectionStore({ dataDir });
  const layouts = new LayoutStore({ dataDir });
  const vncSessions = new Set();
  const wsRooms = new Map();
  const adapters = createAdapterRegistry();
  const governorRegistry = new GovernorRegistry();
  const failsafe = new InputFailsafe();
  const mcpRouter = new McpRouter({ adapters, nodes });
  let sessionSeq = 1;

  function getRoom(nodeId) {
    let room = wsRooms.get(nodeId);
    if (!room) {
      room = { node: null, clients: new Set(), relayBytesTx: 0, relayBytesRx: 0 };
      wsRooms.set(nodeId, room);
    }
    return room;
  }

  function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) { reject(e); }
      });
      req.on('error', reject);
    });
  }

  const leaseManager = new LeaseManager({
    defaultTtlMs: leaseTtlMs,
    onRevoke: ({ nodeId, actorId, reason }) => {
      const room = wsRooms.get(nodeId);
      if (room && room.node && !room.node.closed) {
        const pkts = failsafe.releaseAll(`${nodeId}:${actorId}`, reason || 'lease_revoked');
        for (const pkt of pkts) {
          room.node.sendBinary(pkt);
          room.relayBytesTx += pkt.length;
        }
      }
      if (room) {
        const msg = JSON.stringify({ type: 'lease_revoked', nodeId, actorId, reason });
        for (const c of room.clients) {
          if (!c.ws.closed) c.ws.socket?.write?.(encodeWsFrame(0x1, Buffer.from(msg, 'utf8')));
        }
      }
    },
  });
  const streamAdapter = new StreamAdapter({ leaseManager });
  if (process.env.KEYHELM_SEED_HOSTS) {
    try {
      const seeds = JSON.parse(process.env.KEYHELM_SEED_HOSTS);
      if (Array.isArray(seeds)) {
        for (const s of seeds) streamAdapter.registerHost({ ...s, initialOffline: true });
      }
    } catch { /* ignore malformed seed env */ }
  }
  const pollTimer = setInterval(() => { streamAdapter.pollSeededHosts().catch(() => {}); }, 15_000);
  pollTimer.unref?.();
  if (process.env.KEYHELM_SEED_HOSTS) streamAdapter.pollSeededHosts().catch(() => {});
  const sweepTimer = setInterval(() => leaseManager.sweepExpired(), 1000);
  sweepTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/ready')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ok', service: 'KeyHelm-Broker', version: '0.2.2', nodeCount: nodes.size }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/.well-known/sysruna-service.json') {
      const fp = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../manifest/sysruna-service.json');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(fs.readFileSync(fp));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/llms.txt') {
      const fp = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../llms.txt');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(fs.readFileSync(fp));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/nodes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, nodes: [...nodes.values()] }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      const rooms = [...wsRooms.entries()].map(([nodeId, room]) => ({
        nodeId,
        nodeConnected: Boolean(room.node && !room.node.closed),
        clients: [...room.clients].map((c) => ({
          sessionId: c.sessionId,
          role: c.role,
          held: failsafe.getHeldCounts(c.sessionId),
        })),
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms, releaseHistory: failsafe.releaseHistory }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/nodes/register') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          if (!data.node_id || !data.adapter_family) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'node_id and adapter_family required' }));
            return;
          }
          const adapterCheck = adapters.validateRegistration(data);
      if (!adapterCheck.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: adapterCheck.error, known: adapterCheck.known }));
        return;
      }
      const record = {
            node_id: data.node_id,
            adapter_family: data.adapter_family,
            capabilities: adapterCheck.capabilities,
            registered_at: new Date().toISOString(),
          };
          nodes.set(record.node_id, record);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, node: record }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
        }
      });
      return;
    }

    const pName = new URL(req.url || "/", "http://localhost").pathname;
    const STATIC_WEB = {
      '/': 'index.html',
      '/console': 'index.html',
      '/app.js': 'app.js',
      '/worker.js': 'worker.js',
      '/protocol.js': 'protocol.js',
      '/input_capture.js': 'input_capture.js',
      '/rfb_client.js': 'rfb_client.js',
      '/ssh_term.js': 'ssh_term.js',
      '/stream_tile.js': 'stream_tile.js',
      '/vkbd_chat.js': 'vkbd_chat.js',
      '/stream': 'stream.html',
      '/stream.js': 'stream.js',
    };
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_WEB, pName)) {
      const fName = STATIC_WEB[pName];
      const ct = fName.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8';
      const fp = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web', fName);
      res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(fp));
      return;
    }
    if (await handleVncApiRequest({ req, res, url, connections, layouts })) return;
    if (req.method === 'GET' && url.pathname === '/api/leases') {
      return sendJson(res, 200, { ok: true, leases: leaseManager.listLeases() });
    }
    if (req.method === 'POST' && url.pathname === '/api/leases/acquire') {
      try {
        const body = await readJson(req);
        const r = leaseManager.acquireLease(body);
        return sendJson(res, r.ok ? 200 : 409, r);
      } catch { return sendJson(res, 400, { ok: false, error: 'invalid_json' }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/leases/heartbeat') {
      try {
        const body = await readJson(req);
        const r = leaseManager.heartbeat(body);
        return sendJson(res, r.ok ? 200 : 409, r);
      } catch { return sendJson(res, 400, { ok: false, error: 'invalid_json' }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/leases/release') {
      try {
        const body = await readJson(req);
        const r = leaseManager.releaseLease(body);
        return sendJson(res, r.ok ? 200 : 409, r);
      } catch { return sendJson(res, 400, { ok: false, error: 'invalid_json' }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/governor') {
      const nodeId = url.searchParams.get('nodeId');
      if (nodeId) {
        const snap = governorRegistry.getSnapshot(nodeId);
        return sendJson(res, snap ? 200 : 404, snap || { error: 'not_found' });
        }
      return sendJson(res, 200, { nodes: governorRegistry.listSnapshots() });
    }
    if (req.method === 'POST' && url.pathname === '/api/governor/telemetry') {
      const body = await readJson(req);
      const nodeId = body.nodeId || 'default';
      const govRes = governorRegistry.ingest(nodeId, body);
      return sendJson(res, 200, govRes);
    }
    if (req.method === 'GET' && url.pathname === '/api/telemetry') {
      const rooms = [];
      for (const [nodeId, room] of wsRooms.entries()) {
        rooms.push({
          nodeId,
          nodeConnected: Boolean(room.node && !room.node.closed),
          clientCount: room.clients.size,
          relayBytesTx: room.relayBytesTx,
          relayBytesRx: room.relayBytesRx,
          lease: leaseManager.getLease(nodeId),
        });
      }
      return sendJson(res, 200, { ok: true, ts: Date.now(), rooms, leases: leaseManager.listLeases() });
    }
    if (await handleStreamsRequest({ req, res, url, streamAdapter })) return;
    if (await handleAssistantRequest({ req, res, url, llmConfig })) return;
    if (await handleBridgesRequest({ req, res, url, nodes, adapters })) return;
    if (await handleAdaptersRequest({ req, res, url, nodes, adapters })) return;
    if (await handleMcpRequest({ req, res, url, router: mcpRouter })) return;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/api/vnc-proxy') {
      const id = url.searchParams.get('id') || url.searchParams.get('connectionId') || '';
      const conn = connections.getWithSecret(id);
      if (!conn) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if ((conn.protocol || 'vnc') !== 'vnc') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const vp = url.searchParams.get('viewOnly');
      const viewOnly = vp === null ? conn.viewOnly !== false : !(vp === '0' || vp === 'false');
      const ws = acceptWebSocket(req, socket);
      if (!ws) return;
      const session = createVncProxySession({ ws, connection: conn, viewOnly });
      vncSessions.add(session);
      ws.on('close', () => vncSessions.delete(session));
      return;
    }
    if (url.pathname === '/api/ssh-proxy') {
      const id = url.searchParams.get('id') || url.searchParams.get('connectionId') || '';
      const conn = connections.getWithSecret(id);
      if (!conn) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if ((conn.protocol || '') !== 'ssh') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const ws = acceptWebSocket(req, socket);
      if (!ws) return;
      const cols = Number(url.searchParams.get('cols') || 100);
      const rows = Number(url.searchParams.get('rows') || 30);
      const session = createSshProxySession({ ws, connection: conn, dataDir: connections.dataDir, cols, rows });
      vncSessions.add(session);
      ws.on('close', () => vncSessions.delete(session));
      return;
    }
    if (url.pathname === '/api/rdp-proxy') {
      const id = url.searchParams.get('id') || url.searchParams.get('connectionId') || '';
      const conn = connections.getWithSecret(id);
      if (!conn) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if ((conn.protocol || '') !== 'rdp') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const vp = url.searchParams.get('viewOnly');
      const viewOnly = vp === null ? conn.viewOnly !== false : !(vp === '0' || vp === 'false');
      const ws = acceptWebSocket(req, socket);
      if (!ws) return;
      const session = createRdpProxySession({ ws, connection: conn, viewOnly });
      vncSessions.add(session);
      ws.on('close', () => vncSessions.delete(session));
      return;
    }
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const nodeId = url.searchParams.get('nodeId') || url.searchParams.get('node_id') || 'default';
    const actorId = url.searchParams.get('actorId') || url.searchParams.get('actor_id') || 'anon';
    const ftRaw = url.searchParams.get('fencingToken') || url.searchParams.get('fencing_token');
    const fencingToken = ftRaw !== null ? Number(ftRaw) : undefined;
    const role = url.searchParams.get('role') || 'controller';
    const sessionId = url.searchParams.get('session_id') || `sess_${sessionSeq++}`;
    const ws = acceptWebSocket(req, socket);
    if (!ws) return;

    const room = getRoom(nodeId);

    if (role === 'node') {
      room.node = ws;
      ws.on('binary', (bytes) => {
      let pkt;
      try { pkt = decodePacket(bytes); } catch { return; }
        room.relayBytesRx += bytes.length;
      if (pkt.msgType === MSG_TYPE.TELEMETRY) {
        try {
          const m = JSON.parse(Buffer.from(pkt.payload).toString('utf8'));
          const gRes = governorRegistry.ingest(nodeId, m);
          if (gRes.changed) {
            const gp = encodePacket({
              msgType: MSG_TYPE.TELEMETRY,
              seqNo: pkt.seqNo,
              ptsUs: pkt.ptsUs,
              payload: Buffer.from(JSON.stringify({
                type: 'GOVERNOR_PROFILE',
                nodeId,
                tier: gRes.currentTier,
                profile: gRes.profile,
                reason: gRes.reason,
                })),
              });
            if (room.node && !room.node.closed) room.node.sendBinary(gp);
            for (const c of room.clients) { if (!c.ws.closed) c.ws.sendBinary(gp); }
            }
          } catch {}
        }
        for (const client of room.clients) {
          if (!client.ws.closed) client.ws.sendBinary(bytes);
        }
      });
      ws.on('close', () => {
        if (room.node === ws) room.node = null;
      });
      return;
    }

    const clientEntry = { ws, role, sessionId };
    room.clients.add(clientEntry);

    ws.on('binary', (bytes) => {
      let packet;
      try { packet = decodePacket(bytes); } catch { return; }
      if (packet.msgType === MSG_TYPE.TELEMETRY) {
        try {
          const m = JSON.parse(packet.payload.toString('utf8'));
          const gRes = governorRegistry.ingest(nodeId, m);
          if (gRes.changed) {
            const gp = encodePacket({
              msgType: MSG_TYPE.TELEMETRY,
              seqNo: packet.seqNo,
              ptsUs: packet.ptsUs,
              payload: Buffer.from(JSON.stringify({
                type: 'GOVERNOR_PROFILE',
                nodeId,
                tier: gRes.currentTier,
                profile: gRes.profile,
                reason: gRes.reason,
                })),
              });
            if (room.node && !room.node.closed) room.node.sendBinary(gp);
            for (const c of room.clients) { if (!c.ws.closed) c.ws.sendBinary(gp); }
            }
          } catch {}
        return;
        }
      const check = leaseManager.validateInput({ nodeId, actorId, role, fencingToken });
      if (!check.allowed) {
        const msg = JSON.stringify({ type: 'input_rejected', reason: check.reason, detail: check });
        ws.socket?.write?.(encodeWsFrame(0x1, Buffer.from(msg, 'utf8')));
        return;
      }
      if (
        packet.msgType === MSG_TYPE.INPUT_KEY ||
        packet.msgType === MSG_TYPE.INPUT_MOUSE ||
        packet.msgType === MSG_TYPE.KEY_RELEASE_ALL
      ) {
        failsafe.trackPacket(sessionId, nodeId, packet);
      }
      if (room.node && !room.node.closed) { room.node.sendBinary(bytes); room.relayBytesTx += bytes.length; }
    });

    ws.on('close', () => {
      room.clients.delete(clientEntry);
      if (role !== 'viewer') {
        const releasePackets = failsafe.releaseAll(sessionId, 'ws_disconnect');
        if (room.node && !room.node.closed) {
          for (const pkt of releasePackets) room.node.sendBinary(pkt);
        }
      }
    });
  });

  return {
    server,
    leaseManager,
    nodes,
    adapters,
    failsafe,
    mcpRouter,
    streamAdapter,
    connections,
    layouts,
    vncSessions,
    listen: () => new Promise((resolve) => server.listen(port, host, () => resolve(server.address()))),
    close: () => new Promise((resolve) => { clearInterval(pollTimer); clearInterval(sweepTimer); for (const s of vncSessions) { try { s.close(); } catch {} } vncSessions.clear(); for (const r of wsRooms.values()) { r.node?.close(); for (const c of r.clients) c.ws.close(); } server.closeAllConnections?.(); server.close(() => resolve()); setTimeout(resolve, 20); }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.KEYHELM_PORT || process.env.PORT || 8806);
  const host = process.env.KEYHELM_HOST || process.env.HOST || '127.0.0.1';
  const broker = createBrokerServer({ port, host });
  broker.listen().then((addr) => {
    console.log(`KeyHelm broker listening on http://${host}:${addr.port}`);
  });
}
export const createBroker = createBrokerServer;
