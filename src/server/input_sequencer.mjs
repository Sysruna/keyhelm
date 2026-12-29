// 안전 불변식 4단계 — InputSequencer: 입력 이벤트 직렬화·지연·All-Zeros HID Release (P6-04)
// 설계서 05 §1.6: 정상 GUI 입력은 move → mousedown → mouseup (+지연) 순서로 직렬화해
// 레이스 컨디션을 막고, 인간 개입·펜스 아웃 시 눌린 키·버튼을 전부 해제(All-Zeros HID)한다.

export const HID_OP = Object.freeze({
  MOVE: 'move',
  BUTTON_DOWN: 'button_down',
  BUTTON_UP: 'button_up',
  KEY_DOWN: 'key_down',
  KEY_UP: 'key_up',
  TEXT: 'type_text',
  WHEEL: 'wheel',
  ALL_ZEROS: 'all_zeros_hid',
});

export const DEFAULT_TIMING = Object.freeze({
  moveToDownMs: 20,   // move → mousedown
  downToUpMs: 60,     // mousedown → mouseup (클릭 최소 누름 시간)
  keyToReleaseMs: 30, // key_down → key_up 자동 해제(단독 key 이벤트가 아닐 때)
  afterStepMs: 0,
});

export class InputSequencer {
  constructor({ clock = () => Date.now(), timing = {} } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.timing = { ...DEFAULT_TIMING, ...(timing || {}) };
    this.nodes = new Map();
    this.seq = 0;
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  _ensure(nodeId) {
    let s = this.nodes.get(nodeId);
    if (!s) {
      s = {
        nodeId,
        fenced: false,
        epoch: 0,
        queue: [],
        history: [],
        heldKeys: new Set(),
        heldButtons: new Set(),
        lastScheduledAt: 0,
        lastFlushAt: 0,
        emitted: 0,
        rejected: 0,
      };
      this.nodes.set(nodeId, s);
    }
    return s;
  }

  _push(s, op, at) {
    this.seq += 1;
    const item = { seq: this.seq, assoc_node: s.nodeId, op: op.op, params: op.params || {}, at, epoch: s.epoch };
    s.queue.push(item);
    return item;
  }

  // 이벤트 하나를 원자적 HID op 열로 확장해 큐에 직렬화한다.
  enqueue(nodeId, event = {}, { now = null } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    if (s.fenced) {
      s.rejected += 1;
      return { accepted: false, reason: 'agent_fenced_out', nodeId };
    }
    if (!event || typeof event !== 'object' || !event.kind) {
      return { accepted: false, reason: 'invalid_event', nodeId };
    }
    const base = Math.max(t, s.lastScheduledAt);
    let at = base;
    const added = [];
    const step = this.timing.afterStepMs || 0;
    const next = (ms) => { at += Math.max(0, Number(ms) || 0); return at; };

    if (event.kind === 'pointer_move' || event.kind === 'move') {
      added.push(this._push(s, { op: HID_OP.MOVE, params: { x: event.x, y: event.y, space: event.space || 'normalized' } }, at));
      at += step;
    } else if (event.kind === 'click') {
      added.push(this._push(s, { op: HID_OP.MOVE, params: { x: event.x, y: event.y, space: event.space || 'normalized' } }, at));
      at = next(this.timing.moveToDownMs);
      added.push(this._push(s, { op: HID_OP.BUTTON_DOWN, params: { button: event.button || 'left' } }, at));
      at = next(this.timing.downToUpMs);
      added.push(this._push(s, { op: HID_OP.BUTTON_UP, params: { button: event.button || 'left' } }, at));
      at += step;
    } else if (event.kind === 'pointer_button' || event.kind === 'button') {
      const pressed = event.pressed !== false;
      if (event.x !== undefined || event.y !== undefined) {
        added.push(this._push(s, { op: HID_OP.MOVE, params: { x: event.x ?? 0, y: event.y ?? 0, space: event.space || 'normalized' } }, at));
      }
      added.push(this._push(s, {
        op: pressed ? HID_OP.BUTTON_DOWN : HID_OP.BUTTON_UP,
        params: { button: event.button || 'left' },
      }, at));
      at += step;
    } else if (event.kind === 'key') {
      const pressed = event.pressed !== false;
      const params = { scancode: event.scancode ?? null, key: event.key ?? null };
      added.push(this._push(s, { op: pressed ? HID_OP.KEY_DOWN : HID_OP.KEY_UP, params }, at));
      at += step;
    } else if (event.kind === 'type_text' || event.kind === 'text') {
      if (typeof event.text !== 'string' || event.text.length === 0) {
        return { accepted: false, reason: 'empty_text', nodeId };
      }
      added.push(this._push(s, { op: HID_OP.TEXT, params: { text: event.text } }, at));
      at += step;
    } else if (event.kind === 'scroll' || event.kind === 'wheel') {
      added.push(this._push(s, { op: HID_OP.WHEEL, params: { dx: event.dx || 0, dy: event.dy || 0 } }, at));
      at += step;
    } else {
      return { accepted: false, reason: 'unsupported_event', kind: event.kind ?? null, nodeId };
    }

    s.lastScheduledAt = at;
    return {
      accepted: true,
      nodeId,
      epoch: s.epoch,
      ops: added.map((i) => ({ ...i, params: { ...i.params } })),
    };
  }

  // now 까지 예정된 op 를 순서 그대로 꺼내 반환한다. 미래 op 는 큐에 남는다.
  flush(nodeId, now = null) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    s.lastFlushAt = t;
    if (s.fenced) return [];
    const out = [];
    while (s.queue.length > 0 && s.queue[0].at <= t) {
      const item = s.queue.shift();
      this._applyHeldState(s, item);
      s.emitted += 1;
      s.history.push(item);
      if (s.history.length > 128) s.history.shift();
      out.push({ ...item, params: { ...item.params } });
    }
    return out;
  }

