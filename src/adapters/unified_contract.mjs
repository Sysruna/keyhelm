// Unified Adapter Contract v1 — 6개 표준 RPC·에러코드·레거시 NodeAdapter 매핑 (P6-01)
// 설계서 05(통합 MCP 설계 요약) §1.5 「Unified Adapter Contract — 6개 표준 RPC 메서드」 구현.
//
// 모든 타깃 어댑터(terminal / desktop / external_bridge, 이후 Redfish·KX IV·Proxmox 등)는
// 아래 6개 RPC 의 요청·응답 스키마와 공통 에러코드를 따른다.
//   OpenDisplayStream · CaptureFrame(gen_id) · InjectHID · PanicReleaseAll · PowerAction · MountVirtualMedia
// 이 모듈은 의존성이 없고, 스키마 검증·승인 필요 판정·계열별 지원 여부·레거시 어댑터 호출 변환만 맡는다.

export const CONTRACT_VERSION = '1.0';

export const RPC_METHOD = Object.freeze({
  OPEN_DISPLAY_STREAM: 'OpenDisplayStream',
  CAPTURE_FRAME: 'CaptureFrame',
  INJECT_HID: 'InjectHID',
  PANIC_RELEASE_ALL: 'PanicReleaseAll',
  POWER_ACTION: 'PowerAction',
  MOUNT_VIRTUAL_MEDIA: 'MountVirtualMedia',
});

export const RPC_METHODS = Object.freeze(Object.values(RPC_METHOD));

// 통합 계약 공통 에러코드. 대문자 스네이크 케이스로 모든 어댑터·게이트웨이가 동일하게 쓴다.
export const ERROR_CODE = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  UNKNOWN_METHOD: 'UNKNOWN_METHOD',
  MEDIA_NOT_SUPPORTED: 'MEDIA_NOT_SUPPORTED',
  SCREEN_CHANGED: 'SCREEN_CHANGED',
  CAPTURE_STALE: 'CAPTURE_STALE',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  SESSION_NOT_ACTIVE: 'SESSION_NOT_ACTIVE',
  LEASE_REQUIRED: 'LEASE_REQUIRED',
  POLICY_DENIED: 'POLICY_DENIED',
  RATE_LIMITED: 'RATE_LIMITED',
  HUMAN_CONTROL_ACTIVE: 'HUMAN_CONTROL_ACTIVE',
  CONFIRM_PHRASE_MISMATCH: 'CONFIRM_PHRASE_MISMATCH',
  REQUEST_STATE_INVALID: 'REQUEST_STATE_INVALID',
  REQUEST_STATE_EXPIRED: 'REQUEST_STATE_EXPIRED',
  APPROVAL_REPLAYED: 'APPROVAL_REPLAYED',
  TARGET_UNREACHABLE: 'TARGET_UNREACHABLE',
  INTERNAL: 'INTERNAL',
});

export const HID_ACTION = Object.freeze({
  POINTER_MOVE: 'pointer_move',
  POINTER_BUTTON: 'pointer_button',
  CLICK: 'click',
  KEY: 'key',
  TYPE_TEXT: 'type_text',
  SCROLL: 'scroll',
});

export const POWER_ACTION = Object.freeze({
  ON: 'on',
  OFF: 'off',
  OFF_HARD: 'off_hard',
  RESET: 'reset',
  RESET_HARD: 'reset_hard',
  CYCLE: 'cycle',
  STATUS: 'status',
});

export const MEDIA_ACTION = Object.freeze({
  LIST: 'list',
  INSERT: 'insert',
  EJECT: 'eject',
  DELETE: 'delete',
  PUSH: 'push',
});

export const MOUSE_BUTTONS = Object.freeze(['left', 'right', 'middle']);
export const DISPLAY_CODECS = Object.freeze(['h264_zerolatency', 'mjpeg', 'av1', 'vp9']);
export const CAPTURE_FORMATS = Object.freeze(['png', 'jpeg', 'webp']);
export const DISPLAY_STREAM_PROTOCOLS = Object.freeze(['ws_binary', 'ws_h264', 'terminal_text']);

