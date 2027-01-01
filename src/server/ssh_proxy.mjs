// Zero-dependency WebSocket <-> SSH interactive PTY proxy.
// Uses system /usr/bin/ssh + Python3 stdlib pty (no npm dependencies).
// Credentials never touch argv, logs, or browser responses:
// - Password uses an ephemeral 0700 SSH_ASKPASS script reading KH_SSH_PW from env.
// - Private key uses an ephemeral 0600 file deleted immediately on close.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,253}$/;
const USER_RE = /^[a-zA-Z0-9._-][a-zA-Z0-9._@-]{0,119}$/;

const PTY_RUNNER = [
  'import os, pty, sys, json, select, struct, fcntl, termios, signal, errno',
  'cols = int(sys.argv[1]); rows = int(sys.argv[2])',
  'cmd = sys.argv[3:]',
  'pid, fd = pty.fork()',
  'if pid == 0:',
  '    os.environ["TERM"] = "xterm-256color"',
  '    os.environ["LANG"] = os.environ.get("LANG", "C.UTF-8")',
  '    os.execvp(cmd[0], cmd)',
  'def set_win(c, r):',
  '    try: fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(4, min(200, r)), max(10, min(400, c)), 0, 0))',
  '    except Exception: pass',
  'set_win(cols, rows)',
  'def send(obj):',
  '    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")',
  '    sys.stdout.flush()',
  'stdin_fd = sys.stdin.fileno()',
  'buf = b""',
  'alive = True',
  'while alive:',
  '    rlist = [fd, stdin_fd]',
  '    try: r, _, _ = select.select(rlist, [], [], 0.2)',
  '    except Exception: break',
  '    if fd in r:',
  '        try:',
  '            data = os.read(fd, 8192)',
  '            if not data: break',
  '            send({"t": "data", "d": data.decode("utf-8", errors="replace")})',
  '        except OSError as e:',
  '            if e.errno == errno.EIO: break',
  '            raise',
  '    if stdin_fd in r:',
  '        chunk = os.read(stdin_fd, 8192)',
  '        if not chunk: break',
  '        buf += chunk',
  '        while b"\\n" in buf:',
  '            line, buf = buf.split(b"\\n", 1)',
  '            if not line: continue',
  '            try: msg = json.loads(line.decode("utf-8", errors="replace"))',
  '            except Exception: continue',
  '            t = msg.get("t")',
  '            if t == "data":',
  '                raw = str(msg.get("d", "")).encode("utf-8", errors="replace")',
  '                if raw: os.write(fd, raw)',
  '            elif t == "resize":',
  '                set_win(int(msg.get("cols", 80)), int(msg.get("rows", 24)))',
  'try: os.kill(pid, signal.SIGTERM)',
  'except Exception: pass',
  'code = 0',
  'try: _, st = os.waitpid(pid, 0); code = os.waitstatus_to_exitcode(st)',
  'except Exception: pass',
  'send({"t": "exit", "code": code})',
].join('\n');

export function validateSshTarget(connection) {
  const host = String(connection?.host || '').trim();
  if (!HOST_RE.test(host)) return { ok: false, error: 'invalid_ssh_host' };
  const port = Number(connection?.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'invalid_ssh_port' };
  const username = String(connection?.username || '').trim();
  if (!USER_RE.test(username)) return { ok: false, error: 'ssh_username_required' };
  return { ok: true, host, port, username };
}

