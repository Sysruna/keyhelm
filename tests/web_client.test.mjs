import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { INPUT_KIND, MSG_TYPE, decodeInputPayload, decodePacket, encodeInputPayload, encodePacket } from '../src/web/protocol.js';
import { InputCapture } from '../src/web/input_capture.js';
import { createBrokerServer } from '../src/server/broker.mjs';

test('web protocol encodes/decodes keyboard, mouse, IME, and key_release_all packets', () => {
  const keyPkt = encodePacket({
    msgType: MSG_TYPE.INPUT,
    seqNo: 1,
    ptsUs: 123456n,
    payload: encodeInputPayload({ kind: INPUT_KIND.KEY_DOWN, code: 'KeyA', modifiers: 2 }),
  });
  const decKey = decodePacket(keyPkt);
  assert.equal(decKey.msgType, MSG_TYPE.INPUT);
  assert.equal(decKey.seqNo, 1);
  assert.deepEqual(decodeInputPayload(decKey.payload), { kind: INPUT_KIND.KEY_DOWN, code: 'KeyA', modifiers: 2 });

  const imePayload = encodeInputPayload({ kind: INPUT_KIND.IME_TEXT, text: '한글' });
  assert.deepEqual(decodeInputPayload(imePayload), { kind: INPUT_KIND.IME_TEXT, text: '한글' });

  const movePayload = encodeInputPayload({ kind: INPUT_KIND.MOUSE_MOVE, absolute: false, dx: -15, dy: 42 });
  assert.deepEqual(decodeInputPayload(movePayload), { kind: INPUT_KIND.MOUSE_MOVE, absolute: false, dx: -15, dy: 42 });
});

test('InputCapture locks pointer/keyboard with fallback and releases all held keys on blur', async () => {
  const emitted = [];
  const listeners = new Map();
  const makeEmitter = () => ({
    addEventListener(t, fn) { listeners.set(t, fn); },
    removeEventListener(t) { listeners.delete(t); },
  });
  const win = { ...makeEmitter(), performance: { now: () => 10 } };
  const doc = { ...makeEmitter(), hidden: false, pointerLockElement: null };
  const target = {
    ...makeEmitter(),
    async requestPointerLock(opts) {
      if (opts?.unadjustedMovement) throw new Error('NotSupportedError');
      doc.pointerLockElement = target;
    },
  };
  const nav = {
    keyboard: {
      locked: false,
      async lock() { this.locked = true; },
      unlock() { this.locked = false; },
    },
  };

  const cap = new InputCapture({
    target, win, doc, nav,
    onPacket(pkt, ev) { emitted.push({ pkt: decodePacket(pkt), ev }); },
  });
  cap.attach();

  const ptrRes = await cap.lockPointer();
  assert.deepEqual(ptrRes, { ok: true, unadjusted: false });
  assert.equal(await cap.lockKeyboard(), true);

  cap.handleKeyDown({ code: 'ControlLeft', ctrlKey: true });
  cap.handleKeyDown({ code: 'KeyC', ctrlKey: true });
  assert.equal(cap.heldKeys.size, 2);

  const res = cap.releaseAll('window_blur');
  assert.equal(res.releasedKeys.length, 2);
  assert.equal(cap.heldKeys.size, 0);
  assert.equal(emitted.at(-1).pkt.msgType, MSG_TYPE.KEY_RELEASE_ALL);
  cap.detach();
});

test('broker serves web console static assets', async () => {
  const b = createBrokerServer({ port: 0 });
  const { port } = await b.listen();
  try {
    for (const [path, ct] of [['/', 'text/html'], ['/app.js', 'application/javascript'], ['/worker.js', 'application/javascript'], ['/protocol.js', 'application/javascript'], ['/input_capture.js', 'application/javascript']]) {
      const status = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}${path}`, (res) => {
          res.resume();
          resolve({ code: res.statusCode, type: res.headers['content-type'] });
        }).on('error', reject);
      });
      assert.equal(status.code, 200);
      assert.ok(status.type.includes(ct), `${path} content-type ${status.type}`);
    }
  } finally {
    await b.close();
  }
});
