import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { createBrokerServer } from '../src/server/broker.mjs';
import {
  RfbClient,
  keysymForEvent,
  keyEventBytes,
  pointerEventBytes,
  clientCutTextBytes,
  buildSetPixelFormat,
  buildSetEncodings,
  buildFramebufferUpdateRequest,
  PIXEL_FORMAT_32BPP,
  RFB_BUTTON,
  RFB_ENCODING,
} from '../src/web/rfb_client.js';
import { desEncryptBlock, vncAuthResponse, vncPasswordKey } from '../src/server/vnc_des.mjs';
import { clientMessageLength, VIEW_ONLY_BLOCKED_TYPES, RFB_CLIENT_MSG } from '../src/server/vnc_proxy.mjs';
import { ConnectionStore } from '../src/server/vnc_store.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 2000, interval = 10 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timeout');
    await wait(interval);
  }
}

async function tempDataDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'akvm-vnc-'));
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function mockColorAt(x, y, w, h) {
  if (x < w / 2 && y < h / 2) return [220, 30, 30];
  if (x >= w / 2 && y < h / 2) return [30, 200, 30];
  if (x < w / 2 && y >= h / 2) return [30, 60, 220];
  return [240, 240, 240];
}

// Minimal real RFB server (3.3 / 3.7 / 3.8) with VNC Authentication (type 2) and
// Raw / CopyRect framebuffer updates. Independently implements the wire format.
function createMockVncServer({ width = 64, height = 48, password = 's3cret', version = '003.008', name = 'MockVNC' } = {}) {
  const state = {
    connections: 0,
    closed: 0,
    shared: [],
    authOk: 0,
    authFail: 0,
    keys: [],
    pointers: [],
    cutTexts: [],
    fbRequests: [],
    encodings: [],
    pixelFormats: [],
    challenges: [],
    clientVersions: [],
    autoUpdate: false,
    updateQueued: false,
    unknownMessages: [],
  };
  const sockets = new Set();

  function serverInit() {
    const b = Buffer.alloc(24 + Buffer.byteLength(name));
    b.writeUInt16BE(width, 0);
    b.writeUInt16BE(height, 2);
    b[4] = 32; // bpp
    b[5] = 24; // depth
    b[6] = 0; // little endian
    b[7] = 1; // true colour
    b.writeUInt16BE(255, 8);
    b.writeUInt16BE(255, 10);
    b.writeUInt16BE(255, 12);
    b[14] = 0; // red shift
    b[15] = 8; // green shift
    b[16] = 16; // blue shift
    b.writeUInt32BE(Buffer.byteLength(name), 20);
    b.write(name, 24, 'utf8');
    return b;
  }

  function framebufferUpdate() {
    const header = Buffer.alloc(16);
    header[0] = 0; // FramebufferUpdate
    header[1] = 0;
    header.writeUInt16BE(1, 2); // one rect
    header.writeUInt16BE(0, 4);
    header.writeUInt16BE(0, 6);
    header.writeUInt16BE(width, 8);
    header.writeUInt16BE(height, 10);
    header.writeInt32BE(RFB_ENCODING.RAW, 12);
    const pixels = Buffer.alloc(width * height * 4);
    let p = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const [r, g, b] = mockColorAt(x, y, width, height);
        pixels[p] = r;
        pixels[p + 1] = g;
        pixels[p + 2] = b;
        pixels[p + 3] = 0; // pad byte (client must force alpha=255)
        p += 4;
      }
    }
    return Buffer.concat([header, pixels]);
  }

  function copyRectUpdate({ srcX, srcY, x, y, w, h }) {
    const b = Buffer.alloc(20);
    b[0] = 0;
    b.writeUInt16BE(1, 2);
    b.writeUInt16BE(x, 4);
    b.writeUInt16BE(y, 6);
    b.writeUInt16BE(w, 8);
    b.writeUInt16BE(h, 10);
    b.writeInt32BE(RFB_ENCODING.COPY_RECT, 12);
    b.writeUInt16BE(srcX, 16);
    b.writeUInt16BE(srcY, 18);
    return b;
  }

  const server = net.createServer((sock) => {
    state.connections += 1;
    sockets.add(sock);
    let buf = Buffer.alloc(0);
    let phase = 'client_version';
    let challenge = null;
    let expected = null;
    let chosenType = 0;

    const write = (b) => { if (!sock.destroyed) sock.write(b); };
    const sendUpdate = () => {
      if (phase !== 'normal') return;
      if (state.autoUpdate || state.updateQueued) {
        state.updateQueued = false;
        write(framebufferUpdate());
      }
    };

    write(Buffer.from(`RFB ${version}\n`, 'latin1'));

    sock.on('close', () => { state.closed += 1; sockets.delete(sock); });
    sock.on('error', () => {});

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (phase === 'client_version') {
          if (buf.length < 12) return;
          const line = buf.subarray(0, 12).toString('latin1');
          buf = buf.subarray(12);
          state.clientVersions.push(line.trim());
          if (!/^RFB \d{3}\.\d{3}\n$/.test(line)) { phase = 'dead'; sock.destroy(); return; }
          if (version === '003.003') {
            if (password) {
              write(u32(2));
              challenge = crypto.randomBytes(16);
              expected = vncAuthResponse(password, challenge);
              state.challenges.push(challenge.toString('hex'));
              write(challenge);
              phase = 'auth_resp';
            } else {
              write(u32(1));
              phase = 'client_init';
            }
          } else {
            const types = password ? [2] : [1];
            write(Buffer.from([types.length, ...types]));
            phase = 'sec_choice';
          }
          continue;
        }
        if (phase === 'sec_choice') {
          if (buf.length < 1) return;
          chosenType = buf[0];
          buf = buf.subarray(1);
          if (chosenType === 2 && password) {
            challenge = crypto.randomBytes(16);
            expected = vncAuthResponse(password, challenge);
            state.challenges.push(challenge.toString('hex'));
            write(challenge);
            phase = 'auth_resp';
          } else if (chosenType === 1 && !password) {
            if (version === '003.008') write(u32(0));
            phase = 'client_init';
          } else {
            write(u32(1));
            if (version === '003.008') {
              const reason = Buffer.from('bad security type', 'utf8');
              write(Buffer.concat([u32(reason.length), reason]));
            }
            phase = 'dead';
            sock.end();
            return;
          }
          continue;
        }
        if (phase === 'auth_resp') {
          if (buf.length < 16) return;
          const resp = buf.subarray(0, 16);
          buf = buf.subarray(16);
          if (resp.equals(expected)) {
            state.authOk += 1;
            if (version !== '003.003') write(u32(0));
            phase = 'client_init';
          } else {
            state.authFail += 1;
            if (version !== '003.003') {
              const reason = Buffer.from('authentication failure', 'utf8');
              write(version === '003.008' ? Buffer.concat([u32(1), u32(reason.length), reason]) : u32(1));
            }
            phase = 'dead';
            sock.end();
            return;
          }
          continue;
        }
        if (phase === 'client_init') {
          if (buf.length < 1) return;
          state.shared.push(buf[0]);
          buf = buf.subarray(1);
          write(serverInit());
          phase = 'normal';
          continue;
        }
        if (phase !== 'normal') return;
        if (buf.length < 1) return;
        const type = buf[0];
        if (type === 0) {
          if (buf.length < 20) return;
          state.pixelFormats.push({
            bpp: buf[4], depth: buf[5], bigEndian: buf[6], trueColour: buf[7],
            redMax: buf.readUInt16BE(8), greenMax: buf.readUInt16BE(10), blueMax: buf.readUInt16BE(12),
            redShift: buf[14], greenShift: buf[15], blueShift: buf[16],
          });
          buf = buf.subarray(20);
          continue;
        }
        if (type === 2) {
          if (buf.length < 4) return;
          const n = buf.readUInt16BE(2);
          if (buf.length < 4 + n * 4) return;
          const list = [];
          for (let i = 0; i < n; i += 1) list.push(buf.readInt32BE(4 + i * 4));
          state.encodings.push(list);
          buf = buf.subarray(4 + n * 4);
          continue;
        }
        if (type === 3) {
          if (buf.length < 10) return;
          state.fbRequests.push({
            incremental: buf[1] !== 0,
            x: buf.readUInt16BE(2), y: buf.readUInt16BE(4),
            w: buf.readUInt16BE(6), h: buf.readUInt16BE(8),
          });
          buf = buf.subarray(10);
          sendUpdate();
          continue;
        }
        if (type === 4) {
          if (buf.length < 8) return;
          state.keys.push({ down: buf[1] !== 0, keysym: buf.readUInt32BE(4) });
          buf = buf.subarray(8);
          continue;
        }
        if (type === 5) {
          if (buf.length < 6) return;
          state.pointers.push({ mask: buf[1], x: buf.readUInt16BE(2), y: buf.readUInt16BE(4) });
          buf = buf.subarray(6);
          continue;
        }
        if (type === 6) {
          if (buf.length < 8) return;
          const len = buf.readUInt32BE(4);
          if (buf.length < 8 + len) return;
          state.cutTexts.push(buf.subarray(8, 8 + len).toString('utf8'));
          buf = buf.subarray(8 + len);
          continue;
        }
        state.unknownMessages.push(type);
        buf = Buffer.alloc(0);
        return;
      }
    });
  });

  return {
    state,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
      setTimeout(resolve, 30);
    }),
    triggerUpdate() { state.updateQueued = true; },
    pushCopyRect(rect) {
      for (const s of sockets) if (!s.destroyed) s.write(copyRectUpdate(rect));
    },
  };
}

