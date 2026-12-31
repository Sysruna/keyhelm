// VNC connection profile & wall layout persistence (runtime data lives OUTSIDE the
// repository: <dataDir>/connections.json and <dataDir>/layouts.json, mode 0600).
// Passwords are stored only on disk for the proxy's server-side VNC authentication;
// they are never returned by the API and never written to logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_VNC_PORT = 5900;
export const DEFAULT_PORTS = Object.freeze({ vnc: 5900, ssh: 22, rdp: 3389 });
export const SUPPORTED_PROTOCOLS = Object.freeze(['vnc', 'ssh', 'rdp']);
export const SUPPORTED_AUTH_TYPES = Object.freeze(['password', 'key']);

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_TEXT = 1024;
const MAX_LAYOUT_BYTES = 256 * 1024;

export function defaultDataDir() {
  return process.env.KEYHELM_DATA_DIR || path.join(os.homedir(), 'keyhelm-run', 'data');
}

function writePrivateJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  try { fs.chmodSync(dir, DIR_MODE); } catch {}
  const body = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, body, { mode: FILE_MODE });
  try { fs.chmodSync(tmp, FILE_MODE); } catch {}
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, FILE_MODE); } catch {}
}

function readJsonFile(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function cleanText(value, max = MAX_TEXT) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

export function sanitizeConnection(raw) {
  const protocol = SUPPORTED_PROTOCOLS.includes(raw.protocol) ? raw.protocol : 'vnc';
  return {
    id: raw.id,
    name: raw.name || '',
    protocol,
    host: raw.host || '',
    port: Number(raw.port) || DEFAULT_PORTS[protocol] || DEFAULT_VNC_PORT,
    username: raw.username || '',
    domain: raw.domain || '',
    authType: raw.authType === 'key' ? 'key' : 'password',
    ignoreCert: raw.ignoreCert !== false,
    viewOnly: raw.viewOnly !== false,
    group: raw.group || '',
    note: raw.note || '',
    hasPassword: Boolean(raw.password),
    hasPrivateKey: Boolean(raw.privateKey),
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

function validateNumberPort(value, { required = false, fallback = DEFAULT_VNC_PORT } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) return { error: 'port required' };
    return { value: fallback };
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return { error: 'port must be an integer 1-65535' };
  return { value: n };
}

function validateHost(value) {
  const host = cleanText(value, 255);
  if (!host) return { error: 'host required' };
  if (/[\s/\\]/.test(host)) return { error: 'host must be a hostname or IP address' };
  return { value: host };
}

export class ConnectionStore {
  constructor({ dataDir, filePath } = {}) {
    this.dataDir = dataDir || defaultDataDir();
    this.filePath = filePath || path.join(this.dataDir, 'connections.json');
  }

  _readAll() {
    const data = readJsonFile(this.filePath, null);
    if (!data) return [];
    if (Array.isArray(data)) return data.filter((x) => x && typeof x === 'object');
    if (Array.isArray(data.connections)) return data.connections.filter((x) => x && typeof x === 'object');
    return [];
  }

  _writeAll(connections) {
    writePrivateJson(this.filePath, { version: 1, connections });
  }

  list() {
    return this._readAll().map(sanitizeConnection);
  }

  get(id) {
    const raw = this.getWithSecret(id);
    return raw ? sanitizeConnection(raw) : null;
  }

  // Internal use only (VNC proxy): includes the stored password.
  getWithSecret(id) {
    if (!id) return null;
    const found = this._readAll().find((c) => c.id === id);
    return found ? { ...found } : null;
  }

  create(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'invalid_body' };
    const host = validateHost(input.host);
    if (host.error) return { ok: false, error: host.error };
    const protocol = cleanText(input.protocol || 'vnc', 32).toLowerCase() || 'vnc';
    if (!SUPPORTED_PROTOCOLS.includes(protocol)) return { ok: false, error: `unsupported_protocol:${protocol}` };
    const defPort = DEFAULT_PORTS[protocol] || DEFAULT_VNC_PORT;
    const port = validateNumberPort(input.port === undefined || input.port === '' ? defPort : input.port, { fallback: defPort });
    if (port.error) return { ok: false, error: port.error };

    const all = this._readAll();
    let id;
    do { id = `conn_${crypto.randomBytes(4).toString('hex')}`; } while (all.some((c) => c.id === id));
    const now = new Date().toISOString();
    const password = typeof input.password === 'string' && input.password.length > 0 ? input.password : null;
    const privateKey = typeof input.privateKey === 'string' && input.privateKey.trim().length > 0
      ? `${input.privateKey.replace(/\r\n/g, '\n').trimEnd()}\n`
      : null;
    const authType = input.authType === 'key' ? 'key' : 'password';
    const record = {
      id,
      name: cleanText(input.name, 120) || host.value,
      protocol,
      host: host.value,
      port: port.value,
      username: cleanText(input.username, 120),
      domain: cleanText(input.domain, 120),
      authType,
      ignoreCert: input.ignoreCert === undefined ? true : Boolean(input.ignoreCert),
      password,
      privateKey,
      viewOnly: input.viewOnly === undefined ? (protocol !== 'ssh') : Boolean(input.viewOnly),
      group: cleanText(input.group, 80),
      note: cleanText(input.note, 500),
      createdAt: now,
      updatedAt: now,
    };
    all.push(record);
    this._writeAll(all);
    return { ok: true, connection: sanitizeConnection(record) };
  }

  update(id, patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: 'invalid_body' };
    const all = this._readAll();
    const idx = all.findIndex((c) => c.id === id);
    if (idx < 0) return { ok: false, error: 'not_found' };
    const cur = all[idx];
    const next = { ...cur };

    if (patch.host !== undefined) {
      const host = validateHost(patch.host);
      if (host.error) return { ok: false, error: host.error };
      next.host = host.value;
    }
    if (patch.port !== undefined) {
      const port = validateNumberPort(patch.port, { required: true });
      if (port.error) return { ok: false, error: port.error };
      next.port = port.value;
    }
    if (patch.protocol !== undefined) {
      const protocol = cleanText(patch.protocol, 32).toLowerCase();
      if (!SUPPORTED_PROTOCOLS.includes(protocol)) return { ok: false, error: `unsupported_protocol:${protocol}` };
      next.protocol = protocol;
    }
    if (patch.name !== undefined) next.name = cleanText(patch.name, 120) || next.host;
    if (patch.username !== undefined) next.username = cleanText(patch.username, 120);
    if (patch.domain !== undefined) next.domain = cleanText(patch.domain, 120);
    if (patch.authType !== undefined) next.authType = patch.authType === 'key' ? 'key' : 'password';
    if (patch.ignoreCert !== undefined) next.ignoreCert = Boolean(patch.ignoreCert);
    if (patch.viewOnly !== undefined) next.viewOnly = Boolean(patch.viewOnly);
    if (patch.group !== undefined) next.group = cleanText(patch.group, 80);
    if (patch.note !== undefined) next.note = cleanText(patch.note, 500);

    // Password / privateKey rules: empty/omitted keeps existing secret; a new non-empty
    // value replaces it; clearPassword / clearPrivateKey explicitly removes it.
    if (patch.clearPassword === true) next.password = null;
    else if (typeof patch.password === 'string' && patch.password.length > 0) next.password = patch.password;
    if (patch.clearPrivateKey === true) next.privateKey = null;
    else if (typeof patch.privateKey === 'string' && patch.privateKey.trim().length > 0) {
      next.privateKey = `${patch.privateKey.replace(/\r\n/g, '\n').trimEnd()}\n`;
    }

    next.updatedAt = new Date().toISOString();
    all[idx] = next;
    this._writeAll(all);
    return { ok: true, connection: sanitizeConnection(next) };
  }

  remove(id) {
    const all = this._readAll();
    const idx = all.findIndex((c) => c.id === id);
    if (idx < 0) return { ok: false, error: 'not_found' };
    all.splice(idx, 1);
    this._writeAll(all);
    return { ok: true, id };
  }
}