// 파괴적 동작 — 3단계 MRTR 승인(InputRequiredResult + confirm_phrase) 대상.
// PDF §1.6: off_hard, reset_hard, 가상 미디어 삭제, 설정 파일 덮어쓰기.
export const DESTRUCTIVE_POWER_ACTIONS = Object.freeze([POWER_ACTION.OFF_HARD, POWER_ACTION.RESET_HARD]);
export const DESTRUCTIVE_MEDIA_ACTIONS = Object.freeze([MEDIA_ACTION.DELETE, MEDIA_ACTION.EJECT]);

// 계열별 RPC 지원 매트릭스. 지원하지 않는 메서드는 MEDIA_NOT_SUPPORTED 로 거절한다.
export const FAMILY_RPC_SUPPORT = Object.freeze({
  terminal: Object.freeze({
    OpenDisplayStream: true,
    CaptureFrame: false,
    InjectHID: true,
    PanicReleaseAll: true,
    PowerAction: false,
    MountVirtualMedia: false,
  }),
  desktop: Object.freeze({
    OpenDisplayStream: true,
    CaptureFrame: true,
    InjectHID: true,
    PanicReleaseAll: true,
    PowerAction: false,
    MountVirtualMedia: false,
  }),
  external_bridge: Object.freeze({
    OpenDisplayStream: true,
    CaptureFrame: true,
    InjectHID: true,
    PanicReleaseAll: true,
    PowerAction: true,
    MountVirtualMedia: false,
  }),
});

// 레거시 NodeAdapter 메서드 ↔ 통합 RPC 매핑표(문서·검증용).
export const LEGACY_ADAPTER_MAPPING = Object.freeze({
  OpenDisplayStream: 'startSession(config) + 협상된 config(코덱·해상도·fps) → 스트림 기술자',
  CaptureFrame: '어댑터의 captureFrame() (없으면 MEDIA_NOT_SUPPORTED) + GenerationFence.issueGeneration()',
  InjectHID: 'injectInput(event: pointer|key)',
  PanicReleaseAll: 'releaseAllInputs() — All-Zeros HID Release 포함',
  PowerAction: 'external_bridge.powerAction(power|reset)',
  MountVirtualMedia: '미구현 — 모든 계열 MEDIA_NOT_SUPPORTED (MSD 는 Phase 3 이후)',
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

function isNormalized(v) {
  return isFiniteNumber(v) && v >= 0 && v <= 1;
}

function fail(details) {
  return { ok: false, error: ERROR_CODE.INVALID_REQUEST, details };
}

function ok(method, params) {
  return { ok: true, method, params };
}

function checkRegion(region, details) {
  if (region === undefined) return;
  if (!isPlainObject(region)) { details.push('region must be an object'); return; }
  for (const key of ['x', 'y', 'w', 'h']) {
    if (!isInt(region[key]) || region[key] < 0) details.push(`region.${key} must be a non-negative integer`);
  }
  if (isInt(region.w) && region.w <= 0) details.push('region.w must be > 0');
  if (isInt(region.h) && region.h <= 0) details.push('region.h must be > 0');
}

function validateInjectHid(p, details) {
  if (!Object.values(HID_ACTION).includes(p.action)) {
    details.push(`action must be one of: ${Object.values(HID_ACTION).join(', ')}`);
    return;
  }
  if (p.generation_id !== undefined && !(isInt(p.generation_id) && p.generation_id >= 1)) {
    details.push('generation_id must be a positive integer');
  }
  if (p.action === HID_ACTION.POINTER_MOVE) {
    if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y)) details.push('pointer_move requires numeric x, y');
    if (p.space !== undefined && !['normalized', 'pixel', 'relative'].includes(p.space)) {
      details.push('space must be normalized | pixel | relative');
    }
    if (p.space === undefined || p.space === 'normalized') {
      if (!isNormalized(p.x) || !isNormalized(p.y)) details.push('normalized pointer_move requires 0 <= x, y <= 1');
    }
  }
  if (p.action === HID_ACTION.CLICK) {
    if (!isNormalized(p.x) || !isNormalized(p.y)) details.push('click requires normalized 0 <= x, y <= 1');
    if (p.button !== undefined && !MOUSE_BUTTONS.includes(p.button)) details.push('button must be left | right | middle');
    if (!isInt(p.generation_id) || p.generation_id < 1) details.push('click requires generation_id (positive integer)');
  }
  if (p.action === HID_ACTION.POINTER_BUTTON) {
    if (!MOUSE_BUTTONS.includes(p.button)) details.push('pointer_button requires button left | right | middle');
    if (typeof p.pressed !== 'boolean') details.push('pointer_button requires boolean pressed');
    if (p.generation_id !== undefined && !(isInt(p.generation_id) && p.generation_id >= 1)) {
      details.push('generation_id must be a positive integer');
    }
  }
  if (p.action === HID_ACTION.KEY) {
    if (p.scancode === undefined && p.key === undefined) details.push('key requires scancode or key');
    if (p.scancode !== undefined && !(isInt(p.scancode) && p.scancode >= 0 && p.scancode <= 0xffff)) {
      details.push('scancode must be 0..65535');
    }
    if (p.pressed !== undefined && typeof p.pressed !== 'boolean') details.push('pressed must be boolean');
    if (!isInt(p.generation_id) || p.generation_id < 1) details.push('key requires generation_id (positive integer)');
  }
  if (p.action === HID_ACTION.TYPE_TEXT) {
    if (!isNonEmptyString(p.text)) details.push('type_text requires non-empty text');
    if (!isInt(p.generation_id) || p.generation_id < 1) details.push('type_text requires generation_id (positive integer)');
  }
  if (p.action === HID_ACTION.SCROLL) {
    if (!isFiniteNumber(p.dx) && !isFiniteNumber(p.dy)) details.push('scroll requires numeric dx or dy');
  }
}