function createRenderer() {
  const r = {
    width: 0, height: 0, updates: [], copies: [], resized: 0,
    resize(w, h) { r.width = w; r.height = h; r.resized += 1; },
    update(u) { r.updates.push(u); },
    copyRect(c) { r.copies.push(c); },
    pixelAt(x, y) {
      // Find the last raw update covering (x,y); assumes single full-screen update first.
      for (let i = r.updates.length - 1; i >= 0; i -= 1) {
        const u = r.updates[i];
        if (x >= u.x && y >= u.y && x < u.x + u.width && y < u.y + u.height) {
          const idx = ((y - u.y) * u.width + (x - u.x)) * 4;
          return [u.pixels[idx], u.pixels[idx + 1], u.pixels[idx + 2], u.pixels[idx + 3]];
        }
      }
      return null;
    },
  };
  return r;
}

function wsUrl(port, id, { viewOnly, param = 'id' } = {}) {
  const q = viewOnly === undefined ? '' : `&viewOnly=${viewOnly ? 1 : 0}`;
  return `ws://127.0.0.1:${port}/api/vnc-proxy?${param}=${encodeURIComponent(id)}${q}`;
}

// ------------------------------------------------------------------ tests

test('DES implementation matches FIPS 46-3 vectors and RFC 6143 VNC auth response', () => {
  const ct1 = desEncryptBlock(Buffer.from('0123456789abcdef', 'hex'), Buffer.from('4e6f772069732074', 'hex'));
  assert.equal(ct1.toString('hex'), '3fa40e8a984d4815');
  const ct2 = desEncryptBlock(Buffer.from('133457799bbcdff1', 'hex'), Buffer.from('0123456789abcdef', 'hex'));
  assert.equal(ct2.toString('hex'), '85e813540f0ab405');
  assert.equal(vncPasswordKey('password').toString('hex'), '0e86ceceeef64e26');
  const challenge = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  assert.equal(vncAuthResponse('password', challenge).toString('hex'), 'b866924125c8eebb9debc1db61c538e2');
  // 8-byte truncation + zero padding
  assert.equal(vncAuthResponse('password-ignored-tail', challenge).toString('hex'), 'b866924125c8eebb9debc1db61c538e2');
});