export class LayoutStore {
  constructor({ dataDir, filePath } = {}) {
    this.dataDir = dataDir || defaultDataDir();
    this.filePath = filePath || path.join(this.dataDir, 'layouts.json');
  }

  get() {
    const data = readJsonFile(this.filePath, null);
    if (!data || typeof data !== 'object') return { ok: true, layout: null };
    return { ok: true, layout: data };
  }

  save(layout) {
    if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return { ok: false, error: 'invalid_body' };
    const body = JSON.stringify(layout);
    if (Buffer.byteLength(body) > MAX_LAYOUT_BYTES) return { ok: false, error: 'layout_too_large' };
    if (layout.wall && typeof layout.wall === 'object') {
      if (layout.wall.tiles !== undefined && !Array.isArray(layout.wall.tiles)) return { ok: false, error: 'tiles must be an array' };
      if (layout.wall.tiles && layout.wall.tiles.length > 64) return { ok: false, error: 'too_many_tiles' };
    }
    const record = { version: 1, savedAt: new Date().toISOString(), ...layout };
    writePrivateJson(this.filePath, record);
    return { ok: true, layout: record };
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('payload_too_large'), { code: 'too_large' })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch { reject(Object.assign(new Error('invalid_json'), { code: 'invalid_json' })); }
    });
    req.on('error', reject);
  });
}