function validatePowerAction(p, details) {
  if (!Object.values(POWER_ACTION).includes(p.action)) {
    details.push(`action must be one of: ${Object.values(POWER_ACTION).join(', ')}`);
  }
}

function validateMountVirtualMedia(p, details) {
  if (!Object.values(MEDIA_ACTION).includes(p.action)) {
    details.push(`action must be one of: ${Object.values(MEDIA_ACTION).join(', ')}`);
    return;
  }
  if (p.action === MEDIA_ACTION.INSERT) {
    if (!isNonEmptyString(p.source) && !isNonEmptyString(p.url) && !isNonEmptyString(p.image_id)) {
      details.push('insert requires source, url or image_id');
    }
  }
  if ([MEDIA_ACTION.EJECT, MEDIA_ACTION.DELETE].includes(p.action) && !isNonEmptyString(p.media_id)) {
    details.push(`${p.action} requires media_id`);
  }
  if (p.action === MEDIA_ACTION.PUSH && !isNonEmptyString(p.filename)) {
    details.push('push requires filename');
  }
  if (p.boot_once !== undefined && typeof p.boot_once !== 'boolean') details.push('boot_once must be boolean');
}

// 6개 RPC 요청 검증. 성공하면 정규화된 params 사본을 돌려준다.
export function validateRequest(method, params = {}) {
  if (!RPC_METHODS.includes(method)) {
    return { ok: false, error: ERROR_CODE.UNKNOWN_METHOD, method, allowed: RPC_METHODS };
  }
  if (!isPlainObject(params)) return fail(['params must be an object']);
  const details = [];
  if (!isNonEmptyString(params.node_id)) details.push('node_id is required');
  const p = { ...params };

  switch (method) {
    case RPC_METHOD.OPEN_DISPLAY_STREAM: {
      if (p.codec !== undefined && !DISPLAY_CODECS.includes(p.codec)) details.push(`codec must be one of: ${DISPLAY_CODECS.join(', ')}`);
      if (p.max_fps !== undefined && !(isInt(p.max_fps) && p.max_fps >= 1 && p.max_fps <= 240)) details.push('max_fps must be 1..240');
      if (p.protocol !== undefined && !DISPLAY_STREAM_PROTOCOLS.includes(p.protocol)) details.push(`protocol must be one of: ${DISPLAY_STREAM_PROTOCOLS.join(', ')}`);
      break;
    }
    case RPC_METHOD.CAPTURE_FRAME: {
      checkRegion(p.region, details);
      if (p.format !== undefined && !CAPTURE_FORMATS.includes(p.format)) details.push(`format must be one of: ${CAPTURE_FORMATS.join(', ')}`);
      if (p.max_bytes !== undefined && !(isInt(p.max_bytes) && p.max_bytes > 0)) details.push('max_bytes must be positive integer');
      break;
    }
    case RPC_METHOD.INJECT_HID: validateInjectHid(p, details); break;
    case RPC_METHOD.PANIC_RELEASE_ALL: {
      if (p.reason !== undefined && typeof p.reason !== 'string') details.push('reason must be a string');
      break;
    }
    case RPC_METHOD.POWER_ACTION: validatePowerAction(p, details); break;
    case RPC_METHOD.MOUNT_VIRTUAL_MEDIA: validateMountVirtualMedia(p, details); break;
    default: break;
  }

  if (details.length > 0) return fail(details);
  return ok(method, p);
}

