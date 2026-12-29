// NodeAdapter — 표준 타깃 노드 어댑터 인터페이스 (P3-01)
// 설계서 02_Universal_Adapter_and_PiKVM_Integration.md §3·§4 구현.
// 기기·OS 비종속 3대 계열(terminal / desktop / external_bridge)이
// 같은 프로토콜 프레이밍을 공유하도록 공통 뼈대와 Capability 협상을 제공한다.
import { MSG_TYPE, encodePacket } from '../protocol/framing.mjs';

export const ADAPTER_FAMILY = Object.freeze({
  TERMINAL: 'terminal',
  DESKTOP: 'desktop',
  EXTERNAL_BRIDGE: 'external_bridge',
});

export const MEDIA_KIND = Object.freeze({
  TEXT: 'text',
  VIDEO: 'video',
});

export const INPUT_MODE = Object.freeze({
  TEXT: 'text',
  ABSOLUTE_POINTER: 'absolute_pointer',
  RELATIVE_POINTER: 'relative_pointer',
  SCANCODE_KEYBOARD: 'scancode_keyboard',
});

export const PHYSICAL_MODE = Object.freeze({
  LIVE_PASS: 'live_pass',
  AIR_WORK: 'air_work',
  MULTI_LINK: 'multi_link',
});

export const KNOWN_VIDEO_CODECS = Object.freeze(['h264_zerolatency', 'av1', 'vp9']);

const INPUT_MODE_VALUES = Object.values(INPUT_MODE);
const PHYSICAL_MODE_VALUES = Object.values(PHYSICAL_MODE);

// 계열별 기본 상한선. 실제 노드는 register 시 더 낮은 값을 선언해도 된다.
export const FAMILY_DEFAULTS = Object.freeze({
  [ADAPTER_FAMILY.TERMINAL]: {
    media_kind: MEDIA_KIND.TEXT,
    max_fps: 10,
    text_grid: { cols: 220, rows: 60 },
    supported_video_codecs: [],
    supports_lossless_tiles: false,
    supports_dual_res_roi: false,
    supports_hardware_cursor: false,
    supports_audio_opus: false,
    input_modes: [INPUT_MODE.TEXT, INPUT_MODE.SCANCODE_KEYBOARD],
    physical_modes: [],
    physical_power_control: false,
  },
  [ADAPTER_FAMILY.DESKTOP]: {
    media_kind: MEDIA_KIND.VIDEO,
    max_resolution: { width: 1920, height: 1080 },
    max_fps: 60,
    supported_video_codecs: ['h264_zerolatency', 'av1'],
    supports_lossless_tiles: true,
    supports_dual_res_roi: true,
    supports_hardware_cursor: false,
    supports_audio_opus: false,
    input_modes: [INPUT_MODE.ABSOLUTE_POINTER, INPUT_MODE.RELATIVE_POINTER, INPUT_MODE.SCANCODE_KEYBOARD],
    physical_modes: [],
    physical_power_control: false,
  },
  [ADAPTER_FAMILY.EXTERNAL_BRIDGE]: {
    media_kind: MEDIA_KIND.VIDEO,
    max_resolution: { width: 1920, height: 1080 },
    max_fps: 60,
    supported_video_codecs: ['h264_zerolatency'],
    supports_lossless_tiles: true,
    supports_dual_res_roi: true,
    supports_hardware_cursor: false,
    supports_audio_opus: false,
    input_modes: [INPUT_MODE.ABSOLUTE_POINTER, INPUT_MODE.RELATIVE_POINTER, INPUT_MODE.SCANCODE_KEYBOARD],
    physical_modes: [PHYSICAL_MODE.LIVE_PASS, PHYSICAL_MODE.AIR_WORK, PHYSICAL_MODE.MULTI_LINK],
    physical_power_control: true,
  },
});