export function createSshProxySession({ ws, connection, dataDir, cols = 100, rows = 30 }) {
  let closed = false;
  let proc = null;
  const tmpFiles = [];
  const cleanupFiles = () => {
    for (const f of tmpFiles.splice(0)) {
      try { fs.rmSync(f, { force: true }); } catch {}
    }
  };
  const sendJson = (obj) => {
    if (!closed && !ws.closed) {
      try { ws.sendText(JSON.stringify(obj)); } catch {}
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (proc) {
      try { proc.stdin.end(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { proc?.kill('SIGKILL'); } catch {} }, 1200).unref?.();
      proc = null;
    }
    cleanupFiles();
    try { if (!ws.closed) ws.close(); } catch {}
  };

  const check = validateSshTarget(connection);
  if (!check.ok) {
    sendJson({ t: 'error', code: check.error, message: check.error });
    close();
    return { close };
  }

  const runId = crypto.randomBytes(6).toString('hex');
  const khDir = dataDir || path.join(os.tmpdir(), 'keyhelm-data');
  try { fs.mkdirSync(khDir, { recursive: true, mode: 0o700 }); } catch {}
  const knownHosts = path.join(khDir, 'ssh_known_hosts');

  const sshArgs = [
    '-tt',
    '-p', String(check.port),
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${knownHosts}`,
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
    '-o', 'NumberOfPasswordPrompts=1',
  ];

  const env = {
    ...process.env,
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || os.tmpdir(),
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
  };

  const hasKey = Boolean(connection.privateKey && (connection.authType === 'key' || !connection.password));
  if (hasKey) {
    const keyFile = path.join(os.tmpdir(), `kh_ssh_key_${runId}`);
    fs.writeFileSync(keyFile, String(connection.privateKey), { mode: 0o600 });
    try { fs.chmodSync(keyFile, 0o600); } catch {}
    tmpFiles.push(keyFile);
    sshArgs.push('-i', keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes');
  } else if (connection.password) {
    const askFile = path.join(os.tmpdir(), `kh_askpass_${runId}.sh`);
    fs.writeFileSync(askFile, '#!/bin/sh\nprintf "%s\\n" "$KH_SSH_PW"\n', { mode: 0o700 });
    try { fs.chmodSync(askFile, 0o700); } catch {}
    tmpFiles.push(askFile);
    env.SSH_ASKPASS = askFile;
    env.SSH_ASKPASS_REQUIRE = 'force';
    env.DISPLAY = ':99';
    env.KH_SSH_PW = String(connection.password);
    sshArgs.push('-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=keyboard-interactive,password');
  } else {
    sendJson({ t: 'error', code: 'ssh_credentials_required', message: 'SSH 비밀번호 또는 개인키가 필요합니다.' });
    close();
    return { close };
  }

  sshArgs.push('--', `${check.username}@${check.host}`);

  const initCols = Math.max(20, Math.min(300, Number(cols) || 100));
  const initRows = Math.max(8, Math.min(120, Number(rows) || 30));

  try {
    proc = spawn('python3', ['-u', '-c', PTY_RUNNER, String(initCols), String(initRows), '/usr/bin/ssh', ...sshArgs], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    sendJson({ t: 'error', code: 'ssh_spawn_failed', message: String(e?.message || e) });
    close();
    return { close };
  }

  sendJson({ t: 'ready', host: check.host, port: check.port, username: check.username });

  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let nl;
    while ((nl = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, nl);
      outBuf = outBuf.slice(nl + 1);
      if (!line) continue;
      if (!closed && !ws.closed) {
        try { ws.sendText(line); } catch {}
      }
    }
  });
  proc.stderr.on('data', (chunk) => {
    const msg = chunk.toString('utf8');
    if (msg.trim()) sendJson({ t: 'data', d: msg.replace(/\n/g, '\r\n') });
  });
  proc.on('error', (e) => {
    sendJson({ t: 'error', code: 'ssh_runtime_error', message: String(e?.message || e) });
    close();
  });
  proc.on('exit', (code) => {
    if (!closed) {
      sendJson({ t: 'exit', code: code ?? 0 });
      close();
    }
  });

  ws.on('text', (raw) => {
    if (closed || !proc || !proc.stdin.writable) return;
    try {
      const msg = JSON.parse(raw);
      if (msg && (msg.t === 'data' || msg.t === 'resize')) {
        proc.stdin.write(`${JSON.stringify(msg)}\n`);
      }
    } catch {
      // Allow raw text fallback
      proc.stdin.write(`${JSON.stringify({ t: 'data', d: String(raw) })}\n`);
    }
  });
  ws.on('close', close);
  ws.on('error', close);

  return { close };
}
