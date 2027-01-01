// Zero-dependency on-demand RDP-to-RFB bridge for KeyHelm.
// Spawns ephemeral Xvfb + x11vnc (127.0.0.1 only) + xfreerdp (/from-stdin password)
// ONLY while a browser session is connected, piping directly into KeyHelm's built-in
// createVncProxySession so the browser reuses rfb_client.js with 0MB idle RAM.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createVncProxySession } from './vnc_proxy.mjs';

const HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,253}$/;
const usedDisplays = new Set();
const usedPorts = new Set();

function allocDisplay() {
  for (let d = 50; d < 98; d += 1) {
    if (!usedDisplays.has(d)) { usedDisplays.add(d); return d; }
  }
  return null;
}

function allocRfbPort() {
  for (let p = 15900; p < 15990; p += 1) {
    if (!usedPorts.has(p)) { usedPorts.add(p); return p; }
  }
  return null;
}

function waitTcp(port, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() >= deadline) reject(new Error('rdp_bridge_start_timeout'));
        else setTimeout(attempt, 150);
      });
    };
    attempt();
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function validateRdpTarget(connection) {
  const host = String(connection?.host || '').trim();
  if (!HOST_RE.test(host)) return { ok: false, error: 'invalid_rdp_host' };
  const port = Number(connection?.port || 3389);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'invalid_rdp_port' };
  return { ok: true, host, port };
}

export function createRdpProxySession({ ws, connection, viewOnly = true, log = () => {} }) {
  let closed = false;
  let disp = null;
  let rfbPort = null;
  let xvfb = null;
  let x11vnc = null;
  let rdp = null;
  let vncSession = null;

  const sendCtrl = (obj) => {
    if (!closed && !ws.closed) {
      try { ws.sendText(JSON.stringify(obj)); } catch {}
    }
  };

  const killChild = (p) => {
    if (!p) return;
    try { p.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 800).unref?.();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    try { vncSession?.close(); } catch {}
    vncSession = null;
    killChild(rdp); rdp = null;
    killChild(x11vnc); x11vnc = null;
    killChild(xvfb); xvfb = null;
    if (disp !== null) { usedDisplays.delete(disp); disp = null; }
    if (rfbPort !== null) { usedPorts.delete(rfbPort); rfbPort = null; }
    try { if (!ws.closed) ws.close(); } catch {}
  };

  ws.on('close', close);
  ws.on('error', close);

  const pendingFrames = [];
  const bufferBeforeReady = (bytes) => { if (pendingFrames.length < 16) pendingFrames.push(bytes); };
  ws.on('binary', bufferBeforeReady);

  const check = validateRdpTarget(connection);
  if (!check.ok) {
    sendCtrl({ type: 'error', code: check.error, message: check.error });
    close();
    return { close };
  }

  disp = allocDisplay();
  rfbPort = allocRfbPort();
  if (disp === null || rfbPort === null) {
    sendCtrl({ type: 'error', code: 'rdp_capacity_full', message: '동시 RDP 세션 한도 초과' });
    close();
    return { close };
  }

  const displayStr = `:${disp}`;
  const childEnv = {
    ...process.env,
    HOME: process.env.HOME || '/tmp',
    DISPLAY: displayStr,
    XDG_RUNTIME_DIR: '/tmp',
  };

  (async () => {
    try {
      xvfb = spawn('Xvfb', [displayStr, '-screen', '0', '1280x720x24', '-nolisten', 'tcp', '-ac'], {
        env: childEnv, stdio: 'ignore',
      });
      xvfb.on('error', (e) => {
        if (!closed) { sendCtrl({ type: 'error', code: 'xvfb_failed', message: String(e?.message || e) }); close(); }
      });
      await sleep(350);
      if (closed) return;

      x11vnc = spawn('x11vnc', [
        '-display', displayStr,
        '-localhost',
        '-rfbport', String(rfbPort),
        '-nopw', '-forever', '-shared', '-noxdamage', '-ncache', '0', '-quiet',
      ], { env: childEnv, stdio: 'ignore' });
      x11vnc.on('error', (e) => {
        if (!closed) { sendCtrl({ type: 'error', code: 'x11vnc_failed', message: String(e?.message || e) }); close(); }
      });

      await waitTcp(rfbPort, 6000);
      if (closed) return;

      const rdpArgs = [
        `/v:${check.host}:${check.port}`,
        '/size:1280x720',
        '/bpp:24',
        '/gdi:sw',
        '+clipboard',
        '-wallpaper',
        '-themes',
        '/network:auto',
        '/kbd:0x00000412',
      ];
      if (connection.username) rdpArgs.push(`/u:${String(connection.username).trim()}`);
      if (connection.domain) rdpArgs.push(`/d:${String(connection.domain).trim()}`);
      if (connection.ignoreCert !== false) rdpArgs.push('/cert-ignore');
      if (connection.password) rdpArgs.push('/from-stdin');

      rdp = spawn('xfreerdp', rdpArgs, {
        env: childEnv,
        stdio: [connection.password ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      if (connection.password && rdp.stdin) {
        rdp.stdin.write(`${String(connection.password)}\n`);
        rdp.stdin.end();
      }
      let rdpErr = '';
      rdp.stderr.on('data', (d) => {
        rdpErr = (rdpErr + d.toString('utf8')).slice(-600);
      });
      rdp.on('error', (e) => {
        if (!closed) {
          sendCtrl({ type: 'error', code: 'rdp_spawn_failed', message: String(e?.message || e) });
          close();
        }
      });
      rdp.on('exit', (code) => {
        if (!closed) {
          const authFail = /AUTHENTICATION|LOGON_FAILURE|STATUS_ACCESS_DENIED|ERRCONNECT_LOGON/i.test(rdpErr);
          const msg = authFail ? 'authentication_failed' : `rdp_exited_${code ?? 0}`;
          sendCtrl({ type: 'error', code: authFail ? 'authentication_failed' : 'rdp_closed', message: msg });
          log(`rdp-proxy id=${connection.id} exited code=${code}`);
          close();
        }
      });

      // Pipe built-in KeyHelm RFB proxy to loopback x11vnc
      ws.off?.('binary', bufferBeforeReady);
      ws.removeListener?.('binary', bufferBeforeReady);
      vncSession = createVncProxySession({
        ws,
        connection: { id: connection.id, host: '127.0.0.1', port: rfbPort, password: null },
        viewOnly,
        log,
      });
      for (const f of pendingFrames.splice(0)) {
        try { ws.emit('binary', f); } catch {}
      }
    } catch (e) {
      if (!closed) {
        sendCtrl({ type: 'error', code: 'rdp_bridge_error', message: String(e?.message || e) });
        close();
      }
    }
  })();

  return { close };
}
