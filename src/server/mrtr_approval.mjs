// 안전 불변식 3단계 — MRTR(Multi-Round-Trip Request) 인간 승인 게이트 (P6-05)
// 설계서 05 §1.6: off_hard, reset_hard, 가상 미디어 삭제, 설정 파일 덮어쓰기 같은 파괴적 요청은
// 즉시 실행하지 않고 InputRequiredResult + 암호화(HMAC 서명) requestState + confirm_phrase 를 돌려준다.
// 인간이 승인 UI에서 대상과 일치하는 confirm_phrase 를 입력해 재요청하면, 의도 레플리카
// (tool·target·params 해시)의 무상태 검증을 통과한 한 번만 실행을 허용한다.
import crypto from 'node:crypto';

export const APPROVAL_TOOL = Object.freeze({
  POWER_ACTION: 'PowerAction',
  MOUNT_VIRTUAL_MEDIA: 'MountVirtualMedia',
  CONFIG_WRITE: 'ConfigWrite',
});

export const DEFAULT_APPROVAL_TTL_MS = 120_000;

const DESTRUCTIVE_POWER = Object.freeze({ off_hard: 'POWEROFF', reset_hard: 'RESET' });
const DESTRUCTIVE_MEDIA = Object.freeze({ delete: 'DELETE-MEDIA', eject: 'EJECT-MEDIA' });

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(str) {
  return Buffer.from(str, 'base64url');
}

// 키 정렬 정규 JSON — 같은 의미의 params 는 같은 해시를 갖는다.
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function paramsHash(params = {}) {
  return sha256Hex(canonicalJson(params || {}));
}

// 파괴적 요청이면 확인 동사(verb)와 대상(target)을, 아니면 null 을 돌려준다.
export function classifyDestructive(tool, target, params = {}) {
  if (tool === APPROVAL_TOOL.POWER_ACTION) {
    const verb = DESTRUCTIVE_POWER[params.action];
    if (!verb) return null;
    return { verb, target: target || params.node_id || null };
  }
  if (tool === APPROVAL_TOOL.MOUNT_VIRTUAL_MEDIA) {
    const verb = DESTRUCTIVE_MEDIA[params.action];
    if (!verb) return null;
    return { verb, target: target || params.media_id || params.node_id || null };
  }
  if (tool === APPROVAL_TOOL.CONFIG_WRITE) {
    return { verb: 'WRITE', target: target || params.path || params.node_id || null };
  }
  return null;
}

export function expectedPhrase({ verb, target, nonce }) {
  return `${verb} ${target} #${String(nonce || '').slice(0, 4)}`;
}

// 승인 UI 가 requestState 를 받아 표시용으로 디코드한다(서명 검증은 서버 verify 가 한다).
export function peekRequestState(state) {
  if (typeof state !== 'string' || !state.includes('.')) return null;
  try {
    const payload = JSON.parse(fromB64url(state.split('.')[0]).toString('utf8'));
    return { ...payload, confirm_phrase: expectedPhrase(payload) };
  } catch {
    return null;
  }
}

export class ApprovalGate {
  constructor({ secret = null, ttlMs = DEFAULT_APPROVAL_TTL_MS, clock = () => Date.now() } = {}) {
    this.secret = secret || crypto.randomBytes(32);
    this.ttlMs = Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_APPROVAL_TTL_MS;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.usedNonces = new Set();
    this.requests = 0;
    this.approvals = 0;
  }

  _now(now) {
    return typeof now === 'number' && Number.isFinite(now) ? now : this.clock();
  }

  _sign(payloadB64) {
    return crypto.createHmac('sha256', this.secret).update(payloadB64).digest('base64url');
  }

  _seal(payload) {
    const payloadB64 = b64url(JSON.stringify(payload));
    return `${payloadB64}.${this._sign(payloadB64)}`;
  }