test('ConnectionStore keeps passwords server-side only, uses 0600 and applies password update rules', async () => {
  const dir = await tempDataDir();
  const store = new ConnectionStore({ dataDir: dir });
  const created = store.create({ name: 'Lab PC', host: '10.0.0.5', password: 'topsecret', note: 'rack 2' });
  assert.equal(created.ok, true);
  assert.equal(created.connection.port, 5900);
  assert.equal(created.connection.protocol, 'vnc');
  assert.equal(created.connection.viewOnly, true);
  assert.equal(created.connection.hasPassword, true);
  assert.equal('password' in created.connection, false);
  assert.equal(JSON.stringify(created).includes('topsecret'), false);

  const file = path.join(dir, 'connections.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(file, 'utf8').includes('topsecret'), true); // stored server-side for proxy auth

  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(JSON.stringify(list).includes('topsecret'), false);
  assert.equal(store.getWithSecret(created.connection.id).password, 'topsecret');

  // empty / omitted password keeps existing
  const keep = store.update(created.connection.id, { name: 'Lab PC 2', password: '' });
  assert.equal(keep.ok, true);
  assert.equal(keep.connection.hasPassword, true);
  assert.equal(store.getWithSecret(created.connection.id).password, 'topsecret');

  // new password replaces
  store.update(created.connection.id, { password: 'newpass' });
  assert.equal(store.getWithSecret(created.connection.id).password, 'newpass');

  // clearPassword removes
  const cleared = store.update(created.connection.id, { clearPassword: true });
  assert.equal(cleared.connection.hasPassword, false);
  assert.equal(store.getWithSecret(created.connection.id).password, null);

  // validation
  assert.equal(store.create({ host: '' }).ok, false);
  assert.equal(store.create({ host: 'h', port: 70000 }).ok, false);
  assert.equal(store.create({ host: 'h', protocol: 'telnet' }).ok, false);
  assert.equal(store.update('missing', { name: 'x' }).ok, false);
  assert.equal(store.remove(created.connection.id).ok, true);
  assert.equal(store.list().length, 0);
});

test('connections HTTP API CRUD never returns plaintext passwords and validates input', async () => {
  const dir = await tempDataDir();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const empty = await fetch(`${base}/api/connections`).then((r) => r.json());
    assert.deepEqual(empty.connections, []);

    const bad = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: '', port: 5900 }),
    });
    assert.equal(bad.status, 400);

    const createdRes = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Office', host: '198.51.100.20', port: 5901, password: 'p@ss-1234', viewOnly: false, group: 'office' }),
    });
    assert.equal(createdRes.status, 201);
    const createdRaw = await createdRes.text();
    assert.equal(createdRaw.includes('p@ss-1234'), false);
    const created = JSON.parse(createdRaw).connection;
    assert.equal(created.hasPassword, true);
    assert.equal(created.viewOnly, false);
    assert.equal(created.group, 'office');
    assert.equal(created.port, 5901);

    const one = await fetch(`${base}/api/connections/${created.id}`).then((r) => r.text());
    assert.equal(one.includes('p@ss-1234'), false);
    assert.equal(JSON.parse(one).connection.hasPassword, true);

    const patched = await fetch(`${base}/api/connections/${created.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Office 2', password: '' }),
    });
    const patchedRaw = await patched.text();
    assert.equal(patchedRaw.includes('p@ss-1234'), false);
    assert.equal(JSON.parse(patchedRaw).connection.name, 'Office 2');
    assert.equal(JSON.parse(patchedRaw).connection.hasPassword, true);

    const replaced = await fetch(`${base}/api/connections/${created.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'rotated-99' }),
    }).then((r) => r.text());
    assert.equal(replaced.includes('rotated-99'), false);
    assert.equal(JSON.parse(replaced).connection.hasPassword, true);

    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')).connections[0];
    assert.equal(stored.password, 'rotated-99');

    const listRaw = await fetch(`${base}/api/connections`).then((r) => r.text());
    assert.equal(listRaw.includes('rotated-99'), false);

    const missing = await fetch(`${base}/api/connections/conn_nope`, { method: 'DELETE' });
    assert.equal(missing.status, 404);

    const del = await fetch(`${base}/api/connections/${created.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await fetch(`${base}/api/connections`).then((r) => r.json())).connections.length, 0);
  } finally {
    await broker.close();
  }
});

test('layouts HTTP API persists the wall layout to layouts.json with 0600 permissions', async () => {
  const dir = await tempDataDir();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const initial = await fetch(`${base}/api/layouts`).then((r) => r.json());
    assert.equal(initial.ok, true);
    assert.equal(initial.layout, null);

    const wall = {
      preset: 'free',
      tiles: [{ id: 't_1', connectionId: 'conn_a', x: 0.1, y: 0.2, w: 0.5, h: 0.4, viewOnly: true, z: 2 }],
      z: 2,
      maxTileId: null,
    };
    const saved = await fetch(`${base}/api/layouts`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wall }),
    });
    assert.equal(saved.status, 200);
    const got = await fetch(`${base}/api/layouts`).then((r) => r.json());
    assert.deepEqual(got.layout.wall, wall);
    assert.ok(got.layout.savedAt);
    const file = path.join(dir, 'layouts.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const invalid = await fetch(`${base}/api/layouts`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wall: { tiles: 'not-an-array' } }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    await broker.close();
  }
});

test('broker serves the VNC console assets and the demo node default is gone', async () => {
  const dir = await tempDataDir();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const [p, ct] of [['/', 'text/html'], ['/app.js', 'application/javascript'], ['/rfb_client.js', 'application/javascript'], ['/worker.js', 'application/javascript'], ['/protocol.js', 'application/javascript'], ['/input_capture.js', 'application/javascript']]) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 200, p);
      assert.ok(res.headers.get('content-type').includes(ct), `${p} content-type`);
    }
    const html = await fetch(`${base}/`).then((r) => r.text());
    const app = await fetch(`${base}/app.js`).then((r) => r.text());
    const rfb = await fetch(`${base}/rfb_client.js`).then((r) => r.text());
    assert.equal(html.includes('demo-node'), false);
    assert.equal(app.includes('demo-node'), false);
    assert.match(html, /연결 추가/);
    assert.match(html, /자유 배치/);
    assert.match(html, /뷰온리|전체 읽기 전용/);
    assert.equal(/https?:\/\/cdn|unpkg|jsdelivr|cdnjs/.test(html + app + rfb), false, 'no external CDN references');
  } finally {
    await broker.close();
  }
});

test('RFB client message parser computes lengths and marks view-only blocked types', () => {
  const mk = (type, len) => { const b = Buffer.alloc(len); b[0] = type; return b; };
  assert.equal(clientMessageLength(mk(0, 20)), 20);
  const enc = Buffer.from([2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(clientMessageLength(enc), 12);
  assert.equal(clientMessageLength(enc, 0), 12);
  assert.equal(clientMessageLength(Buffer.from([2, 0])), 0); // need more
  assert.equal(clientMessageLength(mk(3, 10)), 10);
  assert.equal(clientMessageLength(mk(4, 8)), 8);
  assert.equal(clientMessageLength(mk(5, 6)), 6);
  const cut = Buffer.alloc(8 + 5); cut[0] = 6; cut.writeUInt32BE(5, 4);
  assert.equal(clientMessageLength(cut), 13);
  const extCut = Buffer.alloc(8); extCut[0] = 6; extCut.writeUInt32BE(0x80000001, 4);
  assert.equal(clientMessageLength(extCut), -1);
  assert.equal(clientMessageLength(mk(150, 10)), 10);
  const desktop = Buffer.alloc(8 + 16 * 2); desktop[0] = 251; desktop[6] = 2;
  assert.equal(clientMessageLength(desktop), 40);
  assert.equal(clientMessageLength(Buffer.from([99, 0])), -1);

  assert.equal(VIEW_ONLY_BLOCKED_TYPES.has(RFB_CLIENT_MSG.KEY_EVENT), true);
  assert.equal(VIEW_ONLY_BLOCKED_TYPES.has(RFB_CLIENT_MSG.POINTER_EVENT), true);
  assert.equal(VIEW_ONLY_BLOCKED_TYPES.has(RFB_CLIENT_MSG.CLIENT_CUT_TEXT), true);
  assert.equal(VIEW_ONLY_BLOCKED_TYPES.has(RFB_CLIENT_MSG.FRAMEBUFFER_UPDATE_REQUEST), false);
  assert.equal(VIEW_ONLY_BLOCKED_TYPES.has(RFB_CLIENT_MSG.SET_ENCODINGS), false);
});

test('RFB input encoders map keysyms, pointer and clipboard bytes', () => {
  assert.equal(keysymForEvent({ key: 'a', code: 'KeyA' }), 0x61);
  assert.equal(keysymForEvent({ key: 'Enter', code: 'Enter' }), 0xff0d);
  assert.equal(keysymForEvent({ key: 'ArrowLeft', code: 'ArrowLeft' }), 0xff51);
  assert.equal(keysymForEvent({ key: 'Shift', code: 'ShiftRight' }), 0xffe2);
  assert.equal(keysymForEvent({ key: 'Control', code: 'ControlLeft' }), 0xffe3);
  assert.equal(keysymForEvent({ key: '한', code: 'KeyG' }), 0x01000000 | 0xd55c);
  assert.equal(keysymForEvent({ key: 'F5', code: 'F5' }), 0xffc2);

  const kd = keyEventBytes(true, 0x61);
  assert.equal(kd.length, 8);
  assert.equal(kd[0], 4);
  assert.equal(kd[1], 1);
  assert.equal(new DataView(kd.buffer).getUint32(4, false), 0x61);
  assert.equal(keyEventBytes(false, 0x61)[1], 0);

  const pe = pointerEventBytes(RFB_BUTTON.LEFT | RFB_BUTTON.WHEEL_UP, 10, 20);
  assert.equal(pe[0], 5);
  assert.equal(pe[1], 1 | 8);
  assert.equal(new DataView(pe.buffer).getUint16(2, false), 10);
  assert.equal(new DataView(pe.buffer).getUint16(4, false), 20);

  const cut = clientCutTextBytes('안녕');
  assert.equal(cut[0], 6);
  assert.equal(new DataView(cut.buffer).getUint32(4, false), Buffer.byteLength('안녕'));
  assert.equal(Buffer.from(cut.subarray(8)).toString('utf8'), '안녕');

  const pf = buildSetPixelFormat(PIXEL_FORMAT_32BPP);
  assert.equal(pf.length, 20);
  assert.equal(pf[0], 0);
  assert.equal(pf[4], 32);
  assert.equal(pf[7], 1);
  assert.equal(pf[14], 0);
  assert.equal(pf[15], 8);
  assert.equal(pf[16], 16);

  const enc = buildSetEncodings([0, 1]);
  assert.equal(enc.length, 12);
  assert.equal(enc[0], 2);
  assert.equal(new DataView(enc.buffer).getUint16(2, false), 2);

  const req = buildFramebufferUpdateRequest({ incremental: false, width: 800, height: 600 });
  assert.equal(req.length, 10);
  assert.equal(req[0], 3);
  assert.equal(req[1], 0);
  assert.equal(new DataView(req.buffer).getUint16(6, false), 800);
  assert.equal(new DataView(req.buffer).getUint16(8, false), 600);
});

test('end-to-end: RFB 3.8 VNC auth proxy — connect, render pixels, relay input, live view-only', async () => {
  const dir = await tempDataDir();
  const mock = createMockVncServer({ width: 64, height: 48, password: 's3cret' });
  const mockPort = await mock.listen();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mock', host: '127.0.0.1', port: mockPort, password: 's3cret', viewOnly: false }),
    }).then((r) => r.json());
    const id = created.connection.id;

    mock.triggerUpdate();
    const renderer = createRenderer();
    const statuses = [];
    const client = new RfbClient({ url: wsUrl(port, id, { viewOnly: false }), renderer, viewOnly: false, onStatus: (s) => statuses.push(s.state) });
    const info = await client.connect();
    assert.deepEqual(info, { width: 64, height: 48, name: 'MockVNC' });
    assert.equal(mock.state.authOk, 1, 'proxy completed VNC DES authentication server-side');
    assert.equal(mock.state.clientVersions[0], 'RFB 003.008');
    assert.deepEqual(mock.state.shared, [1]);
    await waitFor(() => mock.state.pixelFormats.length >= 1 && mock.state.encodings.length >= 1);
    assert.equal(mock.state.pixelFormats[0].bpp, 32);
    assert.equal(mock.state.pixelFormats[0].redShift, 0);
    assert.equal(mock.state.pixelFormats[0].greenShift, 8);
    assert.equal(mock.state.pixelFormats[0].blueShift, 16);
    assert.deepEqual(mock.state.encodings[0], [0, 1]);

    await waitFor(() => renderer.updates.length >= 1);
    const u = renderer.updates[0];
    assert.equal(u.width, 64);
    assert.equal(u.height, 48);
    assert.equal(u.pixels.length, 64 * 48 * 4);
    // Color blocks (from mock) and alpha forced to 255
    assert.deepEqual(renderer.pixelAt(5, 5), [220, 30, 30, 255]);
    assert.deepEqual(renderer.pixelAt(50, 5), [30, 200, 30, 255]);
    assert.deepEqual(renderer.pixelAt(5, 40), [30, 60, 220, 255]);
    assert.deepEqual(renderer.pixelAt(50, 40), [240, 240, 240, 255]);

    // Input reaches the VNC server in control mode
    assert.equal(client.sendKey(true, 0x61), true);
    assert.equal(client.sendKey(false, 0x61), true);
    assert.equal(client.sendPointer(RFB_BUTTON.LEFT, 12, 34), true);
    assert.equal(client.sendCutText('hello vnc'), true);
    await waitFor(() => mock.state.keys.length >= 2 && mock.state.pointers.length >= 1 && mock.state.cutTexts.length >= 1);
    assert.deepEqual(mock.state.keys.slice(0, 2), [{ down: true, keysym: 0x61 }, { down: false, keysym: 0x61 }]);
    assert.deepEqual(mock.state.pointers[0], { mask: 1, x: 12, y: 34 });
    assert.equal(mock.state.cutTexts[0], 'hello vnc');

    // Switch to view-only at runtime: browser guard stops sending AND proxy filters raw frames
    client.setViewOnly(true);
    await wait(40);
    const keysBefore = mock.state.keys.length;
    const ptrBefore = mock.state.pointers.length;
    const cutBefore = mock.state.cutTexts.length;
    assert.equal(client.sendKey(true, 0x62), false, 'client-side view-only guard');
    assert.equal(client.sendPointer(RFB_BUTTON.LEFT, 1, 1), false, 'client-side view-only guard');
    assert.equal(client.sendCutText('blocked by client'), false, 'client-side view-only guard');
    // Bypass the browser guard and push raw RFB input frames through the WebSocket
    assert.equal(client._rawSend(keyEventBytes(true, 0x63)), true);
    assert.equal(client._rawSend(keyEventBytes(false, 0x63)), true);
    assert.equal(client._rawSend(pointerEventBytes(RFB_BUTTON.LEFT, 5, 6)), true);
    assert.equal(client._rawSend(clientCutTextBytes('blocked by proxy')), true);
    await wait(80);
    assert.equal(mock.state.keys.length, keysBefore, 'KeyEvent filtered by server proxy in view-only');
    assert.equal(mock.state.pointers.length, ptrBefore, 'PointerEvent filtered by server proxy in view-only');
    assert.equal(mock.state.cutTexts.length, cutBefore, 'ClientCutText filtered by server proxy in view-only');

    // Non-input client messages still flow in view-only (framebuffer updates keep working)
    const reqBefore = mock.state.fbRequests.length;
    assert.equal(client.requestUpdate(true), true);
    await waitFor(() => mock.state.fbRequests.length > reqBefore);

    // Back to control mode: input works again immediately (live toggle)
    client.setViewOnly(false);
    await wait(40);
    assert.equal(client.sendKey(true, 0x64), true);
    await waitFor(() => mock.state.keys.some((k) => k.keysym === 0x64 && k.down));

    client.disconnect();
    await waitFor(() => mock.state.closed >= 1);
    await wait(20);
    assert.ok(broker.vncSessions.size <= 1);
  } finally {
    await broker.close();
    await mock.close();
  }
});

test('proxy enforces server-side view-only when opened with viewOnly=1 and toggles live', async () => {
  const dir = await tempDataDir();
  const mock = createMockVncServer({ width: 32, height: 24, password: 'pw1234' });
  const mockPort = await mock.listen();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mock2', host: '127.0.0.1', port: mockPort, password: 'pw1234', viewOnly: false }),
    }).then((r) => r.json());
    const id = created.connection.id;

    // Client is in control mode locally, but the proxy was opened viewOnly=1.
    const renderer = createRenderer();
    const client = new RfbClient({ url: wsUrl(port, id, { viewOnly: true }), renderer, viewOnly: false });
    mock.triggerUpdate();
    await client.connect();
    await waitFor(() => renderer.updates.length >= 1);

    assert.equal(client.sendKey(true, 0x65), true, 'client sent the frame');
    assert.equal(client.sendPointer(RFB_BUTTON.LEFT, 3, 4), true);
    assert.equal(client.sendCutText('hidden'), true);
    // Strict Read-Only allowlist: anything besides 0/2/3 is blocked, e.g. SetDesktopSize(251)
    const setDesktopSize = new Uint8Array(8);
    setDesktopSize[0] = 251;
    assert.equal(client._rawSend(setDesktopSize), true);
    await wait(80);
    assert.equal(mock.state.keys.length, 0, 'proxy dropped KeyEvent in viewOnly=1 session');
    assert.equal(mock.state.pointers.length, 0, 'proxy dropped PointerEvent in viewOnly=1 session');
    assert.equal(mock.state.cutTexts.length, 0, 'proxy dropped ClientCutText in viewOnly=1 session');
    assert.equal(mock.state.unknownMessages.length, 0, 'non-allowlisted client message dropped');
    assert.ok(mock.state.fbRequests.length >= 1, 'framebuffer requests still forwarded');
    assert.ok(mock.state.encodings.length >= 1, 'SetEncodings still forwarded');
    assert.ok(mock.state.pixelFormats.length >= 1, 'SetPixelFormat still forwarded');
    assert.equal(broker.vncSessions.size, 1);
    const session = [...broker.vncSessions][0];
    assert.equal(session.stats.blockedKeyEvents, 1);
    assert.equal(session.stats.blockedPointerEvents, 1);
    assert.equal(session.stats.blockedCutTexts, 1);
    assert.equal(session.stats.blockedOtherClientMessages, 1);
    assert.equal(session.stats.blockedClientMessages, 4);

    // Live toggle off: the same client session can now control
    client.setViewOnly(false);
    await wait(40);
    assert.equal(client.sendKey(true, 0x66), true);
    await waitFor(() => mock.state.keys.some((k) => k.keysym === 0x66));

    client.disconnect();
    await wait(60);
  } finally {
    await broker.close();
    await mock.close();
  }
});

test('turning view-only on releases held keys and mouse buttons upstream', async () => {
  const dir = await tempDataDir();
  const mock = createMockVncServer({ width: 32, height: 24, password: 'pw' });
  const mockPort = await mock.listen();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mock3', host: '127.0.0.1', port: mockPort, password: 'pw', viewOnly: false }),
    }).then((r) => r.json());
    const id = created.connection.id;
    const renderer = createRenderer();
    const client = new RfbClient({ url: wsUrl(port, id, { viewOnly: false }), renderer, viewOnly: false });
    await client.connect();

    client.sendKey(true, 0xffe1); // Shift down
    client.sendKey(true, 0x41); // A down
    client.sendPointer(RFB_BUTTON.LEFT, 9, 8);
    await waitFor(() => mock.state.keys.length === 2 && mock.state.pointers.length === 1);

    client.setViewOnly(true);
    await waitFor(() => mock.state.keys.length >= 4 && mock.state.pointers.length >= 2);
    const releases = mock.state.keys.slice(2);
    assert.equal(releases.length, 2);
    assert.ok(releases.every((k) => k.down === false), 'held keys released as KeyEvent(up)');
    assert.deepEqual(releases.map((k) => k.keysym).sort(), [0x41, 0xffe1].sort());
    assert.deepEqual(mock.state.pointers.at(-1), { mask: 0, x: 9, y: 8 }, 'held mouse button released');
    const session = [...broker.vncSessions][0];
    assert.equal(session._debug.heldKeys.size, 0);
    assert.equal(session._debug.getPointerMask(), 0);
    client.disconnect();
    await wait(60);
  } finally {
    await broker.close();
    await mock.close();
  }
});

test('wrong password fails with authentication_failed and password never reaches the browser', async () => {
  const dir = await tempDataDir();
  const mock = createMockVncServer({ width: 16, height: 16, password: 'rightpass' });
  const mockPort = await mock.listen();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', host: '127.0.0.1', port: mockPort, password: 'wrongpass' }),
    }).then((r) => r.json());
    const id = created.connection.id;
    const client = new RfbClient({ url: wsUrl(port, id, { viewOnly: false }), renderer: createRenderer(), viewOnly: false });
    await assert.rejects(() => client.connect(), (err) => {
      assert.equal(err.code, 'authentication_failed');
      return true;
    });
    assert.equal(mock.state.authFail, 1);
    // The stored password was used to answer the challenge, never sent in clear text to the client.
    assert.equal(client.lastError.code, 'authentication_failed');
    const connJson = JSON.stringify(await fetch(`${base}/api/connections`).then((r) => r.json()));
    assert.equal(connJson.includes('wrongpass'), false);
    const noPw = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'NoPw', host: '127.0.0.1', port: mockPort }),
    }).then((r) => r.json());
    const c2 = new RfbClient({ url: wsUrl(port, noPw.connection.id, { viewOnly: false }), renderer: createRenderer(), viewOnly: false });
    await assert.rejects(() => c2.connect(), (err) => err.code === 'password_required');
  } finally {
    await broker.close();
    await mock.close();
  }
});

test('proxy negotiates RFB 3.3 and RFB 3.8 None-auth servers', async () => {
  const dir = await tempDataDir();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  const m33 = createMockVncServer({ width: 20, height: 10, password: 'p33', version: '003.003', name: 'VNC33' });
  const m38 = createMockVncServer({ width: 24, height: 12, password: null, version: '003.008', name: 'VNC38-none' });
  const p33 = await m33.listen();
  const p38 = await m38.listen();
  try {
    const c33 = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'v33', host: '127.0.0.1', port: p33, password: 'p33' }),
    }).then((r) => r.json());
    const c38 = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'v38', host: '127.0.0.1', port: p38 }),
    }).then((r) => r.json());

    m33.triggerUpdate();
    const r33 = createRenderer();
    const cl33 = new RfbClient({ url: wsUrl(port, c33.connection.id, { viewOnly: true }), renderer: r33, viewOnly: true });
    assert.deepEqual(await cl33.connect(), { width: 20, height: 10, name: 'VNC33' });
    assert.equal(m33.state.authOk, 1);
    assert.equal(m33.state.clientVersions[0], 'RFB 003.003');
    await waitFor(() => r33.updates.length >= 1);
    assert.deepEqual(r33.pixelAt(2, 2), [220, 30, 30, 255]);
    cl33.disconnect();

    m38.triggerUpdate();
    const r38 = createRenderer();
    const cl38 = new RfbClient({ url: wsUrl(port, c38.connection.id, { viewOnly: true }), renderer: r38, viewOnly: true });
    assert.deepEqual(await cl38.connect(), { width: 24, height: 12, name: 'VNC38-none' });
    assert.equal(m38.state.clientVersions[0], 'RFB 003.008');
    await waitFor(() => r38.updates.length >= 1);
    assert.deepEqual(r38.pixelAt(20, 2), [30, 200, 30, 255]);
    cl38.disconnect();
    await wait(60);
  } finally {
    await broker.close();
    await m33.close();
    await m38.close();
  }
});

test('proxy rejects unknown connection ids with HTTP 404 and accepts the connectionId alias', async () => {
  const dir = await tempDataDir();
  const mock = createMockVncServer({ width: 16, height: 16, password: 'x' });
  const mockPort = await mock.listen();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(`GET /api/vnc-proxy?id=conn_unknown HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      let data = '';
      sock.on('data', (c) => { data += c.toString('utf8'); });
      sock.on('close', () => {
        if (data.includes('404')) resolve();
        else reject(new Error(`expected 404, got ${data.slice(0, 60)}`));
      });
      sock.on('error', reject);
    });

    const created = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alias', host: '127.0.0.1', port: mockPort, password: 'x' }),
    }).then((r) => r.json());
    const r = createRenderer();
    const client = new RfbClient({ url: wsUrl(port, created.connection.id, { viewOnly: true, param: 'connectionId' }), renderer: r, viewOnly: true });
    const info = await client.connect();
    assert.equal(info.width, 16);
    client.disconnect();
    await wait(40);
  } finally {
    await broker.close();
    await mock.close();
  }
});