// 플랜 한도가 없을 때 적용하는 보수적 기본값.
export const DEFAULT_PLAN_LIMITS = Object.freeze({
  max_resolution: { width: 1920, height: 1080 },
  max_fps: 60,
  allowed_codecs: ['h264_zerolatency', 'av1', 'vp9'],
  text_grid: { cols: 220, rows: 60 },
  allowed_input_modes: [
    INPUT_MODE.TEXT,
    INPUT_MODE.ABSOLUTE_POINTER,
    INPUT_MODE.RELATIVE_POINTER,
    INPUT_MODE.SCANCODE_KEYBOARD,
  ],
  allowed_physical_modes: [PHYSICAL_MODE.LIVE_PASS, PHYSICAL_MODE.AIR_WORK, PHYSICAL_MODE.MULTI_LINK],
});

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function evenInt(n) {
  return n - (n % 2);
}

function uniqueFrom(list, allowed) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    if (allowed && !allowed.includes(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function intersect(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return [];
  return a.filter((item) => b.includes(item));
}

// 노드가 선언한 값을 계열 기본값 위에 병합하고 상한을 강제한다.
export function normalizeCapabilities(family, raw = {}) {
  const defaults = FAMILY_DEFAULTS[family];
  if (!defaults) {
    return { ok: false, error: 'unknown_adapter_family', family };
  }
  const src = raw && typeof raw === 'object' ? raw : {};
  const caps = {
    media_kind: defaults.media_kind,
    max_fps: clampInt(src.max_fps, 1, 240, defaults.max_fps),
    supported_video_codecs: uniqueFrom(
      Array.isArray(src.supported_video_codecs) ? src.supported_video_codecs : defaults.supported_video_codecs,
      KNOWN_VIDEO_CODECS,
    ),
    supports_lossless_tiles: src.supports_lossless_tiles === undefined
      ? defaults.supports_lossless_tiles
      : Boolean(src.supports_lossless_tiles),
    supports_dual_res_roi: src.supports_dual_res_roi === undefined
      ? defaults.supports_dual_res_roi
      : Boolean(src.supports_dual_res_roi),
    supports_hardware_cursor: src.supports_hardware_cursor === undefined
      ? defaults.supports_hardware_cursor
      : Boolean(src.supports_hardware_cursor),
    supports_audio_opus: src.supports_audio_opus === undefined
      ? defaults.supports_audio_opus
      : Boolean(src.supports_audio_opus),
    input_modes: uniqueFrom(
      Array.isArray(src.input_modes) && src.input_modes.length > 0 ? src.input_modes : defaults.input_modes,
      INPUT_MODE_VALUES,
    ),
    physical_modes: uniqueFrom(
      Array.isArray(src.physical_modes) ? src.physical_modes : defaults.physical_modes,
      PHYSICAL_MODE_VALUES,
    ),
    physical_power_control: src.physical_power_control === undefined
      ? defaults.physical_power_control
      : Boolean(src.physical_power_control),
  };

  if (defaults.max_resolution) {
    const declared = src.max_resolution && typeof src.max_resolution === 'object' ? src.max_resolution : {};
    caps.max_resolution = {
      width: evenInt(clampInt(declared.width, 320, defaults.max_resolution.width, defaults.max_resolution.width)),
      height: evenInt(clampInt(declared.height, 200, defaults.max_resolution.height, defaults.max_resolution.height)),
    };
  }
  if (defaults.text_grid) {
    const declared = src.text_grid && typeof src.text_grid === 'object' ? src.text_grid : {};
    caps.text_grid = {
      cols: clampInt(declared.cols, 20, defaults.text_grid.cols, defaults.text_grid.cols),
      rows: clampInt(declared.rows, 5, defaults.text_grid.rows, defaults.text_grid.rows),
    };
  }

  if (caps.media_kind === MEDIA_KIND.VIDEO) {
    caps.max_resolution = caps.max_resolution || { ...defaults.max_resolution };
    delete caps.text_grid;
  } else {
    delete caps.max_resolution;
    caps.supported_video_codecs = [];
  }

  return { ok: true, capabilities: caps };
}

// 서버·브라우저·플랜 세 상한의 min()으로 세션을 협상한다.
export function negotiateSession({ family, node, client, plan } = {}) {
  const nodeNorm = normalizeCapabilities(family, node);
  if (!nodeNorm.ok) return nodeNorm;
  const clientNorm = normalizeCapabilities(family, client);
  if (!clientNorm.ok) return clientNorm;
  const planLimits = { ...DEFAULT_PLAN_LIMITS, ...(plan && typeof plan === 'object' ? plan : {}) };

  const nodeCaps = nodeNorm.capabilities;
  const clientCaps = clientNorm.capabilities;
  const downgrades = [];

  if (nodeCaps.media_kind === MEDIA_KIND.TEXT) {
    const planGrid = planLimits.text_grid || DEFAULT_PLAN_LIMITS.text_grid;
    const cols = Math.min(nodeCaps.text_grid.cols, clientCaps.text_grid.cols, planGrid.cols);
    const rows = Math.min(nodeCaps.text_grid.rows, clientCaps.text_grid.rows, planGrid.rows);
    if (cols < nodeCaps.text_grid.cols || rows < nodeCaps.text_grid.rows) {
      downgrades.push({ field: 'text_grid', to: { cols, rows } });
    }
    return {
      ok: true,
      config: {
        family,
        media_kind: MEDIA_KIND.TEXT,
        text_grid: { cols, rows },
        max_fps: Math.min(nodeCaps.max_fps, clientCaps.max_fps, Number(planLimits.max_fps) || 60),
        input_modes: intersect(nodeCaps.input_modes, intersect(clientCaps.input_modes, planLimits.allowed_input_modes)),
      },
      downgrades,
    };
  }

  const planRes = planLimits.max_resolution || DEFAULT_PLAN_LIMITS.max_resolution;
  const width = evenInt(Math.min(nodeCaps.max_resolution.width, clientCaps.max_resolution.width, planRes.width));
  const height = evenInt(Math.min(nodeCaps.max_resolution.height, clientCaps.max_resolution.height, planRes.height));
  const maxFps = Math.min(nodeCaps.max_fps, clientCaps.max_fps, Number(planLimits.max_fps) || DEFAULT_PLAN_LIMITS.max_fps);
  const planCodecs = planLimits.allowed_codecs || DEFAULT_PLAN_LIMITS.allowed_codecs;
  const codecs = nodeCaps.supported_video_codecs.filter(
    (codec) => clientCaps.supported_video_codecs.includes(codec) && planCodecs.includes(codec),
  );

  if (codecs.length === 0) {
    return { ok: false, error: 'no_common_video_codec', node: nodeCaps.supported_video_codecs, client: clientCaps.supported_video_codecs };
  }
  if (width < nodeCaps.max_resolution.width || height < nodeCaps.max_resolution.height) {
    downgrades.push({ field: 'max_resolution', to: { width, height } });
  }
  if (maxFps < nodeCaps.max_fps) downgrades.push({ field: 'max_fps', to: maxFps });
  if (codecs.length < nodeCaps.supported_video_codecs.length) downgrades.push({ field: 'codecs', to: codecs });

  return {
    ok: true,
    config: {
      family,
      media_kind: MEDIA_KIND.VIDEO,
      resolution: { width, height },
      max_fps: maxFps,
      codec: codecs[0],
      codecs,
      lossless_tiles: nodeCaps.supports_lossless_tiles && clientCaps.supports_lossless_tiles,
      dual_res_roi: nodeCaps.supports_dual_res_roi && clientCaps.supports_dual_res_roi,
      hardware_cursor: nodeCaps.supports_hardware_cursor && clientCaps.supports_hardware_cursor,
      audio_opus: nodeCaps.supports_audio_opus && clientCaps.supports_audio_opus,
      input_modes: intersect(nodeCaps.input_modes, intersect(clientCaps.input_modes, planLimits.allowed_input_modes)),
      physical_modes: intersect(nodeCaps.physical_modes, intersect(clientCaps.physical_modes, planLimits.allowed_physical_modes)),
    },
    downgrades,
  };
}

// 모든 어댑터가 공유하는 상태 머신과 패킷 출구.
export class NodeAdapter {
  constructor({ nodeId, family, capabilities, planLimits, onPacket, clock } = {}) {
    if (!nodeId) throw new Error('nodeId is required');
    const norm = normalizeCapabilities(family, capabilities);
    if (!norm.ok) throw new Error(norm.error);
    this.nodeId = nodeId;
    this.family = family;
    this.capabilities = norm.capabilities;
    this.planLimits = planLimits || DEFAULT_PLAN_LIMITS;
    this.onPacket = typeof onPacket === 'function' ? onPacket : null;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.state = 'IDLE';
    this.config = null;
    this.governorProfile = null;
    this.sessionStartedAt = 0;
    this.outbox = [];
    this.seq = 0;
  }

  getCapabilities() {
    return JSON.parse(JSON.stringify(this.capabilities));
  }

  getState() {
    return this.state;
  }

  getConfig() {
    return this.config ? JSON.parse(JSON.stringify(this.config)) : null;
  }

  // 하위 어댑터가 세션을 열 때 공통 처리(협상 검증·상태 전이·READY 통보)를 맡는다.
  _beginSession(config) {
    if (!config || config.family !== this.family) {
      return { ok: false, error: 'config_family_mismatch' };
    }
    if (this.state === 'RUNNING') {
      return { ok: false, error: 'session_already_running' };
    }
    this.config = JSON.parse(JSON.stringify(config));
    this.state = 'RUNNING';
    this.sessionStartedAt = this.clock();
    this.emit(MSG_TYPE.TELEMETRY, {
      type: 'ADAPTER_READY',
      nodeId: this.nodeId,
      family: this.family,
      media_kind: this.config.media_kind,
      max_fps: this.config.max_fps,
    });
    return { ok: true };
  }

  async startSession() {
    throw new Error('startSession() must be implemented by the adapter');
  }

  async stopSession(reason = 'stopped') {
    if (this.state !== 'RUNNING') {
      return { ok: false, error: 'session_not_running' };
    }
    this.releaseAllInputs();
    this.state = 'STOPPED';
    this.emit(MSG_TYPE.TELEMETRY, { type: 'ADAPTER_STOPPED', nodeId: this.nodeId, reason });
    this.config = null;
    return { ok: true, reason };
  }

  applyGovernorProfile(profile = {}) {
    const targetFps = Number(profile.target_fps ?? profile.maxFps);
    const applied = {
      tier: profile.tier ?? 'unknown',
      reason: profile.reason || '',
      max_fps: Number.isFinite(targetFps) && targetFps > 0
        ? Math.min(this.capabilities.max_fps, Math.round(targetFps))
        : (this.config ? this.config.max_fps : this.capabilities.max_fps),
      lossless: profile.lossless === undefined ? null : Boolean(profile.lossless),
    };
    this.governorProfile = applied;
    return { ok: true, applied };
  }

  injectInput() {
    return { accepted: false, reason: 'not_implemented' };
  }

  releaseAllInputs() {
    return { released: 0 };
  }

  emit(msgType, payload = {}, flags = 0, ptsUs = 0) {
    const body = payload instanceof Uint8Array
      ? payload
      : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
    this.seq += 1;
    const pts = BigInt(Math.max(0, Math.floor(Number(ptsUs) || 0)));
    const packet = encodePacket({ msgType, flags, seqNo: this.seq, ptuUs: pts, payload: body });
    this.outbox.push(packet);
    if (this.outbox.length > 64) this.outbox.shift();
    if (this.onPacket) this.onPacket(packet);
    return packet;
  }

  drain() {
    const packets = this.outbox.slice();
    this.outbox.length = 0;
    return packets;
  }

  _requireRunning() {
    return this.state === 'RUNNING';
  }
}
