export class LeaseManager {
  constructor({ defaultTtlMs = 10000, onRevoke = null } = {}) {
    this.defaultTtlMs = defaultTtlMs;
    this.onRevoke = onRevoke;
    this.nextFencingToken = 0;
    this.leases = new Map();
  }

  _now(now) {
    return typeof now === 'number' ? now : Date.now();
  }

  getLease(nodeId, now) {
    const t = this._now(now);
    const cur = this.leases.get(nodeId);
    if (!cur) return { nodeId, state: 'IDLE', controllerActorId: null, role: null, fencingToken: 0, expiresAt: 0 };
    if (t >= cur.expiresAt) {
      this._revoke(nodeId, 'AUTO_REVOKE', cur);
      return { nodeId, state: 'IDLE', controllerActorId: null, role: null, fencingToken: cur.fencingToken, expiresAt: 0 };
    }
    return { ...cur };
  }

  listLeases(now) {
    const t = this._now(now);
    const out = [];
    for (const nodeId of Array.from(this.leases.keys())) {
      const l = this.getLease(nodeId, t);
      if (l.state !== 'IDLE') out.push(l);
    }
    return out;
  }

  _revoke(nodeId, reason, prev) {
    this.leases.delete(nodeId);
    if (typeof this.onRevoke === 'function') {
      this.onRevoke({ nodeId, reason, prevActorId: prev.controllerActorId, fencingToken: prev.fencingToken });
    }
  }

  acquireLease({ nodeId, actorId, role = 'controller', isAdmin = false, ttlMs, now } = {}) {
    if (!nodeId || !actorId) return { ok: false, error: 'missing_node_or_actor' };
    if (role === 'viewer') return { ok: false, error: 'viewer_cannot_acquire_lease' };
    const t = this._now(now);
    const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const cur = this.getLease(nodeId, t);

    if (cur.state === 'LOCKED_BY_CONTROLLER') {
      if (cur.controllerActorId === actorId) {
        cur.expiresAt = t + ttl;
        this.leases.set(nodeId, cur);
        return { ok: true, renewed: true, lease: { ...cur } };
      }
      const canTakeover = Boolean(isAdmin) || (role === 'controller' && cur.role === 'agent');
      if (!canTakeover) {
        return { ok: false, error: 'lease_held', lease: cur };
      }
      this._revoke(nodeId, 'TAKEOVER_HANDOFF', cur);
    }

    this.nextFencingToken += 1;
    const lease = {
      nodeId,
      state: 'LOCKED_BY_CONTROLLER',
      controllerActorId: actorId,
      role,
      fencingToken: this.nextFencingToken,
      acquiredAt: t,
      expiresAt: t + ttl,
    };
    this.leases.set(nodeId, lease);
    return { ok: true, renewed: false, lease: { ...lease } };
  }

  heartbeat({ nodeId, actorId, fencingToken, ttlMs, now } = {}) {
    const t = this._now(now);
    const cur = this.getLease(nodeId, t);
    if (cur.state !== 'LOCKED_BY_CONTROLLER') return { ok: false, error: 'no_active_lease' };
    if (cur.controllerActorId !== actorId) return { ok: false, error: 'not_controller' };
    if (fencingToken !== undefined && Number(fencingToken) !== cur.fencingToken) {
      return { ok: false, error: 'stale_fencing_token', currentToken: cur.fencingToken };
    }
    const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    cur.expiresAt = t + ttl;
    this.leases.set(nodeId, cur);
    return { ok: true, lease: { ...cur } };
  }

  releaseLease({ nodeId, actorId, fencingToken, isAdmin = false, now } = {}) {
    const t = this._now(now);
    const cur = this.getLease(nodeId, t);
    if (cur.state !== 'LOCKED_BY_CONTROLLER') return { ok: false, error: 'no_active_lease' };
    if (!isAdmin && cur.controllerActorId !== actorId) return { ok: false, error: 'not_controller' };
    if (!isAdmin && fencingToken !== undefined && Number(fencingToken) !== cur.fencingToken) {
      return { ok: false, error: 'stale_fencing_token', currentToken: cur.fencingToken };
    }
    this._revoke(nodeId, 'RELEASED', cur);
    return { ok: true, released: cur };
  }

  sweepExpired(now) {
    const t = this._now(now);
    const revoked = [];
    for (const [nodeId, cur] of Array.from(this.leases.entries())) {
      if (t >= cur.expiresAt) {
        this._revoke(nodeId, 'AUTO_REVOKE', cur);
        revoked.push({ nodeId, prevActorId: cur.controllerActorId, fencingToken: cur.fencingToken });
      }
    }
    return revoked;
  }

  validateInput({ nodeId, actorId, role = 'client', fencingToken, now } = {}) {
    if (role === 'viewer') return { allowed: false, reason: 'viewer_read_only' };
    const cur = this.getLease(nodeId, now);
    if (cur.state === 'LOCKED_BY_CONTROLLER') {
      if (actorId && cur.controllerActorId !== actorId) {
        return { allowed: false, reason: 'lease_held_by_other', controllerActorId: cur.controllerActorId };
      }
      if (fencingToken !== undefined && fencingToken !== null && Number(fencingToken) !== cur.fencingToken) {
        return { allowed: false, reason: 'stale_fencing_token', currentToken: cur.fencingToken };
      }
      return { allowed: true, fencingToken: cur.fencingToken };
    }
    if (role === 'agent') return { allowed: false, reason: 'agent_requires_lease' };
    return { allowed: true, fencingToken: cur.fencingToken };
  }
}