  _open(state) {
    if (typeof state !== 'string') return { ok: false, error: 'REQUEST_STATE_INVALID' };
    const idx = state.indexOf('.');
    if (idx <= 0) return { ok: false, error: 'REQUEST_STATE_INVALID' };
    const payloadB64 = state.slice(0, idx);
    const sig = state.slice(idx + 1);
    const want = this._sign(payloadB64);
    const a = Buffer.from(sig);
    const b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, error: 'REQUEST_STATE_INVALID' };
    }
    try {
      return { ok: true, payload: JSON.parse(fromB64url(payloadB64).toString('utf8')) };
    } catch {
      return { ok: false, error: 'REQUEST_STATE_INVALID' };
    }
  }

  // 요청 평가. 파괴적 동작이면 InputRequiredResult 를 만든다.
  evaluate({ tool, target = null, params = {}, actor = null, trace_id = null, now = null } = {}) {
    const t = this._now(now);
    const destructive = classifyDestructive(tool, target, params);
    if (!destructive) return { status: 'allow', tool };

    if (!destructive.target) {
      return { status: 'error', error: 'INVALID_REQUEST', detail: 'destructive request needs a target' };
    }
    this.requests += 1;
    const nonce = crypto.randomBytes(6).toString('hex');
    const payload = {
      v: 1,
      tool,
      verb: destructive.verb,
      target: String(destructive.target),
      target_hash: sha256Hex(String(destructive.target)),
      params_hash: paramsHash(params),
      actor: actor || null,
      trace_id: trace_id || null,
      nonce,
      iat: t,
      exp: t + this.ttlMs,
    };
    const state = this._seal(payload);
    return {
      status: 'input_required',
      result_type: 'InputRequiredResult',
      tool,
      target: payload.target,
      request_state: state,
      expires_at: payload.exp,
      prompt: `${tool}(${payload.verb}) 요청은 고위험 동작입니다. 승인 UI에서 대상 "${payload.target}" 과 일치하는 확인 문구를 입력해야 실행됩니다.`,
      approval_required: true,
    };
  }

  // 인간 승인 응답 검증 — 의도 레플리카(tool·target·params)와 confirm_phrase·서명·만료·재사용을 모두 확인한다.
  verify({ request_state: requestState, confirm_phrase: confirmPhrase, approver = null, tool = null, target = null, params = {}, now = null } = {}) {
    const t = this._now(now);
    const opened = this._open(requestState);
    if (!opened.ok) return { status: 'error', error: opened.error };
    const p = opened.payload;

    if (t > p.exp) return { status: 'error', error: 'REQUEST_STATE_EXPIRED', expires_at: p.exp };
    if (this.usedNonces.has(p.nonce)) return { status: 'error', error: 'APPROVAL_REPLAYED' };
    if (!approver || typeof approver !== 'string') {
      return { status: 'error', error: 'APPROVAL_REQUIRED', detail: 'human approver is required' };
    }
    if (p.actor && approver === p.actor) {
      return { status: 'error', error: 'APPROVAL_REQUIRED', detail: 'self_approval_denied' };
    }

    if (tool && tool !== p.tool) return { status: 'error', error: 'REQUEST_STATE_INVALID', detail: 'tool_mismatch' };
    const wantTarget = target ?? p.target;
    if (sha256Hex(String(wantTarget)) !== p.target_hash) {
      return { status: 'error', error: 'REQUEST_STATE_INVALID', detail: 'target_mismatch' };
    }
    if (paramsHash(params || {}) !== p.params_hash) {
      return { status: 'error', error: 'REQUEST_STATE_INVALID', detail: 'params_mismatch' };
    }

    const want = expectedPhrase(p);
    const got = typeof confirmPhrase === 'string' ? confirmPhrase.trim().replace(/\s+/g, ' ') : '';
    if (got.toUpperCase() !== want.toUpperCase()) {
      return { status: 'error', error: 'CONFIRM_PHRASE_MISMATCH', detail: 'confirm_phrase does not match target' };
    }

    this.usedNonces.add(p.nonce);
    this.approvals += 1;
    return {
      status: 'approved',
      approval_id: `apr_${p.nonce}`,
      tool: p.tool,
      verb: p.verb,
      target: p.target,
      approver,
      approved_at: t,
      expires_at: p.exp,
    };
  }
}
