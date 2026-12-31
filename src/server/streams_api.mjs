// HTTP REST API handler for KeyHelm external WebRTC/snapshot stream adapter.
// Zero video bytes pass through these endpoints — control plane & ticket auth only.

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

function extractTicketFromVerifyBody(body = {}) {
  if (body.ticket) return String(body.ticket);
  if (body.token) return String(body.token);
  if (body.query) {
    try {
      const sp = new URLSearchParams(String(body.query).replace(/^\?/, ''));
      const qt = sp.get('ticket') || sp.get('token');
      if (qt) return qt;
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

  // Supports both KeyHelm direct verification and MediaMTX `authMethod: http` payload.
  if (req.method === 'POST' && p === '/api/streams/tickets/verify') {
    try {
      const body = await readJson(req);
      const ticket = extractTicketFromVerifyBody(body);
      const action = String(body.action || 'read').toLowerCase();
      // MediaMTX local loopback publish bypasses ticket only when explicitly allowed via hostToken header.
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
      sendJson(res, r.ok ? 200 : 400, r);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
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
