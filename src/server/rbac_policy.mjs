// P4-01: Controller·Viewer·Agent RBAC — 역할별 Capability와 리스·펜싱 검사.
import { LEASE_STATE } from './lease_state_machine.mjs';

export const ROLE = Object.freeze({ CONTROLLER: 'controller', VIEWER: 'viewer', AGENT: 'agent' });

export const CAPABILITY = Object.freeze({
  VIEW_FRAMES: 'view.frames',
  VIEW_METADATA: 'view.metadata',
  INPUT_KEY: 'input.key',
  INPUT_POINTER: 'input.pointer',
  INPUT_CLIPBOARD: 'input.clipboard',
  FILE_TRANSFER: 'file.transfer',
  BRIDGE_VIDEO: 'bridge.external_video',
  BRIDGE_HID: 'bridge.external_hid',
  LEASE_ACQUIRE: 'lease.acquire',
  LEASE_RENEW: 'lease.renew',
  LEASE_RELEASE: 'lease.release',
  LEASE_TAKE_OVER: 'lease.take_over',
  SESSION_STOP: 'session.stop',
});

const ALL = Object.freeze(Object.values(CAPABILITY));

// 리스 없이 허용되는 읽기 전용 동작과, 관리자 전용 동작.
export const LEASE_FREE = Object.freeze([CAPABILITY.VIEW_FRAMES, CAPABILITY.VIEW_METADATA]);
export const ADMIN_ONLY = Object.freeze([CAPABILITY.LEASE_TAKE_OVER, CAPABILITY.SESSION_STOP]);
export const ACTIVE_STATES = Object.freeze([LEASE_STATE.ACTIVE, LEASE_STATE.GRACE]);

// 컨트롤러도 강제 회수·세션 정지는 하지 않는다(관리자 전용).
const CONTROLLER_CAPS = Object.freeze(ALL.filter((c) => !ADMIN_ONLY.includes(c)));

export const ROLE_CAPABILITIES = Object.freeze({
  controller: CONTROLLER_CAPS,
  viewer: Object.freeze([CAPABILITY.VIEW_FRAMES, CAPABILITY.VIEW_METADATA]),
  agent: Object.freeze([
    CAPABILITY.VIEW_FRAMES,
    CAPABILITY.VIEW_METADATA,
    CAPABILITY.BRIDGE_VIDEO,
    CAPABILITY.BRIDGE_HID,
    CAPABILITY.LEASE_ACQUIRE,
    CAPABILITY.LEASE_RENEW,
    CAPABILITY.LEASE_RELEASE,
  ]),
});

export function capabilitiesFor(role) {
  return [...(ROLE_CAPABILITIES[role] || [])];
}

export function hasCapability(role, capability) {
  return (ROLE_CAPABILITIES[role] || []).includes(capability);
}

// Capability 협상: 요청 중 역할이 받는 것과 거부되는 것을 나눈다.
export function negotiate({ role, requested = [] } = {}) {
  if (!ROLE_CAPABILITIES[role]) return { role, granted: [], denied: [...requested], reason: 'unknown_role' };
  const granted = requested.filter((c) => hasCapability(role, c));
  const denied = requested.filter((c) => !hasCapability(role, c));
  return { role, granted, denied };
}

function deny(code, reason, extra = {}) {
  return { allowed: false, code, reason, ...extra };
}

// lease 스냅샷을 직접 주거나 leaseMachine+nodeId 로 현재 리스를 조회한다.
export function authorize({
  role,
  capability,
  actorId = null,
  lease = null,
  fencingToken = null,
  admin = false,
  leaseMachine = null,
  nodeId = null,
  now = null,
} = {}) {
  if (!role) return deny('missing_role', '역할이 지정되지 않았다');
  if (!ROLE_CAPABILITIES[role]) return deny('unknown_role', `알 수 없는 역할: ${role}`);
  if (!capability) return deny('missing_capability', '동작이 지정되지 않았다');
  if (admin && ADMIN_ONLY.includes(capability)) {
    return { allowed: true, code: 'admin_override', reason: '관리자 강제 동작', role, capability };
  }
  if (!hasCapability(role, capability)) {
    return deny('capability_not_granted', `${role} 역할에 ${capability} 권한이 없다`, { role, capability });
  }
  if (LEASE_FREE.includes(capability)) {
    return { allowed: true, code: 'public_read', reason: '리스 없이 허용되는 읽기 동작', role, capability };
  }
  if (!lease && leaseMachine && nodeId) lease = leaseMachine.get(nodeId, now);
  if (!lease || lease.state === LEASE_STATE.IDLE) return deny('lease_required', '활성 리스가 필요하다', { role, capability });
  if (!ACTIVE_STATES.includes(lease.state)) {
    return deny('lease_inactive', `리스 상태가 ${lease.state} 이다`, { role, capability, state: lease.state });
  }
  if (actorId && lease.actorId !== actorId) {
    return deny('wrong_actor', '이 리스를 쥔 액터가 아니다', { role, capability, holder: lease.actorId });
  }
  if (fencingToken !== null && Number(fencingToken) !== lease.fencingToken) {
    return deny('stale_fence', '펜싱토큰이 낡았다', { role, capability, current: lease.fencingToken });
  }
  return { allowed: true, code: 'allowed', reason: '허용', role, capability };
}
