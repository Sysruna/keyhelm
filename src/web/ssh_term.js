// Zero-dependency ANSI/UTF-8 interactive terminal widget for KeyHelm SSH proxy.
// Supports basic VT100/xterm colors (16 + 256), cursor movement, clear screen/line,
// alternate screen buffer, scrollback, Korean IME composition, and resize.

const ANSI_16 = [
  '#0f172a', '#ef4444', '#22c55e', '#eab308', '#3b82f6', '#a855f7', '#06b6d4', '#e2e8f0',
  '#475569', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#c084fc', '#22d3ee', '#f8fafc',
];

function ansi256Color(n) {
  if (n < 16) return ANSI_16[n] || '#e2e8f0';
  if (n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const v = (x) => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${v(r)},${v(g)},${v(b)})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

export class SshTermClient {
  constructor({ url, container, onStatus = () => {}, onResize = () => {} }) {
    this.url = url;
    this.container = container;
    this.onStatus = onStatus;
    this.onResize = onResize;
    this.ws = null;
    this.closed = false;
    this.cols = 96;
    this.rows = 28;
    this.curR = 0;
    this.curC = 0;
    this.fg = '';
    this.bg = '';
    this.bold = false;
    this.escBuf = '';
    this.history = [];
    this.lines = [];
    this.maxHistory = 600;
    this.dirty = false;
    this.raf = null;
    this.composing = false;

    this._buildDom();
    this._resetGrid(this.cols, this.rows);
    this._bindEvents();
  }

  _buildDom() {
    this.container.innerHTML = '';
    this.root = document.createElement('div');
    this.root.className = 'ssh-term';
    this.pre = document.createElement('pre');
    this.pre.className = 'ssh-screen';
    this.ime = document.createElement('textarea');
    this.ime.className = 'ssh-ime';
    this.ime.setAttribute('autocapitalize', 'off');
    this.ime.setAttribute('autocomplete', 'off');
    this.ime.setAttribute('autocorrect', 'off');
    this.ime.setAttribute('spellcheck', 'false');
    this.root.append(this.pre, this.ime);
    this.container.appendChild(this.root);

    this.resizeObs = new ResizeObserver(() => this._measureAndResize());
    this.resizeObs.observe(this.root);
  }

  _resetGrid(cols, rows) {
    this.cols = Math.max(24, Math.min(240, cols));
    this.rows = Math.max(8, Math.min(80, rows));
    this.lines = Array.from({ length: this.rows }, () => Array.from({ length: this.cols }, () => null));
    this.curR = Math.min(this.curR, this.rows - 1);
    this.curC = Math.min(this.curC, this.cols - 1);
  }

  _measureAndResize() {
    const w = this.root.clientWidth || 720;
    const h = this.root.clientHeight || 400;
    const charW = 7.45;
    const lineH = 16.5;
    const cols = Math.max(30, Math.min(220, Math.floor((w - 16) / charW)));
    const rows = Math.max(10, Math.min(70, Math.floor((h - 14) / lineH)));
    if (cols === this.cols && rows === this.rows) return;
    const oldLines = this.lines;
    this._resetGrid(cols, rows);
    for (let r = 0; r < Math.min(oldLines.length, rows); r += 1) {
      for (let c = 0; c < Math.min(oldLines[r].length, cols); c += 1) {
        this.lines[r][c] = oldLines[r][c];
      }
    }
    this._scheduleRender();
    this._send({ t: 'resize', cols, rows });
    this.onResize(cols, rows);
  }

  _bindEvents() {
    let tapDown = null;
    this.root.addEventListener('pointerdown', (e) => {
      if (window.getSelection()?.toString()) return;
      if (e.pointerType === 'touch') {
        tapDown = { x: e.clientX, y: e.clientY };
        return;
      }
      try { this.ime.focus({ preventScroll: true }); } catch { this.ime.focus(); }
    });
    this.root.addEventListener('pointerup', (e) => {
      if (e.pointerType !== 'touch' || !tapDown) return;
      const dist = Math.hypot(e.clientX - tapDown.x, e.clientY - tapDown.y);
      tapDown = null;
      if (dist < 10 && !window.getSelection()?.toString()) {
        try { this.ime.focus({ preventScroll: true }); } catch { this.ime.focus(); }
      }
    });
    this.root.addEventListener('pointercancel', () => { tapDown = null; });
    const SENTINEL = ' ';
    const resetIme = () => {
      this.ime.value = SENTINEL;
      try { this.ime.setSelectionRange(1, 1); } catch {}
    };
    resetIme();
    this.ime.addEventListener('focus', () => { this.composing = false; resetIme(); });
    this.ime.addEventListener('blur', () => { this.composing = false; resetIme(); });
    this.ime.addEventListener('compositionstart', () => { this.composing = true; });
    this.ime.addEventListener('compositionend', (e) => {
      this.composing = false;
      const val = e.data || (this.ime.value.startsWith(SENTINEL) ? this.ime.value.slice(1) : this.ime.value);
      resetIme();
      if (val) this.sendData(val.replace(/\r?\n/g, '\r'));
    });
    this.ime.addEventListener('input', (e) => {
      const it = e.inputType || '';
      if (it === 'insertLineBreak' || it === 'insertParagraph') {
        this.composing = false;
        resetIme();
        this.sendData('\r');
        return;
      }
      if (it === 'deleteContentBackward' || it === 'deleteWordBackward') {
        if (!this.composing) {
          resetIme();
          this.sendData('\x7f');
        }
        return;
      }
      if (this.composing || it === 'insertCompositionText') return;
      if ((it === 'insertText' || it === 'insertReplacementText' || it === 'insertFromPaste' || !it) && e.data) {
        resetIme();
        this.sendData(e.data.replace(/\r?\n/g, '\r'));
        return;
      }
      const val = this.ime.value.startsWith(SENTINEL) ? this.ime.value.slice(1) : this.ime.value;
      if (this.ime.value.length === 0) {
        resetIme();
        this.sendData('\x7f');
        return;
      }
      resetIme();
      if (val) this.sendData(val.replace(/\r?\n/g, '\r'));
    });
    this.ime.addEventListener('paste', (e) => {
      const txt = e.clipboardData?.getData('text/plain');
      if (txt) {
        e.preventDefault();
        this.sendData(txt.replace(/\r?\n/g, '\r'));
      }
    });
    this.ime.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Tab') && e.keyCode !== 229) {
        const kmap = { Enter: '\r', Backspace: '\x7f', Tab: '\t' };
        e.preventDefault();
        this.composing = false;
        this.sendData(kmap[e.key]);
        return;
      }
      if (e.isComposing || this.composing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'C' || e.key === 'c')) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) return;
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) {
        const code = e.key.toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) {
          e.preventDefault();
          this.sendData(String.fromCharCode(code - 64));
          return;
        }
      }
      const map = {
        Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b',
        ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
        Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~',
        PageUp: '\x1b[5~', PageDown: '\x1b[6~',
      };
      if (map[e.key]) {
        e.preventDefault();
        this.sendData(map[e.key]);
      }
    });
  }

  _send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify(obj)); } catch {}
    }
  }

  sendData(str) {
    if (!str) return;
    this._send({ t: 'data', d: str });
  }

  focus() {
    try { this.ime.focus({ preventScroll: true }); } catch { this.ime.focus(); }
  }

  connect() {
    this._measureAndResize();
    const sep = this.url.includes('?') ? '&' : '?';
    const fullUrl = `${this.url}${sep}cols=${this.cols}&rows=${this.rows}`;
    this.onStatus({ state: 'connecting', width: this.cols, height: this.rows });
    const ws = new WebSocket(fullUrl);
    this.ws = ws;
    ws.onopen = () => {
      this._send({ t: 'resize', cols: this.cols, rows: this.rows });
      this.focus();
    };
    ws.onmessage = (ev) => {
      if (this.closed) return;
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg.t === 'ready') {
          this.onStatus({ state: 'connected', width: this.cols, height: this.rows });
        } else if (msg.t === 'data') {
          this._write(String(msg.d || ''));
        } else if (msg.t === 'error') {
          this._write(`\r\n\x1b[31m[SSH Error] ${msg.message || msg.code}\x1b[0m\r\n`);
          this.onStatus({ state: 'error', code: msg.code || 'ssh_error', message: msg.message || msg.code });
        } else if (msg.t === 'exit') {
          this._write(`\r\n\x1b[33m[세션 종료 code=${msg.code ?? 0}]\x1b[0m\r\n`);
          this.onStatus({ state: 'disconnected' });
        }
      } catch {
        this._write(String(ev.data || ''));
      }
    };
    ws.onerror = () => {
      if (!this.closed) this.onStatus({ state: 'error', code: 'ws_error', message: 'SSH WebSocket 연결 실패' });
    };
    ws.onclose = () => {
      if (!this.closed) this.onStatus({ state: 'disconnected' });
    };
  }

  disconnect() {
    this.closed = true;
    try { this.resizeObs?.disconnect(); } catch {}
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null; }
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }

  _newLine() {
    const top = this.lines.shift();
    this.history.push(top);
    if (this.history.length > this.maxHistory) this.history.shift();
    this.lines.push(Array.from({ length: this.cols }, () => null));
  }

  _putChar(ch) {
    if (this.curC >= this.cols) {
      this.curC = 0;
      this.curR += 1;
      if (this.curR >= this.rows) { this._newLine(); this.curR = this.rows - 1; }
    }
    const isWide = ch.codePointAt(0) >= 0x1100 && (
      (ch.codePointAt(0) >= 0xac00 && ch.codePointAt(0) <= 0xd7a3) ||
      (ch.codePointAt(0) >= 0x3131 && ch.codePointAt(0) <= 0x318e) ||
      (ch.codePointAt(0) >= 0x4e00 && ch.codePointAt(0) <= 0x9fff)
    );
    this.lines[this.curR][this.curC] = { ch, fg: this.fg, bg: this.bg, bold: this.bold, w: isWide ? 2 : 1 };
    this.curC += 1;
    if (isWide && this.curC < this.cols) {
      this.lines[this.curR][this.curC] = { ch: '', fg: this.fg, bg: this.bg, bold: this.bold, skip: true };
      this.curC += 1;
    }
  }

  _applySgr(params) {
    const list = params.length ? params : [0];
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i];
      if (p === 0) { this.fg = ''; this.bg = ''; this.bold = false; }
      else if (p === 1) this.bold = true;
      else if (p === 22) this.bold = false;
      else if (p >= 30 && p <= 37) this.fg = ANSI_16[p - 30];
      else if (p === 39) this.fg = '';
      else if (p >= 40 && p <= 47) this.bg = ANSI_16[p - 40];
      else if (p === 49) this.bg = '';
      else if (p >= 90 && p <= 97) this.fg = ANSI_16[8 + p - 90];
      else if (p >= 100 && p <= 107) this.bg = ANSI_16[8 + p - 100];
      else if ((p === 38 || p === 48) && list[i + 1] === 5 && list[i + 2] !== undefined) {
        const col = ansi256Color(list[i + 2]);
        if (p === 38) this.fg = col; else this.bg = col;
        i += 2;
      } else if ((p === 38 || p === 48) && list[i + 1] === 2 && list[i + 4] !== undefined) {
        const col = `rgb(${list[i + 2]},${list[i + 3]},${list[i + 4]})`;
        if (p === 38) this.fg = col; else this.bg = col;
        i += 4;
      }
    }
  }

  _handleCsi(final, body) {
    const clean = body.replace(/^\?/, '');
    const params = clean ? clean.split(';').map((x) => (x === '' ? 0 : Number(x))) : [];
    const n = params[0] || 1;
    if (final === 'm') return this._applySgr(params);
    if (final === 'H' || final === 'f') {
      this.curR = Math.max(0, Math.min(this.rows - 1, (params[0] || 1) - 1));
      this.curC = Math.max(0, Math.min(this.cols - 1, (params[1] || 1) - 1));
    } else if (final === 'A') this.curR = Math.max(0, this.curR - n);
    else if (final === 'B') this.curR = Math.min(this.rows - 1, this.curR + n);
    else if (final === 'C') this.curC = Math.min(this.cols - 1, this.curC + n);
    else if (final === 'D') this.curC = Math.max(0, this.curC - n);
    else if (final === 'G') this.curC = Math.max(0, Math.min(this.cols - 1, n - 1));
    else if (final === 'J') {
      const mode = params[0] || 0;
      if (mode === 2 || mode === 3) {
        this.lines = Array.from({ length: this.rows }, () => Array.from({ length: this.cols }, () => null));
        this.curR = 0; this.curC = 0;
      } else if (mode === 0) {
        for (let c = this.curC; c < this.cols; c += 1) this.lines[this.curR][c] = null;
        for (let r = this.curR + 1; r < this.rows; r += 1) this.lines[r].fill(null);
      }
    } else if (final === 'K') {
      const mode = params[0] || 0;
      if (mode === 0) for (let c = this.curC; c < this.cols; c += 1) this.lines[this.curR][c] = null;
      else if (mode === 1) for (let c = 0; c <= this.curC; c += 1) this.lines[this.curR][c] = null;
      else if (mode === 2) this.lines[this.curR].fill(null);
    }
  }

  _write(chunk) {
    const s = this.escBuf + chunk;
    this.escBuf = '';
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === '\x1b') {
        const next = s[i + 1];
        if (!next) { this.escBuf = s.slice(i); break; }
        if (next === '[') {
          let j = i + 2;
          while (j < s.length && !/[@-~]/.test(s[j])) j += 1;
          if (j >= s.length) { this.escBuf = s.slice(i); break; }
          this._handleCsi(s[j], s.slice(i + 2, j));
          i = j;
        } else if (next === ']') {
          let j = i + 2;
          while (j < s.length && s[j] !== '\x07' && !(s[j] === '\x1b' && s[j + 1] === '\\')) j += 1;
          if (j >= s.length) { this.escBuf = s.slice(i); break; }
          i = s[j] === '\x07' ? j : j + 1;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === '\r') { this.curC = 0; continue; }
      if (ch === '\n') {
        this.curR += 1;
        if (this.curR >= this.rows) { this._newLine(); this.curR = this.rows - 1; }
        continue;
      }
      if (ch === '\b') { this.curC = Math.max(0, this.curC - 1); continue; }
      if (ch === '\t') { this.curC = Math.min(this.cols - 1, (Math.floor(this.curC / 8) + 1) * 8); continue; }
      if (ch === '\x07') continue;
      if (ch.charCodeAt(0) < 32) continue;
      this._putChar(ch);
    }
    this._scheduleRender();
  }

  _scheduleRender() {
    if (this.dirty) return;
    this.dirty = true;
    this.raf = requestAnimationFrame(() => {
      this.dirty = false;
      this._render();
    });
  }

  _escapeHtml(t) {
    return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  _render() {
    const out = [];
    const renderRow = (row, rIdx, isCursorRow) => {
      let s = '';
      let lastEnd = -1;
      for (let c = row.length - 1; c >= 0; c -= 1) {
        if (row[c] || (isCursorRow && c === this.curC)) { lastEnd = c; break; }
      }
      for (let c = 0; c <= lastEnd; c += 1) {
        const cell = row[c];
        if (cell && cell.skip) continue;
        const ch = cell ? cell.ch : ' ';
        const isCur = isCursorRow && c === this.curC;
        if (isCur) {
          s += `<span class="cur">${this._escapeHtml(ch || ' ')}</span>`;
        } else if (cell && (cell.fg || cell.bg || cell.bold)) {
          const st = `${cell.fg ? `color:${cell.fg};` : ''}${cell.bg ? `background:${cell.bg};` : ''}${cell.bold ? 'font-weight:700;' : ''}`;
          s += `<span style="${st}">${this._escapeHtml(ch)}</span>`;
        } else {
          s += this._escapeHtml(ch);
        }
      }
      return s;
    };
    const startH = Math.max(0, this.history.length - 120);
    for (let i = startH; i < this.history.length; i += 1) {
      out.push(renderRow(this.history[i], i, false));
    }
    for (let r = 0; r < this.rows; r += 1) {
      out.push(renderRow(this.lines[r], r, r === this.curR));
    }
    this.pre.innerHTML = out.join('\n');
    this.root.scrollTop = this.root.scrollHeight;
  }
}