test('CopyRect rectangles are passed to the renderer', async () => {
  const dir = await tempDataDir();
  const mock = createMockVncServer({ width: 32, height: 32, password: 'cp' });
  const mockPort = await mock.listen();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Copy', host: '127.0.0.1', port: mockPort, password: 'cp' }),
    }).then((r) => r.json());
    const renderer = createRenderer();
    const client = new RfbClient({ url: wsUrl(port, created.connection.id, { viewOnly: true }), renderer, viewOnly: true });
    await client.connect();
    mock.pushCopyRect({ srcX: 0, srcY: 0, x: 16, y: 0, w: 16, h: 16 });
    await waitFor(() => renderer.copies.length >= 1);
    assert.deepEqual(renderer.copies[0], { x: 16, y: 0, width: 16, height: 16, srcX: 0, srcY: 0 });
    client.disconnect();
    await wait(40);
  } finally {
    await broker.close();
    await mock.close();
  }
});

test('connection defaults: port 5900, protocol vnc, viewOnly true; layout store rejects oversize', async () => {
  const dir = await tempDataDir();
  const store = new ConnectionStore({ dataDir: dir });
  const c = store.create({ host: 'vnc.example.lan' });
  assert.equal(c.connection.name, 'vnc.example.lan');
  assert.equal(c.connection.port, 5900);
  assert.equal(c.connection.protocol, 'vnc');
  assert.equal(c.connection.viewOnly, true);
  assert.equal(c.connection.hasPassword, false);
  assert.equal(c.connection.group, '');
  const updated = store.update(c.connection.id, { viewOnly: false, port: 5902 });
  assert.equal(updated.connection.viewOnly, false);
  assert.equal(updated.connection.port, 5902);

  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  try {
    const big = { wall: { tiles: Array.from({ length: 70 }, (_, i) => ({ id: `t${i}`, connectionId: 'x' })) } };
    const res = await fetch(`http://127.0.0.1:${port}/api/layouts`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(big),
    });
    assert.equal(res.status, 400);
  } finally {
    await broker.close();
  }
});