// 3단계 MRTR 승인이 필요한 요청인가. (off_hard · reset_hard · 가상 미디어 삭제/제거)
export function approvalVerb(method, params = {}) {
  if (method === RPC_METHOD.POWER_ACTION && DESTRUCTIVE_POWER_ACTIONS.includes(params.action)) {
    return params.action === POWER_ACTION.RESET_HARD ? 'RESET' : 'POWEROFF';
  }
  if (method === RPC_METHOD.MOUNT_VIRTUAL_MEDIA && DESTRUCTIVE_MEDIA_ACTIONS.includes(params.action)) {
    return params.action === MEDIA_ACTION.DELETE ? 'DELETE-MEDIA' : 'EJECT-MEDIA';
  }
  return null;
}

export function requiresApproval(method, params = {}) {
  return approvalVerb(method, params) !== null;
}

// 계열별 RPC 지원 조회.
export function checkFamilySupport(family, method) {
  const table = FAMILY_RPC_SUPPORT[family];
  if (!table) return { ok: false, error: 'unknown_adapter_family', family };
  if (!RPC_METHODS.includes(method)) return { ok: false, error: ERROR_CODE.UNKNOWN_METHOD, method };
  if (!table[method]) {
    return { ok: false, error: ERROR_CODE.MEDIA_NOT_SUPPORTED, method, family };
  }
  return { ok: true, method, family };
}

// 통합 응답 형태를 보장한다.
export function okResponse(method, result = {}) {
  return { ok: true, method, contract: CONTRACT_VERSION, ...result };
}

export function errorResponse(method, error, extra = {}) {
  return { ok: false, method, contract: CONTRACT_VERSION, error, ...extra };
}

