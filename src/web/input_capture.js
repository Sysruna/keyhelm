import { INPUT_KIND, MSG_TYPE, encodeInputPayload, encodePacket } from './protocol.js';

export const SYSTEM_SHORTCUT_CODES = [
  'Tab', 'Escape', 'KeyW', 'KeyT', 'KeyN', 'KeyR', 'MetaLeft', 'MetaRight', 'AltLeft', 'AltRight'
];

export function getModifierMask(ev) {
  return (
    (ev.shiftKey ? 1 : 0) |
    (ev.ctrlKey ? 2 : 0) |
    (ev.altKey ? 4 : 0) |
    (ev.metaKey ? 8 : 0)
  );
}

export class InputCapture {
  constructor({ target, win, doc, nav, onPacket }) {
    this.target = target;
    this.win = win || globalThis.window;
    this.doc = doc || globalThis.document;
    this.nav = nav || globalThis.navigator;
    this.onPacket = onPacket;
    this.seqNo = 0;
    this.heldKeys = new Set();
    this.heldButtons = new Set();
    this.isComposing = false;
    this.pointerLocked = false;
    this.keyboardLocked = false;
    this._listeners = [];
  }

  _emit(ev, msgType = MSG_TYPE.INPUT) {
    this.seqNo += 1;
    const payload = encodeInputPayload(ev);
    const pkt = encodePacket({
      msgType,
      seqNo: this.seqNo,
      ptsUs: BigInt(Math.round((this.win?.performance?.now?.() ?? Date.now()) * 1000)),
      payload,
    });
    this.onPacket?.(pkt, ev);
    return pkt;
  }

  async lockPointer() {
    if (!this.target?.requestPointerLock) return { ok: false, unadjusted: false };
    try {
      await this.target.requestPointerLock({ unadjustedMovement: true });
      this.pointerLocked = true;
      return { ok: true, unadjusted: true };
    } catch {
      try {
        await this.target.requestPointerLock();
        this.pointerLocked = true;
        return { ok: true, unadjusted: false };
      } catch {
        return { ok: false, unadjusted: false };
      }
    }
  }

  async lockKeyboard(codes = SYSTEM_SHORTCUT_CODES) {
    const kb = this.nav?.keyboard;
    if (!kb?.lock) return false;
    try {
      await kb.lock(codes);
      this.keyboardLocked = true;
      return true;
    } catch {
      this.keyboardLocked = false;
      return false;
    }
  }

  unlockKeyboard() {
    try {
      this.nav?.keyboard?.unlock?.();
    } finally {
      this.keyboardLocked = false;
    }
  }

  releaseAll(reason = 'manual') {
    const releasedKeys = [...this.heldKeys];
    const releasedButtons = [...this.heldButtons];
    for (const code of releasedKeys) {
      this._emit({ kind: INPUT_KIND.KEY_UP, code, modifiers: 0 });
    }
    for (const button of releasedButtons) {
      this._emit({ kind: INPUT_KIND.MOUSE_UP, button });
    }
    this.heldKeys.clear();
    this.heldButtons.clear();
    this._emit({ kind: INPUT_KIND.KEY_RELEASE_ALL }, MSG_TYPE.KEY_RELEASE_ALL);
    return { reason, releasedKeys, releasedButtons };
  }

  handleKeyDown(ev) {
    if (this.isComposing || ev.isComposing) return;
    ev.preventDefault?.();
    const code = ev.code || ev.key;
    if (!code) return;
    this.heldKeys.add(code);
    this._emit({ kind: INPUT_KIND.KEY_DOWN, code, modifiers: getModifierMask(ev) });
  }

  handleKeyUp(ev) {
    if (this.isComposing || ev.isComposing) return;
    ev.preventDefault?.();
    const code = ev.code || ev.key;
    if (!code) return;
    this.heldKeys.delete(code);
    this._emit({ kind: INPUT_KIND.KEY_UP, code, modifiers: getModifierMask(ev) });
  }

  handleMouseMove(ev) {
    if (this.pointerLocked) {
      this._emit({
        kind: INPUT_KIND.MOUSE_MOVE,
        absolute: false,
        dx: ev.movementX || 0,
        dy: ev.movementY || 0,
      });
    } else if (typeof ev.offsetX === 'number' && typeof ev.offsetY === 'number') {
      this._emit({
        kind: INPUT_KIND.MOUSE_MOVE,
        absolute: true,
        dx: ev.offsetX,
        dy: ev.offsetY,
      });
    }
  }

  handleMouseDown(ev) {
    const button = ev.button ?? 0;
    this.heldButtons.add(button);
    this._emit({ kind: INPUT_KIND.MOUSE_DOWN, button });
  }

  handleMouseUp(ev) {
    const button = ev.button ?? 0;
    this.heldButtons.delete(button);
    this._emit({ kind: INPUT_KIND.MOUSE_UP, button });
  }

  handleWheel(ev) {
    ev.preventDefault?.();
    this._emit({ kind: INPUT_KIND.WHEEL, deltaX: ev.deltaX || 0, deltaY: ev.deltaY || 0 });
  }

  handleCompositionStart() {
    this.isComposing = true;
  }

  handleCompositionEnd(ev) {
    this.isComposing = false;
    if (ev?.data) {
      this._emit({ kind: INPUT_KIND.IME_TEXT, text: ev.data });
    }
  }

  attach() {
    const on = (el, type, fn, opts) => {
      if (!el?.addEventListener) return;
      const bound = fn.bind(this);
      el.addEventListener(type, bound, opts);
      this._listeners.push([el, type, bound, opts]);
    };

    on(this.win, 'keydown', this.handleKeyDown);
    on(this.win, 'keyup', this.handleKeyUp);
    on(this.win, 'blur', () => this.releaseAll('window_blur'));
    on(this.win, 'pagehide', () => this.releaseAll('pagehide'));
    on(this.doc, 'visibilitychange', () => {
      if (this.doc?.hidden) this.releaseAll('visibility_hidden');
    });
    on(this.doc, 'pointerlockchange', () => {
      this.pointerLocked = this.doc?.pointerLockElement === this.target;
      if (!this.pointerLocked) this.releaseAll('pointerlock_exit');
    });
    on(this.target, 'mousemove', this.handleMouseMove);
    on(this.target, 'mousedown', this.handleMouseDown);
    on(this.target, 'mouseup', this.handleMouseUp);
    on(this.target, 'wheel', this.handleWheel, { passive: false });
    on(this.win, 'compositionstart', this.handleCompositionStart);
    on(this.win, 'compositionend', this.handleCompositionEnd);
  }

  detach() {
    for (const [el, type, bound, opts] of this._listeners) {
      el?.removeEventListener?.(type, bound, opts);
    }
    this._listeners = [];
    this.releaseAll('detach');
    this.unlockKeyboard();
  }
}