  _applyHeldState(s, item) {
    if (item.op === HID_OP.KEY_DOWN) {
      if (item.params.scancode !== null && item.params.scancode !== undefined) s.heldKeys.add(item.params.scancode);
      else if (item.params.key) s.heldKeys.add(item.params.key);
    } else if (item.op === HID_OP.KEY_UP) {
      if (item.params.scancode !== null && item.params.scancode !== undefined) s.heldKeys.delete(item.params.scancode);
      else if (item.params.key) s.heldKeys.delete(item.params.key);
    } else if (item.op === HID_OP.BUTTON_DOWN) {
      s.heldButtons.add(item.params.button);
    } else if (item.op === HID_OP.BUTTON_UP) {
      s.heldButtons.delete(item.params.button);
    }
  }

  // 눌린 키·버튼을 모두 풀고 All-Zeros HID 리포트를 만든다.
  // queue 를 비우고(남아 있던 예정 op 폐기) 해제 op 열을 반환한다.
  panicRelease(nodeId, { reason = 'panic_release', now = null } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    s.queue.length = 0;
    const ops = [];
    for (const key of Array.from(s.heldKeys)) {
      this.seq += 1;
      ops.push({ seq: this.seq, assoc_node: nodeId, op: HID_OP.KEY_UP, params: { scancode: typeof key === 'number' ? key : null, key: typeof key === 'string' ? key : null }, at: t, epoch: s.epoch });
    }
    for (const button of Array.from(s.heldButtons)) {
      this.seq += 1;
      ops.push({ seq: this.seq, assoc_node: nodeId, op: HID_OP.BUTTON_UP, params: { button }, at: t, epoch: s.epoch });
    }
    this.seq += 1;
    ops.push({ seq: this.seq, assoc_node: nodeId, op: HID_OP.ALL_ZEROS, params: { bytes: [0, 0, 0, 0, 0, 0, 0, 0] }, at: t, epoch: s.epoch });
    const released = { keys: s.heldKeys.size, buttons: s.heldButtons.size };
    s.heldKeys.clear();
    s.heldButtons.clear();
    s.history.push({ type: 'panic_release', reason, at: t, released });
    return { ok: true, nodeId, reason, ops, released_keys: released.keys, released_buttons: released.buttons, all_zeros: true, at: t };
  }

  // 인간 개입 시 즉시 에이전트를 펜스 아웃한다: 입력 거부 + 큐 폐기 + All-Zeros HID Release.
  fenceOut(nodeId, { reason = 'human_takeover', now = null } = {}) {
    const s = this._ensure(nodeId);
    s.fenced = true;
    s.epoch += 1;
    const release = this.panicRelease(nodeId, { reason, now });
    return { ...release, fenced: true, epoch: s.epoch };
  }

  resume(nodeId, { now = null } = {}) {
    const s = this._ensure(nodeId);
    s.fenced = false;
    s.lastScheduledAt = this._now(now);
    return { ok: true, nodeId, fenced: false, epoch: s.epoch };
  }

  heldState(nodeId) {
    const s = this._ensure(nodeId);
    return {
      nodeId,
      fenced: s.fenced,
      epoch: s.epoch,
      held_keys: Array.from(s.heldKeys),
      held_buttons: Array.from(s.heldButtons),
      queued: s.queue.length,
      emitted: s.emitted,
      rejected: s.rejected,
    };
  }

  snapshot(nodeId) {
    const s = this._ensure(nodeId);
    return {
      ...this.heldState(nodeId),
      last_scheduled_at: s.lastScheduledAt,
      last_flush_at: s.lastFlushAt,
      history: s.history.slice(-16).map((h) => ({ ...h })),
      queue: s.queue.slice(0, 16).map((q) => ({ ...q, params: { ...q.params } })),
    };
  }
}