export async function handleVncApiRequest({ req, res, url, connections, layouts }) {
  const p = url.pathname;
  if (p !== '/api/connections' && !p.startsWith('/api/connections/') && p !== '/api/layouts') return false;

  if (p === '/api/connections') {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, connections: connections.list() });
      return true;
    }
    if (req.method === 'POST') {
      let body;
      try { body = await readJson(req); } catch { sendJson(res, 400, { ok: false, error: 'invalid_json' }); return true; }
      const r = connections.create(body);
      sendJson(res, r.ok ? 201 : 400, r);
      return true;
    }
    res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
    return true;
  }

  if (p === '/api/layouts') {
    if (req.method === 'GET') {
      sendJson(res, 200, layouts.get());
      return true;
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      let body;
      try { body = await readJson(req, MAX_LAYOUT_BYTES + 1024); } catch (e) {
        sendJson(res, e.code === 'too_large' ? 413 : 400, { ok: false, error: e.code || 'invalid_json' });
        return true;
      }
      const r = layouts.save(body);
      sendJson(res, r.ok ? 200 : 400, r);
      return true;
    }
    res.writeHead(405, { Allow: 'GET, PUT, POST', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
    return true;
  }

  // /api/connections/:id(/rdp-file)
  const rest = p.slice('/api/connections/'.length);
  const segs = rest.split('/');
  const id = decodeURIComponent(segs[0] || '');
  const sub = segs[1] || '';
  if (!id) { sendJson(res, 404, { ok: false, error: 'not_found' }); return true; }

  if (sub === 'rdp-file' && req.method === 'GET') {
    const c = connections.get(id);
    if (!c) { sendJson(res, 404, { ok: false, error: 'not_found' }); return true; }
    if (c.protocol !== 'rdp') { sendJson(res, 400, { ok: false, error: 'not_rdp_connection' }); return true; }
    const addr = c.port && c.port !== 3389 ? `${c.host}:${c.port}` : c.host;
    const lines = [
      'screen mode id:i:2',
      'use multimon:i:0',
      'session bpp:i:24',
      'compression:i:1',
      `full address:s:${addr}`,
      'prompt for credentials:i:1',
      'authentication level:i:2',
      'enablecredsspsupport:i:1',
      'redirectclipboard:i:1',
    ];
    if (c.username) lines.push(`username:s:${c.domain ? `${c.domain}\\${c.username}` : c.username}`);
    const body = `${lines.join('\r\n')}\r\n`;
    const safeName = (c.name || c.host || 'remote').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'remote';
    res.writeHead(200, {
      'Content-Type': 'application/x-rdp; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeName}.rdp"`,
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return true;
  }

  if (req.method === 'GET') {
    const c = connections.get(id);
    sendJson(res, c ? 200 : 404, c ? { ok: true, connection: c } : { ok: false, error: 'not_found' });
    return true;
  }
  if (req.method === 'PUT' || req.method === 'PATCH') {
    let body;
    try { body = await readJson(req); } catch { sendJson(res, 400, { ok: false, error: 'invalid_json' }); return true; }
    const r = connections.update(id, body);
    sendJson(res, r.ok ? 200 : (r.error === 'not_found' ? 404 : 400), r);
    return true;
  }
  if (req.method === 'DELETE') {
    const r = connections.remove(id);
    sendJson(res, r.ok ? 200 : 404, r);
    return true;
  }
  res.writeHead(405, { Allow: 'GET, PUT, PATCH, DELETE', 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
  return true;
}
