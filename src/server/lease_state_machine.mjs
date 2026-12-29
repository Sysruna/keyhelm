// P4-01: Lease 상태 머신 (TTL·Grace·Fencing Token) — 시간은 주입 가능한 ms 숫자.
export const LEASE_STATE = Object.freeze({
  IDLE: 'IDLE',
  GRANTED: 'GRANTED',
  ACTIVE: 'ACTIVE',
  GRACE: 'GRACE',
  EXPIRED: 'EXPIRED',
  RELEASED: 'RELEASED',
  REVOKED: 'REVOKED',
});

export const LEASE_EVENT = Object.freeze({
  GRANT: 'GRANT',
  ACTIVATE: 'ACTIVATE',
  RENEW: 'RENEW',
  RELEASE: 'RELEASE',
  REVOKE: 'REVOKE',
  EXPIRE: 'EXPIRE',
  TAKE_OVER: 'TAKE_OVER',
});

export const LIVE_STATES = Object.freeze([
  LEASE_STATE.GRANTED,
  LEASE_STATE.ACTIVE,
  LEASE_STATE.GRACE,
]);

export const TERMINAL_STATES = Object.freeze([
  LEASE_STATE.EXPIRED,
  LEASE_STATE.RELEASED,
  LEASE_STATE.REVOKED,
]);

// ACTIVE->ACTIVE, GRACE->ACTIVE 는 heartbeat 갱신이다.
export const LEGAL_TRANSITIONS = Object.freeze({
  IDLE: ['GRANTED'],
  GRANTED: ['ACTIVE', 'RELEASED', 'REVOKED', 'EXPIRED'],
  ACTIVE: ['ACTIVE', 'GRACE', 'RELEASED', 'REVOKED'],
  GRACE: ['ACTIVE', 'EXPIRED', 'RELEASED', 'REVOKED'],
  EXPIRED: ['GRANTED', 'REVOKED'],
  RELEASED: ['GRANTED', 'REVOKED'],
  REVOKED: ['GRANTED'],
});

export class LeaseStateMachine {
  constructor({ defaultTtlMs = 10000, graceMs = 2000, maxEvents = 128, clock = null } = {}) {
    this.defaultTtlMs = defaultTtlMs;
    this.graceMs = graceMs;
    this.maxEvents = maxEvents;
    this.clock = clock;
    this.nextFencingToken = 0;
    this.leases = new Map();
    this.events = [];
    this.seq = 0;
  }

  _now(now) {
    if (typeof now === 'number') return now;
    if (typeof this.clock === 'number') return this.clock;
    return Date.now();
  }

  _blank(nodeId) {
    return {
      nodeId,
      state: LEASE_STATE.IDLE,
      actorId: null,
      role: null,
      fencingToken: 0,
      generation: 0,
      grantedAt: 0,
      expiresAt: 0,
      graceEndsAt: 0,
    };
  }

  _record(nodeId, event, from, to, at, detail = []) {
    this.seq += 1;
    const entry = { seq: this.seq, nodeId, event, from, to, at, detail };
    this.events.push(entry);
    if (this.events.length > this.maxEvents) this.events.shift();
    return entry;
  }

  _move(lease, to, event, at, detail = []) {
    const from = lease.state;
    if (!(LEGAL_TRANSITIONS[from] || []).includes(to)) {
      return { ok: false, error: 'invalid_transition', from, to, lease: { ...lease } };
    }
    lease.state = to;
    this.leases.set(lease.nodeId, lease);
    this._record(lease.nodeId, event, from, to, at, detail);
    return { ok: true, lease: { ...lease } };
  }

  _advance(nodeId, t) {
    const cur = this.leases.get(nodeId);
    if (!cur) return this._blank(nodeId);
    if (cur.state === LEASE_STATE.ACTIVE && t >= cur.expiresAt) {
      cur.graceEndsAt = cur.expiresAt + this.graceMs;
      this._move(cur, LEASE_STATE.GRACE, LEASE_EVENT.EXPIRE, t, ['ttl_elapsed']);
    }
    if (cur.state === LEASE_STATE.GRACE && t >= cur.graceEndsAt) {
      this._move(cur, LEASE_STATE.EXPIRED, LEASE_EVENT.EXPIRE, t, ['grace_elapsed']);
    }
    // activate 전에 TTL 이 끝난 GRANTED 리스도 회수한다(유예 없음 — 아직 데이터 평면을 열지 않았다).
    if (cur.state === LEASE_STATE.GRANTED && t >= cur.expiresAt) {
      this._move(cur, LEASE_STATE.EXPIRED, LEASE_EVENT.EXPIRE, t, ['ttl_elapsed_unactivated']);
    }
    return { ...cur };
  }

  _fence(lease, actorId, fencingToken) {
    if (!lease || lease.state === LEASE_STATE.IDLE) return { ok: false, error: 'no_lease' };
    if (TERMINAL_STATES.includes(lease.state)) return { ok: false, error: 'lease_inactive', lease };
    // 데이터 평면 가드는 펜싱토큰이 액터보다 우선한다 — takeover 뒤 이전 액터의 프레임·입력은
    // 'wrong_actor' 가 아니라 'stale_fence' 로 끊긴다.
    if (fencingToken !== null && fencingToken !== undefined && Number(fencingToken) !== lease.fencingToken) {
      return { ok: false, error: 'stale_fence', lease };
    }
    if (actorId && lease.actorId !== actorId) return { ok: false, error: 'wrong_actor', lease };
    return { ok: true, lease };
  }

