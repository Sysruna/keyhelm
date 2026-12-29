// Plane 4 — 불변 감사 로그(Immutable Audit): append-only 해시체인 + WORM 스텁 + 세션 녹화 메타 (P4-02)
// 설계서 05 §1.7: 사용자 지시 → MCP 호출 → MRTR 승인 → HID/전원 명령을 하나의 trace_id 로 묶고,
// 추가 전용(append-only) 해시체인으로 변조를 탐지한다. 종료 세션 녹화본·감사 로그는 S3 Object Lock
// (Compliance Mode) WORM 버킷으로 이관하는 어댑터 인터페이스(로컬 스텁 포함)를 둔다.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const GENESIS_HASH = '0'.repeat(64);
const SECRET_KEY_RE = /(password|passwd|secret|token|api[-_]?key|private[-_]?key|credential)/i;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonical(value) {
  if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

// 감사 데이터에 비밀값이 들어오면 저장 전에 마스킹한다 — 원문은 해시에도 남기지 않는다.
export function sanitizeAuditData(value, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 512 ? `${value.slice(0, 512)}…` : value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 64).map((v) => sanitizeAuditData(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) out[k] = '***';
    else out[k] = sanitizeAuditData(v, depth + 1);
  }
  return out;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

export const AUDIT_EVENT = Object.freeze({
  REQUEST_RECEIVED: 'request.received',
  STAGE1_DENIED: 'stage1.policy_denied',
  STAGE2_DENIED: 'stage2.screen_changed',
  STAGE3_APPROVAL_REQUIRED: 'stage3.approval_required',
  STAGE3_APPROVAL_DENIED: 'stage3.approval_denied',
  STAGE3_APPROVED: 'stage3.approved',
  STAGE4_HUMAN_TAKEOVER: 'stage4.human_takeover',
  TOOL_EXECUTED: 'tool.executed',
  TOOL_FAILED: 'tool.failed',
  TASK_EVENT: 'task.event',
  SESSION_EVENT: 'session.event',
});

export class AuditLog {
  constructor({ filePath = null, clock = () => Date.now(), maxMemory = 10_000 } = {}) {
    this.filePath = filePath;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.maxMemory = maxMemory;
    this.entries = [];
    this.seq = 0;
    this.lastHash = GENESIS_HASH;
    if (filePath) this._loadExisting();
  }

  _loadExisting() {
    if (!fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      this.entries.push(Object.freeze(entry));
      this.seq = entry.seq;
      this.lastHash = entry.hash;
    }
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  // 해시체인 한 줄 추가. 한 번 넣은 항목은 동결되어 수정할 수 없다.
  append({ trace_id = null, actor = null, role = null, agent_spiffe_id = null, mcp_method = null, mcp_name = null, event, target = null, data = null, now = null } = {}) {
    if (!event || typeof event !== 'string') throw new Error('audit event is required');
    const ts = this._now(now);
    const safeData = data === null || data === undefined ? null : deepFreeze(sanitizeAuditData(data));
    const body = {
      seq: this.seq + 1,
      ts,
      trace_id: trace_id || null,
      actor: actor || null,
      role: role || null,
      agent_spiffe_id: agent_spiffe_id || null,
      mcp_method: mcp_method || null,
      mcp_name: mcp_name || null,
      event,
      target: target || null,
      data: safeData,
      data_digest: sha256(canonical(safeData)),
      prev_hash: this.lastHash,
    };
    const hash = sha256(`${body.prev_hash}\n${canonical(body)}`);
    const entry = deepFreeze({ ...body, hash });
    this.seq = entry.seq;
    this.lastHash = hash;
    this.entries.push(entry);
    if (this.entries.length > this.maxMemory) this.entries.shift();
    if (this.filePath) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      // append-only 플래그('a') — 기존 내용을 덮어쓰지 않는다.
      fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n', { flag: 'a', mode: 0o640 });
    }
    return entry;
  }

  // 전체 체인 재계산 — 순번·이전 해시·해시가 모두 맞아야 ok.
  verify() {
    let prev = GENESIS_HASH;
    for (let i = 0; i < this.entries.length; i += 1) {
      const e = this.entries[i];
      if (e.prev_hash !== prev) return { ok: false, count: this.entries.length, broken_at: e.seq, reason: 'prev_hash_mismatch' };
      const { hash, ...body } = e;
      const want = sha256(`${body.prev_hash}\n${canonical(body)}`);
      if (want !== hash) return { ok: false, count: this.entries.length, broken_at: e.seq, reason: 'hash_mismatch' };
      if (i > 0 && e.seq !== this.entries[i - 1].seq + 1) {
        return { ok: false, count: this.entries.length, broken_at: e.seq, reason: 'seq_gap' };
      }
      prev = e.hash;
    }
    return { ok: true, count: this.entries.length, head_hash: prev };
  }

  query({ trace_id = null, event = null, mcp_name = null, actor = null, since_seq = 0, limit = 100 } = {}) {
    return this.entries
      .filter((e) => e.seq > since_seq)
      .filter((e) => !trace_id || e.trace_id === trace_id)
      .filter((e) => !event || e.event === event)
      .filter((e) => !mcp_name || e.mcp_name === mcp_name)
      .filter((e) => !actor || e.actor === actor)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  // 하나의 trace_id 로 묶인 전체 타임라인(지시→정책→승인→실행).
  trace(traceId) {
    return this.query({ trace_id: traceId, limit: this.entries.length });
  }

  list(limit = 100) {
    return this.entries.slice(-limit).map((e) => ({ ...e }));
  }

  exportJsonl() {
    return this.entries.map((e) => JSON.stringify(e)).join('\n') + (this.entries.length ? '\n' : '');
  }

  get size() {
    return this.entries.length;
  }

  get head() {
    return this.lastHash;
  }
}

// S3 Object Lock(Compliance Mode) WORM 어댑터의 로컬 스텁.
// 보존기간 만료 전에는 루트 관리자도 삭제·덮어쓰기 불가 — 객체 단위 불변성과 보존기간을 강제한다.
export class LocalWormStore {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.objects = new Map();
    this.versionSeq = 0;
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  putObject(key, body, { retainUntil = null, contentType = 'application/octet-stream', trace_id = null } = {}) {
    if (!key || typeof key !== 'string') return { ok: false, error: 'key_required' };
    if (this.objects.has(key)) return { ok: false, error: 'object_locked', detail: 'worm_object_cannot_be_overwritten', key };
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    const now = this._now();
    const retainedUntil = Number(retainUntil) > 0 ? Number(retainUntil) : now + 365 * 24 * 3600 * 1000;
    this.versionSeq += 1;
    const record = Object.freeze({
      key,
      version_id: `v${this.versionSeq}`,
      body: bytes,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      content_type: contentType,
      mode: 'COMPLIANCE',
      object_lock: true,
      trace_id,
      stored_at: now,
      retain_until: retainedUntil,
    });
    this.objects.set(key, record);
    return {
      ok: true,
      key,
      version_id: record.version_id,
      sha256: record.sha256,
      bytes: record.bytes,
      mode: record.mode,
      retain_until: retainedUntil,
    };
  }

  getObject(key) {
    return this.objects.get(key) || null;
  }

  // 보존기간 전 삭제는 root_admin 이어도 거부한다.
  deleteObject(key, { now = null, rootAdmin = false } = {}) {
    const rec = this.objects.get(key);
    if (!rec) return { ok: false, error: 'object_not_found', key };
    const t = this._now(now);
    if (t < rec.retain_until) {
      return { ok: false, error: 'object_locked', key, retain_until: rec.retain_until, root_admin_denied: Boolean(rootAdmin) };
    }
    this.objects.delete(key);
    return { ok: true, deleted: key, at: t };
  }

  listObjects() {
    return Array.from(this.objects.values()).map((r) => ({
      key: r.key, version_id: r.version_id, sha256: r.sha256, bytes: r.bytes, mode: r.mode, retain_until: r.retain_until,
    }));
  }
}

// 세션 녹화 메타데이터 — Always-On Recording, HISTORY_PATH/{HISTORY_UUID} 규칙.
export const HISTORY_PATH_TEMPLATE = 'HISTORY_PATH/{HISTORY_UUID}';

export function recordingPath(historyPath, historyUuid) {
  return `${String(historyPath).replace(/\/+$/, '')}/${historyUuid}`;
}

export function createRecordingManifest({ history_uuid, history_path = 'HISTORY_PATH', node_id, actor, session_id = null, trace_id = null, started_at = null, codec = 'guacenc', audio = false } = {}) {
  if (!history_uuid) return { ok: false, error: 'history_uuid_required' };
  return {
    ok: true,
    manifest: {
      history_uuid,
      path: recordingPath(history_path, history_uuid),
      template: HISTORY_PATH_TEMPLATE,
      node_id: node_id || null,
      actor: actor || null,
      session_id: session_id || null,
      trace_id: trace_id || null,
      started_at,
      always_on: true,
      codec,
      audio: Boolean(audio),
      tools: { keylog: 'guaclog', encoder: 'guacenc' },
    },
  };
}

// OpenTelemetry 분산 추적 속성 규격.
export function otelSpanAttributes({ trace_id = null, actor = null, human_sub = null, agent_spiffe_id = null, mcp_method = null, mcp_name = null, target_env = null, node_id = null, approval_id = null } = {}) {
  return {
    'trace.id': trace_id,
    'enduser.id': human_sub || actor || null,
    'security.agent.spiffe_id': agent_spiffe_id,
    'mcp.method': mcp_method,
    'mcp.name': mcp_name,
    'target.env': target_env,
    'keyhelm.node_id': node_id,
    'keyhelm.approval_id': approval_id,
  };
}
