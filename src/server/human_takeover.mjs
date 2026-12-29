// 안전 불변식 4단계 — Human Takeover 상태 패킷·카운트다운·즉시 펜스 아웃 (P6-04)
// 설계서 05 §1.6: 인간 데스크톱 진입 시 호박색(Amber) 테두리·카운트다운을 표시하고,
// 인간이 뷰어를 클릭하거나 단축키를 누르는 즉시 에이전트를 펜스 아웃하며
// 타깃에 눌린 키·버튼 전체 해제(All-Zeros HID Release)를 송출한다.

import { InputSequencer } from './input_sequencer.mjs';

export const TAKEOVER_STATE = Object.freeze({
  AGENT: 'AGENT',
  COUNTDOWN: 'COUNTDOWN',
  HUMAN: 'HUMAN',
});

export const TAKEOVER_PACKET_TYPE = 'TAKEOVER_STATE';
export const DEFAULT_COUNTDOWN_MS = 5000;

export class HumanTakeover {
  constructor({ clock = () => Date.now(), sequencer = null, countdownMs = DEFAULT_COUNTDOWN_MS, onFence = null } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.sequencer = sequencer || new InputSequencer({ clock: this.clock });
    this.countdownMs = Number(countdownMs) > 0 ? Number(countdownMs) : DEFAULT_COUNTDOWN_MS;
    this.onFence = typeof onFence === 'function' ? onFence : null;
    this.nodes = new Map();
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  _ensure(nodeId) {
    let s = this.nodes.get(nodeId);
    if (!s) {
      s = {
        nodeId,
        state: TAKEOVER_STATE.AGENT,
        since: 0,
        countdownEndsAt: 0,
        requestedBy: null,
        reason: null,
        fenceCount: 0,
        transitions: [],
      };
      this.nodes.set(nodeId, s);
    }
    return s;
  }

  _packet(s, now, extra = {}) {
    const amber = s.state !== TAKEOVER_STATE.AGENT;
    const remaining = s.state === TAKEOVER_STATE.COUNTDOWN ? Math.max(0, s.countdownEndsAt - now) : 0;
    return {
      type: TAKEOVER_PACKET_TYPE,
      nodeId: s.nodeId,
      state: s.state,
      border: amber ? 'amber' : 'none',
      countdown_ms: s.state === TAKEOVER_STATE.COUNTDOWN ? this.countdownMs : 0,
      remaining_ms: remaining,
      agent_input_allowed: s.state === TAKEOVER_STATE.AGENT,
      reason: s.reason,
      at: now,
      ...extra,
    };
  }

  _transition(s, to, now, event, detail = {}) {
    const from = s.state;
    s.state = to;
    s.since = now;
    s.transitions.push({ from, to, event, at: now, ...detail });
    if (s.transitions.length > 32) s.transitions.shift();
  }

  _fenceOut(s, now, reason) {
    const release = this.sequencer.fenceOut(s.nodeId, { reason, now });
    s.fenceCount += 1;
    if (this.onFence) {
      try { this.onFence({ nodeId: s.nodeId, reason, at: now, release }); } catch { /* observer */ }
    }
    return release;
  }

  // 인간이 제어권을 요청(또는 클릭/단축키로 진입 시작) — 호박색 테두리·카운트다운 시작.
  requestHuman(nodeId, { now = null, reason = 'human_request', requestedBy = 'human', countdownMs = null } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    if (s.state === TAKEOVER_STATE.HUMAN) {
      return { ok: true, already: true, packet: this._packet(s, t) };
    }
    const cd = Number(countdownMs) > 0 ? Number(countdownMs) : this.countdownMs;
    s.reason = reason;
    s.requestedBy = requestedBy;
    s.countdownEndsAt = t + cd;
    if (s.state !== TAKEOVER_STATE.COUNTDOWN) this._transition(s, TAKEOVER_STATE.COUNTDOWN, t, 'request_human', { countdownMs: cd });
    return { ok: true, packet: this._packet(s, t) };
  }

  // 인간이 뷰어를 클릭하거나 단축키를 누름 — 즉시 HUMAN 전환 + 에이전트 펜스 아웃 + All-Zeros HID.
  humanActivity(nodeId, { now = null, kind = 'input', shortcut = null } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    if (s.state === TAKEOVER_STATE.HUMAN) {
      return { ok: true, already: true, packet: this._packet(s, t), panic_release: null };
    }
    s.reason = shortcut ? `human_shortcut:${shortcut}` : `human_${kind}`;
    this._transition(s, TAKEOVER_STATE.HUMAN, t, 'human_activity', { kind, shortcut });
    const release = this._fenceOut(s, t, 'human_takeover');
    return {
      ok: true,
      fenced_agent: true,
      panic_release: release,
      packet: this._packet(s, t, {
        fenced_agent: true,
        released_keys: release.released_keys,
        released_buttons: release.released_buttons,
        all_zeros_hid: true,
      }),
    };
  }

  // 카운트다운 만료 — 인간이 화면을 쥐고 에이전트를 펜스 아웃한다.
  tick(nodeId, now = null) {
    const t = this._now(now);
    const s = this.nodes.get(nodeId);
    if (!s) return { ok: true, changed: false, packet: null };
    if (s.state === TAKEOVER_STATE.COUNTDOWN && t >= s.countdownEndsAt) {
      this._transition(s, TAKEOVER_STATE.HUMAN, t, 'countdown_elapsed');
      const release = this._fenceOut(s, t, 'human_takeover_countdown');
      return { ok: true, changed: true, panic_release: release, packet: this._packet(s, t, { fenced_agent: true }) };
    }
    return { ok: true, changed: false, packet: this._packet(s, t) };
  }

  // 인간이 제어권을 에이전트에게 돌려준다.
  releaseToAgent(nodeId, { now = null } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    if (s.state === TAKEOVER_STATE.AGENT) return { ok: true, already: true, packet: this._packet(s, t) };
    this._transition(s, TAKEOVER_STATE.AGENT, t, 'release_to_agent');
    this.sequencer.resume(nodeId, { now: t });
    s.reason = null;
    return { ok: true, packet: this._packet(s, t) };
  }

  // 에이전트 입력 허용 여부 — HUMAN·COUNTDOWN 모두 차단한다.
  checkAgentAllowed(nodeId) {
    const s = this.nodes.get(nodeId);
    if (!s) return { allowed: true, state: TAKEOVER_STATE.AGENT };
    return {
      allowed: s.state === TAKEOVER_STATE.AGENT,
      state: s.state,
      reason: s.state === TAKEOVER_STATE.AGENT ? null : 'human_control_active',
    };
  }

  snapshot(nodeId) {
    const s = this.nodes.get(nodeId);
    if (!s) return { nodeId, state: TAKEOVER_STATE.AGENT, border: 'none', countdown_ends_at: 0, fence_count: 0, transitions: [] };
    return {
      nodeId,
      state: s.state,
      border: s.state === TAKEOVER_STATE.AGENT ? 'none' : 'amber',
      countdown_ends_at: s.countdownEndsAt,
      reason: s.reason,
      fence_count: s.fenceCount,
      transitions: s.transitions.slice(-16).map((x) => ({ ...x })),
    };
  }

  packet(nodeId, now = null) {
    const t = this._now(now);
    return this._packet(this._ensure(nodeId), t);
  }
}