  get(nodeId, now = null) {
    return this._advance(nodeId, this._now(now));
  }

  // 살아 있는 리스(GRANTED·ACTIVE·GRACE)만 돌려준다 — 종료 상태는 회수된 것으로 본다.
  list(now = null) {
    const t = this._now(now);
    const out = [];
    for (const nodeId of Array.from(this.leases.keys())) {
      const lease = this._advance(nodeId, t);
      if (LIVE_STATES.includes(lease.state)) out.push(lease);
    }
    return out;
  }

  // TTL 경과를 반영하고 이번 호출로 상태가 바뀐 리스를 돌려준다.
  tick(now = null) {
    const t = this._now(now);
    const changed = [];
    for (const nodeId of Array.from(this.leases.keys())) {
      const before = this.leases.get(nodeId).state;
      const after = this._advance(nodeId, t);
      if (before !== after.state) changed.push(after);
    }
    return changed;
  }

  grant({ nodeId, actorId, role = 'controller', ttlMs = 0, now = null, admin = false } = {}) {
    if (!nodeId || !actorId) return { ok: false, error: 'missing_node_or_actor' };
    if (role === 'viewer') return { ok: false, error: 'viewer_cannot_hold_lease' };
    if (!['controller', 'agent'].includes(role)) return { ok: false, error: 'unknown_role' };
    const t = this._now(now);
    const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const cur = this._advance(nodeId, t);
    if (!TERMINAL_STATES.includes(cur.state) && cur.state !== LEASE_STATE.IDLE) {
      if (cur.actorId === actorId) {
        return this.renew({ nodeId, actorId, fencingToken: cur.fencingToken, ttlMs: ttl, now: t });
      }
      if (!admin) return { ok: false, error: 'lease_held', lease: cur };
      const taken = this._revoke(nodeId, t, LEASE_EVENT.TAKE_OVER, 'take_over');
      if (!taken.ok) return taken;
    }
    const prev = this.leases.get(nodeId) || this._blank(nodeId);
    this.nextFencingToken += 1;
    const lease = {
      ...prev,
      actorId,
      role,
      fencingToken: this.nextFencingToken,
      generation: prev.generation + 1,
      grantedAt: t,
      expiresAt: t + ttl,
      graceEndsAt: 0,
    };
    const moved = this._move(lease, LEASE_STATE.GRANTED, LEASE_EVENT.GRANT, t, [actorId, role, String(ttl)]);
    if (!moved.ok) return moved;
    return { ok: true, lease: { ...lease } };
  }

  activate({ nodeId, actorId, fencingToken, now = null } = {}) {
    const t = this._now(now);
    const cur = this._advance(nodeId, t);
    const fence = this._fence(cur, actorId, fencingToken);
    if (!fence.ok) return fence;
    if (cur.state !== LEASE_STATE.GRANTED) return { ok: false, error: 'invalid_state', lease: cur };
    return this._move(this.leases.get(nodeId), LEASE_STATE.ACTIVE, LEASE_EVENT.ACTIVATE, t, [actorId]);
  }

  renew({ nodeId, actorId, fencingToken, ttlMs = 0, now = null } = {}) {
    const t = this._now(now);
    const cur = this._advance(nodeId, t);
    const fence = this._fence(cur, actorId, fencingToken);
    if (!fence.ok) return fence;
    if (cur.state !== LEASE_STATE.ACTIVE && cur.state !== LEASE_STATE.GRACE) {
      return { ok: false, error: 'invalid_state', lease: cur };
    }
    const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const lease = this.leases.get(nodeId);
    lease.expiresAt = t + ttl;
    lease.graceEndsAt = 0;
    const moved = this._move(lease, LEASE_STATE.ACTIVE, LEASE_EVENT.RENEW, t, [String(ttl)]);
    if (!moved.ok) return moved;
    return { ok: true, renewed: true, lease: { ...lease } };
  }

  release({ nodeId, actorId, fencingToken, now = null } = {}) {
    const t = this._now(now);
    const cur = this._advance(nodeId, t);
    const fence = this._fence(cur, actorId, fencingToken);
    if (!fence.ok) return fence;
    return this._move(this.leases.get(nodeId), LEASE_STATE.RELEASED, LEASE_EVENT.RELEASE, t, [actorId]);
  }

  revoke({ nodeId, reason = 'revoked', now = null } = {}) {
    return this._revoke(nodeId, this._now(now), LEASE_EVENT.REVOKE, reason);
  }

  _revoke(nodeId, t, event, reason) {
    const cur = this._advance(nodeId, t);
    if (cur.state === LEASE_STATE.IDLE) return { ok: false, error: 'no_lease' };
    if (TERMINAL_STATES.includes(cur.state)) return { ok: false, error: 'lease_inactive', lease: cur };
    return this._move(this.leases.get(nodeId), LEASE_STATE.REVOKED, event, t, [reason]);
  }

  // 데이터 평면 가드: 이 펜싱토큰으로 프레임·입력을 보내도 되는가.
  assertFence({ nodeId, actorId = null, fencingToken, now = null } = {}) {
    const t = this._now(now);
    const cur = this._advance(nodeId, t);
    const fence = this._fence(cur, actorId, fencingToken);
    if (!fence.ok) return { ok: false, error: fence.error, lease: cur };
    if (cur.state === LEASE_STATE.GRANTED) return { ok: false, error: 'not_active', lease: cur };
    return { ok: true, lease: cur };
  }
}
