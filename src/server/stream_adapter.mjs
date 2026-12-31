// Thin WebRTC/Snapshot/Relay external streamer adapter for KeyHelm (zero-dep).
// Enforces Control Plane / Data Plane separation:
//  - KeyHelm stores host metadata, issues/verifies short-lived HMAC-SHA256 tickets,
//    and orchestrates LeaseManager + HumanTakeover + monotonic fencing generations.
//  - Inside LAN: video packets flow directly Host <-> Browser (WebRTC WHEP).
//  - Outside LAN (SSO HTTPS): optional ticket-gated relay via KeyHelm ONLY (never EreOn).
import crypto from 'node:crypto';
import { HumanTakeover, TAKEOVER_STATE } from './human_takeover.mjs';

const DEFAULT_TICKET_TTL_MS = 60_000;
const MIN_TICKET_TTL_MS = 5_000;
const MAX_TICKET_TTL_MS = 300_000;
const STALE_AFTER_MS = 30_000;
const OFFLINE_AFTER_MS = 90_000;
const MAX_EVENTS = 200;

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function b64urlDecode(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Buffer.from(s + pad, 'base64');
}

function safeEqualStr(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function sanitizeHttpOrWsUrl(raw, allowedProtocols) {
  if (!raw) return null;
  try {
    const u = new URL(String(raw));
    if (!allowedProtocols.includes(u.protocol)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export class StreamAdapter {
  constructor({
    leaseManager,
    humanTakeover = null,
    secret = process.env.KEYHELM_STREAM_SECRET || '',
    clock = () => Date.now(),
    defaultTicketTtlMs = DEFAULT_TICKET_TTL_MS,
  } = {}) {
    if (!leaseManager) throw new Error('StreamAdapter requires leaseManager');
    this.leaseManager = leaseManager;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.defaultTicketTtlMs = Math.min(MAX_TICKET_TTL_MS, Math.max(MIN_TICKET_TTL_MS, Number(defaultTicketTtlMs) || DEFAULT_TICKET_TTL_MS));
    this._secret = secret && String(secret).length >= 16
      ? String(secret)
      : crypto.randomBytes(32).toString('hex');
    this.humanTakeover = humanTakeover || new HumanTakeover({
      clock: this.clock,
      onFence: ({ nodeId, reason, at }) => this._onFence(nodeId, reason, at),
    });
    this.hosts = new Map();
    this.revokedJti = new Map();
    this.minFencingByNode = new Map();
    this.events = [];
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  _record(nodeId, type, detail = {}, now = null) {
    const ev = { id: `ev_${crypto.randomBytes(4).toString('hex')}`, nodeId, type, at: this._now(now), ...detail };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.shift();
    return ev;
  }

  _pruneRevoked(t) {
    for (const [jti, exp] of this.revokedJti.entries()) {
      if (exp <= t) this.revokedJti.delete(jti);
    }
  }

  _sign(payloadB64) {
    return b64urlEncode(crypto.createHmac('sha256', this._secret).update(payloadB64).digest());
  }

  _onFence(nodeId, reason, at) {
    const lease = this.leaseManager.getLease(nodeId, at);
    const nextMin = Math.max(this.minFencingByNode.get(nodeId) || 0, (lease.fencingToken || 0) + 1);
    this.minFencingByNode.set(nodeId, nextMin);
    if (lease.state === 'LOCKED_BY_CONTROLLER' && lease.role === 'agent') {
      this.leaseManager.releaseLease({ nodeId, actorId: lease.controllerActorId, isAdmin: true, now: at });
    }
    this._record(nodeId, 'agent_fenced', { reason, minFencingToken: nextMin }, at);
  }

  _hostView(h, now, { includeInternal = false } = {}) {
    const ageMs = Math.max(0, now - h.lastHeartbeatAt);
    const status = ageMs >= OFFLINE_AFTER_MS ? 'offline' : ageMs >= STALE_AFTER_MS ? 'stale' : 'online';
    const lease = this.leaseManager.getLease(h.nodeId, now);
    const takeover = this.humanTakeover.packet(h.nodeId, now);
    const view = {
      nodeId: h.nodeId,
      label: h.label,
      os: h.os,
      transport: h.transport,
      whepUrl: h.whepUrl,
      snapshotUrl: h.snapshotUrl,
      inputWsUrl: h.inputWsUrl,
      relayAvailable: Boolean(h.relayBaseUrl),
      codecs: h.codecs,
      resolution: h.resolution,
      fps: h.fps,
      screenCaptureReady: h.screenCaptureReady,
      accessibilityReady: h.accessibilityReady,
      accessibilityHint: h.accessibilityHint || null,
      mode: h.mode,
      metadata: h.metadata,
      registeredAt: h.registeredAt,
      lastHeartbeatAt: h.lastHeartbeatAt,
      heartbeatAgeMs: ageMs,
      status,
      lease,
      takeover,
      minFencingToken: this.minFencingByNode.get(h.nodeId) || 0,
    };
    if (includeInternal) view.relayBaseUrl = h.relayBaseUrl;
    return view;
  }

  registerHost(input = {}, now = null) {
    const t = this._now(now);
    const nodeId = String(input.nodeId || '').trim();
    if (!nodeId || !/^[a-zA-Z0-9._:-]{1,64}$/.test(nodeId)) {
      return { ok: false, error: 'invalid_node_id' };
    }
    const whepUrl = sanitizeHttpOrWsUrl(input.whepUrl, ['http:', 'https:']);
    const snapshotUrl = sanitizeHttpOrWsUrl(input.snapshotUrl, ['http:', 'https:']);
    const inputWsUrl = sanitizeHttpOrWsUrl(input.inputWsUrl, ['ws:', 'wss:']);
    const relayBaseUrl = sanitizeHttpOrWsUrl(input.relayBaseUrl, ['http:', 'https:']);
    if (!whepUrl && !snapshotUrl && !relayBaseUrl) {
      return { ok: false, error: 'missing_stream_endpoint' };
    }
    const transport = whepUrl ? 'webrtc-whep' : (snapshotUrl ? 'snapshot' : 'relay');
    const prev = this.hosts.get(nodeId);
    const host = {
      nodeId,
      label: String(input.label || prev?.label || nodeId).slice(0, 80),
      os: String(input.os || prev?.os || 'unknown').slice(0, 24),
      transport,
      whepUrl,
      snapshotUrl,
      inputWsUrl,
      relayBaseUrl: relayBaseUrl ? relayBaseUrl.replace(/\/+$/, '') : (prev?.relayBaseUrl || null),
      codecs: Array.isArray(input.codecs) ? input.codecs.slice(0, 8).map(String) : (whepUrl ? ['H264'] : ['JPEG']),
      resolution: input.resolution ? String(input.resolution).slice(0, 32) : (prev?.resolution || null),
      fps: Number.isFinite(Number(input.fps)) ? Number(input.fps) : (prev?.fps || null),
      screenCaptureReady: input.screenCaptureReady === undefined ? (prev?.screenCaptureReady ?? false) : Boolean(input.screenCaptureReady),
      accessibilityReady: input.accessibilityReady === undefined ? (prev?.accessibilityReady ?? false) : Boolean(input.accessibilityReady),
      accessibilityHint: input.accessibilityHint ? String(input.accessibilityHint).slice(0, 240) : (prev?.accessibilityHint || null),
      mode: String(input.mode || (whepUrl ? 'webrtc' : 'snapshot')).slice(0, 24),
      metadata: (input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)) ? input.metadata : (prev?.metadata || {}),
      registeredAt: prev?.registeredAt || t,
      lastHeartbeatAt: input.initialOffline ? 0 : t,
    };
    this.hosts.set(nodeId, host);
    this._record(nodeId, 'host_registered', { transport, os: host.os, mode: host.mode }, t);
    return { ok: true, host: this._hostView(host, t) };
  }

  heartbeatHost(input = {}, now = null) {
    const t = this._now(now);
    const nodeId = String(input.nodeId || '').trim();
    const h = this.hosts.get(nodeId);
    if (!h) return { ok: false, error: 'host_not_found' };
    h.lastHeartbeatAt = t;
    if (input.mode !== undefined) h.mode = String(input.mode).slice(0, 24);
    if (input.fps !== undefined && Number.isFinite(Number(input.fps))) h.fps = Number(input.fps);
    if (input.resolution !== undefined) h.resolution = String(input.resolution).slice(0, 32);
    if (input.screenCaptureReady !== undefined) h.screenCaptureReady = Boolean(input.screenCaptureReady);
    if (input.accessibilityReady !== undefined) h.accessibilityReady = Boolean(input.accessibilityReady);
    if (input.accessibilityHint !== undefined) h.accessibilityHint = input.accessibilityHint ? String(input.accessibilityHint).slice(0, 240) : null;
    return { ok: true, host: this._hostView(h, t) };
  }

  getHost(nodeId, now = null, opts = {}) {
    const h = this.hosts.get(String(nodeId || '').trim());
    return h ? this._hostView(h, this._now(now), opts) : null;
  }

  listHosts(now = null, opts = {}) {
    const t = this._now(now);
    return Array.from(this.hosts.values()).map((h) => this._hostView(h, t, opts));
  }

  async pollSeededHosts() {
    const tasks = [];
    for (const h of this.hosts.values()) {
      if (!h.relayBaseUrl) continue;
      tasks.push((async () => {
        try {
          const resp = await fetch(`${h.relayBaseUrl}/health`, { signal: AbortSignal.timeout(2500) });
          if (!resp.ok) return;
          const d = await resp.json();
          if (d && d.ok) {
            this.heartbeatHost({
              nodeId: h.nodeId,
              mode: d.mode || h.mode,
              fps: d.fps ?? (d.mode === 'webrtc-avfoundation' ? 30 : d.mode === 'webrtc-pipe' ? 4 : h.fps),
              resolution: d.resolution || h.resolution,
              screenCaptureReady: d.screenCaptureReady,
              accessibilityReady: d.accessibilityReady,
              accessibilityHint: d.accessibilityHint,
            });
          }
        } catch { /* host offline -> naturally ages to stale/offline */ }
      })());
    }
    await Promise.allSettled(tasks);
  }

  issueTicket({ nodeId, actorId, role = 'viewer', ttlMs, scope = null, fencingToken = null, now = null } = {}) {
    const t = this._now(now);
    const nid = String(nodeId || '').trim();
    const aid = String(actorId || '').trim();
    if (!nid || !aid) return { ok: false, error: 'missing_node_or_actor' };
    const host = this.hosts.get(nid);
    if (!host) return { ok: false, error: 'host_not_found' };

    const normalizedRole = role === 'controller' || role === 'agent' || role === 'human' ? role : 'viewer';
    const requestedScope = scope || (normalizedRole === 'viewer' ? 'view' : 'control');
    if (normalizedRole === 'viewer' && requestedScope !== 'view') {
      return { ok: false, error: 'viewer_scope_forbidden' };
    }

    const lease = this.leaseManager.getLease(nid, t);
    const takeover = this.humanTakeover.packet(nid, t);
    let boundFence = Number.isFinite(Number(fencingToken)) && fencingToken !== null ? Number(fencingToken) : 0;

    if (requestedScope === 'control') {
      if (normalizedRole === 'agent' && takeover.state !== TAKEOVER_STATE.AGENT) {
        return { ok: false, error: 'human_takeover_active', takeover };
      }
      if (normalizedRole !== 'human') {
        if (lease.state !== 'LOCKED_BY_CONTROLLER' || lease.controllerActorId !== aid) {
          return { ok: false, error: 'lease_required', lease };
        }
        boundFence = lease.fencingToken;
      } else {
        boundFence = Math.max(lease.fencingToken || 0, this.minFencingByNode.get(nid) || 0);
      }
    }

    const ttl = Math.min(MAX_TICKET_TTL_MS, Math.max(MIN_TICKET_TTL_MS, Number(ttlMs) || this.defaultTicketTtlMs));
    const payload = {
      v: 1,
      jti: crypto.randomBytes(12).toString('hex'),
      nodeId: nid,
      actorId: aid,
      role: normalizedRole,
      scope: requestedScope,
      fencingToken: boundFence,
      iat: t,
      exp: t + ttl,
    };
    const payloadB64 = b64urlEncode(JSON.stringify(payload));
    const sigB64 = this._sign(payloadB64);
    const ticket = `${payloadB64}.${sigB64}`;

    this._record(nid, 'ticket_issued', { actorId: aid, role: normalizedRole, scope: requestedScope, fencingToken: boundFence, ttlMs: ttl }, t);
    return {
      ok: true,
      ticket,
      expiresAt: payload.exp,
      ttlMs: ttl,
      claims: { ...payload },
      host: this._hostView(host, t),
      lease,
      takeover,
    };
  }

  verifyTicket({ ticket, nodeId = null, requiredScope = 'view', now = null } = {}) {
    const t = this._now(now);
    this._pruneRevoked(t);
    const raw = String(ticket || '').trim();
    const parts = raw.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, status: 401, error: 'malformed_ticket' };
    }
    const [payloadB64, sigB64] = parts;
    const expected = this._sign(payloadB64);
    if (!safeEqualStr(sigB64, expected)) {
      return { ok: false, status: 401, error: 'invalid_signature' };
    }
    let claims;
    try {
      claims = JSON.parse(b64urlDecode(payloadB64).toString('utf8'));
    } catch {
      return { ok: false, status: 401, error: 'invalid_payload' };
    }
    if (!claims || claims.v !== 1 || !claims.nodeId || !claims.exp || !claims.jti) {
      return { ok: false, status: 401, error: 'invalid_claims' };
    }
    if (t >= Number(claims.exp)) {
      return { ok: false, status: 401, error: 'ticket_expired' };
    }
    if (this.revokedJti.has(claims.jti)) {
      return { ok: false, status: 401, error: 'ticket_revoked' };
    }
    if (nodeId && String(nodeId) !== String(claims.nodeId)) {
      return { ok: false, status: 403, error: 'node_mismatch' };
    }
    if (requiredScope === 'control' || requiredScope === 'publish') {
      if (claims.scope !== 'control' && claims.scope !== 'publish') {
        return { ok: false, status: 403, error: 'insufficient_scope' };
      }
      if (claims.role === 'viewer') {
        return { ok: false, status: 403, error: 'viewer_cannot_control' };
      }
      if (claims.role === 'agent') {
        const takeover = this.humanTakeover.packet(claims.nodeId, t);
        if (takeover.state !== TAKEOVER_STATE.AGENT) {
          return { ok: false, status: 403, error: 'human_takeover_active' };
        }
        const minFence = this.minFencingByNode.get(claims.nodeId) || 0;
        if (Number(claims.fencingToken || 0) < minFence) {
          return { ok: false, status: 403, error: 'stale_fencing_token' };
        }
      }
    }
    return { ok: true, status: 200, claims };
  }

  revokeTicket(ticket, now = null) {
    const res = this.verifyTicket({ ticket, now });
    if (!res.ok) return { ok: false, error: res.error };
    this.revokedJti.set(res.claims.jti, res.claims.exp);
    this._record(res.claims.nodeId, 'ticket_revoked', { actorId: res.claims.actorId }, now);
    return { ok: true };
  }

  handleTakeover({ nodeId, action = 'request', actorId = 'human', reason = null, countdownMs = null, now = null } = {}) {
    const t = this._now(now);
    const nid = String(nodeId || '').trim();
    if (!nid) return { ok: false, error: 'missing_node_id' };

    if (action === 'request') {
      const r = this.humanTakeover.requestHuman(nid, { now: t, reason: reason || 'human_request', requestedBy: actorId, countdownMs });
      this._record(nid, 'takeover_countdown', { actorId, reason: reason || 'human_request' }, t);
      return { ok: true, ...r };
    }
    if (action === 'human') {
      const r = this.humanTakeover.humanActivity(nid, { now: t, kind: reason || 'manual_button' });
      const prevLease = this.leaseManager.getLease(nid, t);
      if (prevLease.state === 'LOCKED_BY_CONTROLLER' && prevLease.controllerActorId !== actorId) {
        this.leaseManager.releaseLease({ nodeId: nid, actorId: prevLease.controllerActorId, isAdmin: true, now: t });
      }
      const humanLease = this.leaseManager.acquireLease({ nodeId: nid, actorId, role: 'controller', isAdmin: true, ttlMs: 30_000, now: t });
      const nextMin = Math.max(this.minFencingByNode.get(nid) || 0, humanLease.lease?.fencingToken || 0);
      this.minFencingByNode.set(nid, nextMin);
      this._record(nid, 'takeover_human', { actorId, minFencingToken: nextMin }, t);
      return { ok: true, ...r, lease: humanLease.lease || null, minFencingToken: nextMin };
    }
    if (action === 'release') {
      const r = this.humanTakeover.releaseToAgent(nid, { now: t });
      this._record(nid, 'takeover_released', { actorId }, t);
      return { ok: true, ...r };
    }
    if (action === 'panic') {
      const r = this.humanTakeover.humanActivity(nid, { now: t, kind: 'panic_release_all' });
      const lease = this.leaseManager.getLease(nid, t);
      if (lease.state === 'LOCKED_BY_CONTROLLER') {
        this.leaseManager.releaseLease({ nodeId: nid, actorId: lease.controllerActorId, isAdmin: true, now: t });
      }
      const nextMin = Math.max(this.minFencingByNode.get(nid) || 0, (lease.fencingToken || 0) + 1);
      this.minFencingByNode.set(nid, nextMin);
      this._record(nid, 'panic_release_all', { actorId, minFencingToken: nextMin }, t);
      return { ok: true, ...r, lease: this.leaseManager.getLease(nid, t), minFencingToken: nextMin };
    }
    return { ok: false, error: 'invalid_action' };
  }

  listEvents(nodeId = null, limit = 50) {
    const filtered = nodeId ? this.events.filter((e) => e.nodeId === nodeId) : this.events;
    return filtered.slice(-Math.max(1, Math.min(MAX_EVENTS, Number(limit) || 50)));
  }
}
