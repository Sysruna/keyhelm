// HTTP REST API handler for KeyHelm external WebRTC/snapshot/relay stream adapter.
// Control plane + optional SSO-gated HTTPS relay (`frame.jpg` & `action`) for outside-LAN access.
// Zero video bytes pass through EreOn.

const READ_ACTIONS = new Set(['status', 'capture', 'clipboard_get']);
const CONTROL_ACTIONS = new Set(['move', 'down', 'up', 'click', 'wheel', 'key', 'combo', 'type', 'clipboard_set', 'panic_release']);

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJson(req, maxBytes = 65_536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('body_too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function extractBearerOrQuery(req, url, body = {}) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const hdr = req.headers['x-keyhelm-ticket'];
  if (hdr) return String(hdr).trim();
  if (body.ticket) return String(body.ticket).trim();
  if (body.token) return String(body.token).trim();
  const qp = url.searchParams.get('ticket') || url.searchParams.get('token');
  if (qp) return qp.trim();
  if (body.query) {
    try {
      const sp = new URLSearchParams(String(body.query).replace(/^\?/, ''));
      const qt = sp.get('ticket') || sp.get('token');
      if (qt) return qt.trim();
    } catch { /* ignore */ }
  }
  return '';
}

function checkAdminHeader(req, requiredToken) {
  if (!requiredToken) return true;
  const auth = String(req.headers.authorization || '');
  const hdr = String(req.headers['x-keyhelm-token'] || '');
  const supplied = hdr || (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '');
  return supplied === requiredToken;
}

export async function forwardActionToRelay(hostView, ticket, body) {
  if (!hostView || !hostView.relayBaseUrl) {
    return { status: 503, data: { ok: false, error: 'relay_not_configured' } };
  }
  try {
    const resp = await fetch(`${hostView.relayBaseUrl}/agent/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ticket}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('image/')) {
      const buf = Buffer.from(await resp.arrayBuffer());
      return { status: resp.status, contentType: ct, raw: buf };
    }
    const data = await resp.json().catch(() => ({ ok: false, error: 'bad_relay_response' }));
    return { status: resp.status, data };
  } catch (err) {
    return { status: 502, data: { ok: false, error: 'relay_unreachable', detail: err?.message || '' } };
  }
}

export async function handleStreamsRequest({ req, res, url, streamAdapter, hostToken = process.env.KEYHELM_HOST_TOKEN || '' } = {}) {
  if (!url || !url.pathname || !streamAdapter) return false;
  const p = url.pathname;
  if (!p.startsWith('/api/streams')) return false;

  if (req.method === 'GET' && p === '/api/streams') {
    const hosts = streamAdapter.listHosts();
    sendJson(res, 200, { ok: true, count: hosts.length, hosts });
    return true;
  }

  if (req.method === 'POST' && p === '/api/streams/register') {
    if (!checkAdminHeader(req, hostToken)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return true;
    }
    try {
      const body = await readJson(req);
      const r = streamAdapter.registerHost(body);
      sendJson(res, r.ok ? 200 : 400, r);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
    return true;
  }

  if (req.method === 'POST' && p === '/api/streams/heartbeat') {
    if (!checkAdminHeader(req, hostToken)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return true;
    }
    try {
      const body = await readJson(req);
      const r = streamAdapter.heartbeatHost(body);
      sendJson(res, r.ok ? 200 : 404, r);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
    return true;
  }

  if (req.method === 'POST' && p === '/api/streams/tickets') {
    try {
      const body = await readJson(req);
      const r = streamAdapter.issueTicket(body);
      const code = r.ok ? 200
        : r.error === 'host_not_found' ? 404
          : r.error === 'viewer_scope_forbidden' || r.error === 'human_takeover_active' ? 403
            : r.error === 'lease_required' ? 409
              : 400;
      sendJson(res, code, r);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
    return true;
  }

  if (req.method === 'POST' && p === '/api/streams/tickets/verify') {
    try {
      const body = await readJson(req);
      const ticket = extractBearerOrQuery(req, url, body);
      const action = String(body.action || 'read').toLowerCase();
      if (action === 'publish' && hostToken && checkAdminHeader(req, hostToken)) {
        sendJson(res, 200, { ok: true, mode: 'host_token' });
        return true;
      }
      const requiredScope = action === 'publish' ? 'publish' : (body.requiredScope || (action === 'control' ? 'control' : 'view'));
      const nodeId = body.nodeId || body.path || null;
      const r = streamAdapter.verifyTicket({ ticket, nodeId, requiredScope });
      sendJson(res, r.status || (r.ok ? 200 : 401), r);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
    return true;
  }

  if (req.method === 'POST' && p === '/api/streams/takeover') {
    try {
      const body = await readJson(req);
      const r = streamAdapter.handleTakeover(body);
      // Best-effort immediate panic release on the host sidecar when fencing out
      if (r.ok && (body.action === 'human' || body.action === 'panic')) {
        const hv = streamAdapter.getHost(body.nodeId, null, { includeInternal: true });
        if (hv?.relayBaseUrl) {
          const htk = streamAdapter.issueTicket({ nodeId: hv.nodeId, actorId: body.actorId || 'human', role: 'human', ttlMs: 15_000 });
          if (htk.ok) forwardActionToRelay(hv, htk.ticket, { cmd: 'panic_release' }).catch(() => {});
        }
      }
      sendJson(res, r.ok ? 200 : 400, r);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
    return true;
  }

  // SSO-friendly HTTPS JPEG frame relay for outside-LAN access (zero bytes through EreOn)
  const frameMatch = p.match(/^\/api\/streams\/([a-zA-Z0-9._:-]{1,64})\/frame\.jpg$/);
  if (req.method === 'GET' && frameMatch) {
    const nodeId = frameMatch[1];
    const ticket = extractBearerOrQuery(req, url);
    const vr = streamAdapter.verifyTicket({ ticket, nodeId, requiredScope: 'view' });
    if (!vr.ok) {
      sendJson(res, vr.status || 401, vr);
      return true;
    }
    const hv = streamAdapter.getHost(nodeId, null, { includeInternal: true });
    if (!hv || !hv.relayBaseUrl) {
      sendJson(res, 404, { ok: false, error: 'host_relay_unavailable' });
      return true;
    }
    try {
      const resp = await fetch(`${hv.relayBaseUrl}/frame.jpg?ticket=${encodeURIComponent(ticket)}`, {
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) {
        sendJson(res, resp.status, { ok: false, error: 'upstream_frame_error', status: resp.status });
        return true;
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': resp.headers.get('content-type') || 'image/jpeg',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } catch (err) {
      sendJson(res, 502, { ok: false, error: 'host_unreachable', detail: err?.message || '' });
    }
    return true;
  }

  // Unified AI Agent & Relay Action API (ticket-gated, fenced, Korean UTF-8 ready)
  const actMatch = p.match(/^\/api\/streams\/([a-zA-Z0-9._:-]{1,64})\/action$/);
  if (req.method === 'POST' && actMatch) {
    const nodeId = actMatch[1];
    let body;
    try { body = await readJson(req); } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
      return true;
    }
    const cmd = String(body.cmd || '').trim();
    const isRead = READ_ACTIONS.has(cmd);
    const isControl = CONTROL_ACTIONS.has(cmd);
    if (!isRead && !isControl) {
      sendJson(res, 400, { ok: false, error: 'unsupported_cmd', allowed: [...READ_ACTIONS, ...CONTROL_ACTIONS] });
      return true;
    }
    const ticket = extractBearerOrQuery(req, url, body);
    const vr = streamAdapter.verifyTicket({ ticket, nodeId, requiredScope: isControl ? 'control' : 'view' });
    if (!vr.ok) {
      sendJson(res, vr.status || 401, vr);
      return true;
    }
    const hv = streamAdapter.getHost(nodeId, null, { includeInternal: true });
    if (!hv) {
      sendJson(res, 404, { ok: false, error: 'host_not_found' });
      return true;
    }
    const out = await forwardActionToRelay(hv, ticket, { ...body, cmd });
    if (out.raw) {
      res.writeHead(out.status, {
        'Content-Type': out.contentType || 'image/jpeg',
        'Content-Length': out.raw.length,
        'Cache-Control': 'no-store',
      });
      res.end(out.raw);
      return true;
    }
    sendJson(res, out.status, out.data);
    return true;
  }

  const evMatch = p.match(/^\/api\/streams\/([a-zA-Z0-9._:-]{1,64})\/events$/);
  if (req.method === 'GET' && evMatch) {
    const limit = url.searchParams.get('limit') || '50';
    sendJson(res, 200, { ok: true, nodeId: evMatch[1], events: streamAdapter.listEvents(evMatch[1], limit) });
    return true;
  }

  const hostMatch = p.match(/^\/api\/streams\/([a-zA-Z0-9._:-]{1,64})$/);
  if (req.method === 'GET' && hostMatch) {
    const h = streamAdapter.getHost(hostMatch[1]);
    sendJson(res, h ? 200 : 404, h ? { ok: true, host: h } : { ok: false, error: 'host_not_found' });
    return true;
  }

  return false;
}
