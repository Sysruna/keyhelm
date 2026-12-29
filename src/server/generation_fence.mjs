// 안전 불변식 2단계 — 좌표 세대(Generation) 및 리페인트(Repaint) 펜싱 (P6-03)
// 설계서 05 §1.6: CaptureFrame 이 발급한 generation_id(gen_id)와 최신 화면 세대가 다르거나,
// type_text/send_key/click 직전 대규모 리페인트(팝업 등)가 감지되면 SCREEN_CHANGED 로 거부한다.
// 이 거부는 오버라이드 불가다 — 호출자가 override:true 를 넘겨도 절대 통과시키지 않는다.

export const FENCE_ERROR = Object.freeze({
  SCREEN_CHANGED: 'SCREEN_CHANGED',
});

// 좌표·타이핑처럼 "내가 본 화면"을 전제하는 HID 동작. 순수 이동(pointer_move/scroll)은 세대를 요구하지 않는다.
export const GENERATION_REQUIRED_ACTIONS = Object.freeze([
  'click',
  'pointer_button',
  'key',
  'send_key',
  'type_text',
]);

export class GenerationFence {
  constructor({ clock = () => Date.now(), largeRepaintRatio = 0.35, historySize = 32 } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.largeRepaintRatio = Number(largeRepaintRatio) > 0 ? Number(largeRepaintRatio) : 0.35;
    this.historySize = historySize;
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
        generationId: 0,
        repaintPending: false,
        largeRepaints: 0,
        frames: 0,
        lastFrameAt: 0,
        lastRepaintAt: 0,
        lastCapture: null,
        history: [],
      };
      this.nodes.set(nodeId, s);
    }
    return s;
  }

  _push(s, entry) {
    s.history.push(entry);
    if (s.history.length > this.historySize) s.history.shift();
  }

  // 스트리밍 프레임 한 장을 화면 파이프라인에 반영한다.
  // changedRatio(0..1)가 임계값 이상이면 대규모 리페인트로 보고 새 세대를 발급 + 이전 세대 무효화.
  issueFrame(nodeId, { changedRatio = 0, width = null, height = null, ptsUs = 0, now = null } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    const ratio = Number.isFinite(Number(changedRatio)) ? Math.max(0, Math.min(1, Number(changedRatio))) : 0;
    s.frames += 1;
    s.lastFrameAt = t;
    const large = ratio >= this.largeRepaintRatio;
    if (large) {
      s.generationId += 1;
      s.repaintPending = true;
      s.largeRepaints += 1;
      s.lastRepaintAt = t;
      this._push(s, { type: 'large_repaint', generation_id: s.generationId, changed_ratio: ratio, at: t });
    }
    return {
      ok: true,
      nodeId,
      generation_id: s.generationId,
      large_repaint: large,
      invalidated: large,
      changed_ratio: ratio,
      width,
      height,
      pts_us: Number(ptsUs) || 0,
      at: t,
    };
  }

  // CaptureFrame — 스냅샷 시점의 세대 번호(gen_id)를 새로 발급한다.
  // 이 gen_id 가 "에이전트가 본 화면"이며, 다음 click/type_text/key 가 제시해야 한다.
  capture(nodeId, { format = 'png', width = null, height = null, digest = null, now = null } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    s.generationId += 1;
    s.repaintPending = false;
    const genId = s.generationId;
    s.lastCapture = { gen_id: genId, at: t, format, width, height, digest };
    this._push(s, { type: 'capture', generation_id: genId, at: t });
    return {
      ok: true,
      nodeId,
      gen_id: genId,
      generation_id: genId,
      captured_at: t,
      format,
      width,
      height,
      digest,
    };
  }

  // 명시적 대규모 리페인트 표시(팝업·해상도 변경 등 프레임 메타 없이 탐지된 경우).
  markLargeRepaint(nodeId, { now = null, reason = 'external' } = {}) {
    const t = this._now(now);
    const s = this._ensure(nodeId);
    s.generationId += 1;
    s.repaintPending = true;
    s.largeRepaints += 1;
    s.lastRepaintAt = t;
    this._push(s, { type: 'large_repaint', generation_id: s.generationId, reason, at: t });
    return { ok: true, nodeId, generation_id: s.generationId, repaint_pending: true, at: t };
  }

  // HID 입력 가드. SCREEN_CHANGED 거부는 오버라이드 불가.
  validateHid(nodeId, { action, generation_id: generationId, override = false, now = null } = {}) {
    const s = this.nodes.get(nodeId);
    const t = this._now(now);
    if (!GENERATION_REQUIRED_ACTIONS.includes(action)) {
      return { ok: true, nodeId, action, checked: false };
    }
    // override 는 계약상 존재하지 않는 우회다 — 명시적으로 무시하고 기록만 남긴다.
    const overrideAttempted = Boolean(override);
    if (!s || s.generationId === 0) {
      return {
        ok: false,
        nodeId,
        action,
        error: FENCE_ERROR.SCREEN_CHANGED,
        reason: 'no_frame_generation',
        current_generation_id: s ? s.generationId : 0,
        override_attempted: overrideAttempted,
        at: t,
      };
    }
    if (s.repaintPending) {
      this._push(s, { type: 'rejected', action, reason: 'repaint_detected', at: t });
      return {
        ok: false,
        nodeId,
        action,
        error: FENCE_ERROR.SCREEN_CHANGED,
        reason: 'repaint_detected',
        current_generation_id: s.generationId,
        override_attempted: overrideAttempted,
        at: t,
      };
    }
    if (!Number.isInteger(generationId) || generationId !== s.generationId) {
      this._push(s, { type: 'rejected', action, reason: 'generation_mismatch', at: t });
      return {
        ok: false,
        nodeId,
        action,
        error: FENCE_ERROR.SCREEN_CHANGED,
        reason: 'generation_mismatch',
        current_generation_id: s.generationId,
        override_attempted: overrideAttempted,
        at: t,
      };
    }
    return { ok: true, nodeId, action, checked: true, generation_id: s.generationId, at: t };
  }

  snapshot(nodeId) {
    const s = this.nodes.get(nodeId);
    if (!s) return { nodeId, generation_id: 0, repaint_pending: false, large_repaints: 0, frames: 0, last_capture: null };
    return {
      nodeId,
      generation_id: s.generationId,
      repaint_pending: s.repaintPending,
      large_repaints: s.largeRepaints,
      frames: s.frames,
      last_frame_at: s.lastFrameAt,
      last_repaint_at: s.lastRepaintAt,
      last_capture: s.lastCapture ? { ...s.lastCapture } : null,
      history: s.history.map((h) => ({ ...h })),
    };
  }

  reset(nodeId) {
    if (nodeId === undefined) this.nodes.clear();
    else this.nodes.delete(nodeId);
  }
}