// 레거시 NodeAdapter 인스턴스에 통합 RPC 한 건을 실행한다.
// GenerationFence·MRTR 승인 게이트 같은 상위 안전 불변식은 이 함수 밖(Plane 1/2)에서 먼저 통과해야 한다.
export function invokeAdapterRpc(adapter, method, params = {}) {
  const req = validateRequest(method, params);
  if (!req.ok) return errorResponse(method, req.error, { details: req.details || [], allowed: req.allowed });
  const p = req.params;
  const support = checkFamilySupport(adapter.family, method);
  if (!support.ok) return errorResponse(method, support.error, { family: adapter.family });

  if (method === RPC_METHOD.OPEN_DISPLAY_STREAM) {
    if (adapter.state !== 'RUNNING' || !adapter.config) {
      return errorResponse(method, ERROR_CODE.SESSION_NOT_ACTIVE, { node_id: p.node_id });
    }
    const cfg = adapter.config;
    return okResponse(method, {
      stream: {
        node_id: adapter.nodeId,
        family: adapter.family,
        protocol: cfg.media_kind === 'text' ? 'terminal_text' : (cfg.codec === 'mjpeg' ? 'ws_binary' : 'ws_h264'),
        media_kind: cfg.media_kind,
        codec: cfg.codec || null,
        max_fps: cfg.max_fps,
        resolution: cfg.resolution || null,
        text_grid: cfg.text_grid || null,
      },
    });
  }

  if (method === RPC_METHOD.CAPTURE_FRAME) {
    if (adapter.state !== 'RUNNING') return errorResponse(method, ERROR_CODE.SESSION_NOT_ACTIVE, { node_id: p.node_id });
    if (typeof adapter.captureFrame !== 'function') {
      return errorResponse(method, ERROR_CODE.MEDIA_NOT_SUPPORTED, { detail: 'adapter_has_no_capture_frame' });
    }
    const captured = adapter.captureFrame(p);
    if (!captured || captured.ok === false) {
      return errorResponse(method, captured?.error || ERROR_CODE.CAPTURE_STALE, { detail: captured?.reason || null });
    }
    return okResponse(method, captured);
  }

  if (method === RPC_METHOD.INJECT_HID) {
    const event = hidToLegacyEvent(p);
    const result = adapter.injectInput(event);
    if (!result || !result.accepted) {
      return errorResponse(method, result?.reason || 'input_rejected', { detail: result || null });
    }
    return okResponse(method, { accepted: true, detail: result });
  }

  if (method === RPC_METHOD.PANIC_RELEASE_ALL) {
    const result = adapter.releaseAllInputs();
    return okResponse(method, {
      released: Number(result?.released) || 0,
      all_zeros_hid: true,
      reason: p.reason || 'api_panic_release',
      detail: result || null,
    });
  }

  if (method === RPC_METHOD.POWER_ACTION) {
    if (typeof adapter.powerAction !== 'function') {
      return errorResponse(method, ERROR_CODE.MEDIA_NOT_SUPPORTED, { detail: 'adapter_has_no_power_action' });
    }
    if (p.action === POWER_ACTION.STATUS) {
      const has = typeof adapter.getStats === 'function' ? adapter.getStats() : {};
      return okResponse(method, { action: POWER_ACTION.STATUS, stats: has });
    }
    const mapped = p.action === POWER_ACTION.RESET_HARD || p.action === POWER_ACTION.RESET || p.action === POWER_ACTION.CYCLE
      ? 'reset'
      : p.action === POWER_ACTION.ON || p.action === POWER_ACTION.OFF || p.action === POWER_ACTION.OFF_HARD
        ? 'power'
        : null;
    if (!mapped) return errorResponse(method, ERROR_CODE.INVALID_REQUEST, { details: ['unsupported power action'] });
    const result = adapter.powerAction(mapped);
    if (!result || result.ok === false) {
      return errorResponse(method, result?.error || ERROR_CODE.INTERNAL, { detail: result || null });
    }
    return okResponse(method, { action: p.action, legacy_action: mapped, detail: result });
  }

  return errorResponse(method, ERROR_CODE.MEDIA_NOT_SUPPORTED, { method, family: adapter.family });
}

// InjectHID 요청 → 기존 어댑터의 injectInput(event) 형태로 변환.
export function hidToLegacyEvent(p) {
  if (p.action === HID_ACTION.POINTER_MOVE) {
    const space = p.space || 'normalized';
    return { kind: 'pointer', space, x: p.x, y: p.y, button: 'none', pressed: false };
  }
  if (p.action === HID_ACTION.CLICK) {
    return { kind: 'pointer', space: 'normalized', x: p.x, y: p.y, button: p.button || 'left', pressed: true };
  }
  if (p.action === HID_ACTION.POINTER_BUTTON) {
    return {
      kind: 'pointer',
      space: p.space || 'normalized',
      x: p.x ?? 0,
      y: p.y ?? 0,
      button: p.button,
      pressed: p.pressed,
    };
  }
  if (p.action === HID_ACTION.KEY) {
    return { kind: 'key', scancode: p.scancode, key: p.key, pressed: p.pressed !== false };
  }
  if (p.action === HID_ACTION.TYPE_TEXT) {
    return { kind: 'text', text: p.text };
  }
  if (p.action === HID_ACTION.SCROLL) {
    return { kind: 'pointer', space: 'relative', x: p.dx || 0, y: p.dy || 0, button: 'none', pressed: false, scroll: true };
  }
  return { kind: 'unknown', action: p.action };
}

// 계약 자기기술 스펙 요약(문서·발견 API 용).
export function contractSpec() {
  return {
    contract: CONTRACT_VERSION,
    methods: RPC_METHODS,
    error_codes: Object.values(ERROR_CODE),
    hid_actions: Object.values(HID_ACTION),
    power_actions: Object.values(POWER_ACTION),
    media_actions: Object.values(MEDIA_ACTION),
    approval_required: {
      PowerAction: DESTRUCTIVE_POWER_ACTIONS,
      MountVirtualMedia: DESTRUCTIVE_MEDIA_ACTIONS,
    },
    family_support: FAMILY_RPC_SUPPORT,
    legacy_mapping: LEGACY_ADAPTER_MAPPING,
  };
}