test('client issues a periodic full (non-incremental) framebuffer request after 60s', async () => {
  const dir = await tempDataDir();
  const mock = createMockVncServer({ width: 16, height: 16, password: 'fr' });
  const mockPort = await mock.listen();
  const broker = createBrokerServer({ port: 0, dataDir: dir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await fetch(`${base}/api/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Full', host: '127.0.0.1', port: mockPort, password: 'fr' }),
    }).then((r) => r.json());
    const renderer = createRenderer();
    const client = new RfbClient({ url: wsUrl(port, created.connection.id, { viewOnly: true }), renderer, viewOnly: true });
    mock.triggerUpdate();
    await client.connect();
    await waitFor(() => mock.state.fbRequests.length >= 1);
    assert.equal(mock.state.fbRequests[0].incremental, false, 'initial request is a full refresh');
    await waitFor(() => renderer.updates.length >= 1);
    await waitFor(() => mock.state.fbRequests.length >= 2);
    assert.equal(mock.state.fbRequests[1].incremental, true, 'follow-up requests are incremental');
    // Simulate 61 seconds passing since the last full request
    client._lastFullAt = Date.now() - 61000;
    assert.equal(client.requestUpdate(true), true);
    await waitFor(() => mock.state.fbRequests.length >= 3);
    assert.equal(mock.state.fbRequests.at(-1).incremental, false, 'periodic refresh is a full request');
    client.disconnect();
    await wait(40);
  } finally {
    await broker.close();
    await mock.close();
  }
});
