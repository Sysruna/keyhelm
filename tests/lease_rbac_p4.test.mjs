import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LeaseStateMachine,
  LEASE_STATE,
  LEASE_EVENT,
  LEGAL_TRANSITIONS,
} from '../src/server/lease_state_machine.mjs';
import {
  ROLE,
  CAPABILITY,
  ROLE_CAPABILITIES,
  capabilitiesFor,
  hasCapability,
  negotiate,
  authorize,
} from '../src/server/rbac_policy.mjs';

const T0 = 1_000_000;

function live(overrides = {}) {
  const fsm = new LeaseStateMachine({ defaultTtlMs: 1000, graceMs: 500, ...overrides });
  const granted = fsm.grant({ nodeId: 'pi4', actorId: 'alice', now: T0 });
  assert.equal(granted.ok, true);
  const activated = fsm.activate({ nodeId: 'pi4', actorId: 'alice', fencingToken: granted.lease.fencingToken, now: T0 });
  assert.equal(activated.ok, true);
  return { fsm, token: granted.lease.fencingToken };
}

test('초기 상태는 IDLE 이고 펜싱토큰은 0 이다', () => {
  const fsm = new LeaseStateMachine();
  assert.equal(fsm.get('pi4', T0).state, LEASE_STATE.IDLE);
  assert.equal(fsm.get('pi4', T0).fencingToken, 0);
  assert.deepEqual(fsm.list(T0), []);
});

test('grant 는 GRANTED 와 새 펜싱토큰을 준다', () => {
  const fsm = new LeaseStateMachine({ defaultTtlMs: 1000 });
  const res = fsm.grant({ nodeId: 'pi4', actorId: 'alice', now: T0 });
  assert.equal(res.ok, true);
  assert.equal(res.lease.state, LEASE_STATE.GRANTED);
  assert.equal(res.lease.fencingToken, 1);
  assert.equal(res.lease.expiresAt, T0 + 1000);
  assert.equal(res.lease.generation, 1);
});

test('activate 는 GRANTED 에서 한 번만 된다', () => {
  const fsm = new LeaseStateMachine();
  const granted = fsm.grant({ nodeId: 'pi4', actorId: 'alice', now: T0 });
  const token = granted.lease.fencingToken;
  assert.equal(fsm.activate({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 }).lease.state, LEASE_STATE.ACTIVE);
  const again = fsm.activate({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'invalid_state');
});

test('TTL 이 지나면 GRACE, grace 가 끝나면 EXPIRED 로 간다', () => {
  const { fsm, token } = live();
  assert.deepEqual(fsm.tick(T0 + 999), []);
  assert.equal(fsm.tick(T0 + 1000)[0].state, LEASE_STATE.GRACE);
  assert.equal(fsm.tick(T0 + 1500)[0].state, LEASE_STATE.EXPIRED);
  const guard = fsm.assertFence({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 + 1500 });
  assert.equal(guard.ok, false);
  assert.equal(guard.error, 'lease_inactive');
});

test('GRACE 안에서 renew 하면 ACTIVE 로 돌아오고 만료가 늘어난다', () => {
  const { fsm, token } = live();
  fsm.tick(T0 + 1200);
  const res = fsm.renew({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, ttlMs: 2000, now: T0 + 1200 });
  assert.equal(res.renewed, true);
  assert.equal(res.lease.state, LEASE_STATE.ACTIVE);
  assert.equal(res.lease.expiresAt, T0 + 3200);
  assert.equal(res.lease.fencingToken, token);
});

test('EXPIRED 뒤의 renew 는 거부된다', () => {
  const { fsm, token } = live();
  fsm.tick(T0 + 2000);
  const res = fsm.renew({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 + 2000 });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'lease_inactive');
});

test('같은 액터의 grant 는 연장이고 다른 액터는 admin 없이 못 뺏는다', () => {
  const { fsm, token } = live();
  const renewed = fsm.grant({ nodeId: 'pi4', actorId: 'alice', ttlMs: 5000, now: T0 + 100 });
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.lease.fencingToken, token);
  const other = fsm.grant({ nodeId: 'pi4', actorId: 'bob', now: T0 + 10 });
  assert.equal(other.error, 'lease_held');
  assert.equal(other.lease.actorId, 'alice');
});

test('admin takeover 는 펜싱토큰을 올리고 이전 액터를 무효화한다', () => {
  const { fsm, token } = live();
  const res = fsm.grant({ nodeId: 'pi4', actorId: 'bob', admin: true, now: T0 + 10 });
  assert.equal(res.lease.actorId, 'bob');
  assert.equal(res.lease.fencingToken, token + 1);
  assert.equal(res.lease.generation, 2);
  const stale = fsm.assertFence({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 + 20 });
  assert.equal(stale.error, 'stale_fence');
});

test('release 는 RELEASED 로 끝내고 재발급은 새 토큰을 쓴다', () => {
  const { fsm, token } = live();
  assert.equal(fsm.release({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 + 50 }).lease.state, LEASE_STATE.RELEASED);
  const regrant = fsm.grant({ nodeId: 'pi4', actorId: 'bob', now: T0 + 60 });
  assert.equal(regrant.lease.fencingToken, token + 1);
});

test('revoke 는 데이터 평면을 막고 두 번은 lease_inactive 다', () => {
  const { fsm, token } = live();
  assert.equal(fsm.revoke({ nodeId: 'pi4', reason: 'admin_action', now: T0 + 30 }).lease.state, LEASE_STATE.REVOKED);
  assert.equal(fsm.assertFence({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 + 30 }).error, 'lease_inactive');
  assert.equal(fsm.revoke({ nodeId: 'pi4', now: T0 + 40 }).error, 'lease_inactive');
});

test('assertFence 는 GRANTED·다른 액터·없는 노드를 구분한다', () => {
  const fsm = new LeaseStateMachine();
  const granted = fsm.grant({ nodeId: 'pi4', actorId: 'alice', now: T0 });
  const token = granted.lease.fencingToken;
  assert.equal(fsm.assertFence({ nodeId: 'pi4', actorId: 'alice', fencingToken: token, now: T0 }).error, 'not_active');
  const { fsm: active } = live();
  assert.equal(active.assertFence({ nodeId: 'pi4', actorId: 'bob', fencingToken: 1, now: T0 }).error, 'wrong_actor');
  assert.equal(fsm.assertFence({ nodeId: 'ghost', fencingToken: 1, now: T0 }).error, 'no_lease');
});

test('grant 는 viewer·빈 값·모르는 역할을 거부한다', () => {
  const fsm = new LeaseStateMachine();
  assert.equal(fsm.grant({ actorId: 'alice', now: T0 }).error, 'missing_node_or_actor');
  assert.equal(fsm.grant({ nodeId: 'pi4', role: 'viewer', actorId: 'bob', now: T0 }).error, 'viewer_cannot_hold_lease');
  assert.equal(fsm.grant({ nodeId: 'pi4', role: 'root', actorId: 'bob', now: T0 }).error, 'unknown_role');
});

test('이벤트 로그는 순번이 늘고 maxEvents 로 잘린다', () => {
  const fsm = new LeaseStateMachine({ defaultTtlMs: 100, graceMs: 100, maxEvents: 3 });
  const granted = fsm.grant({ nodeId: 'pi4', actorId: 'alice', now: T0 });
  fsm.activate({ nodeId: 'pi4', actorId: 'alice', fencingToken: granted.lease.fencingToken, now: T0 });
  fsm.tick(T0 + 100);
  fsm.tick(T0 + 200);
  assert.equal(fsm.events.length, 3);
  assert.equal(fsm.events[2].seq, 4);
  assert.equal(fsm.events[2].event, LEASE_EVENT.EXPIRE);
  assert.equal(fsm.events[2].to, LEASE_STATE.EXPIRED);
});

test('전이표에 없는 전이는 invalid_transition 이다', () => {
  assert.equal(LEGAL_TRANSITIONS[LEASE_STATE.IDLE].includes(LEASE_STATE.ACTIVE), false);
  const fsm = new LeaseStateMachine();
  const ghost = { ...fsm.get('pi4', T0), nodeId: 'pi4' };
  assert.equal(fsm._move(ghost, LEASE_STATE.ACTIVE, LEASE_EVENT.ACTIVATE, T0).error, 'invalid_transition');
});

test('list 는 살아 있는 리스만 주고 만료 뒤에는 비어 있다', () => {
  const { fsm } = live();
  fsm.grant({ nodeId: 'm1', actorId: 'bob', now: T0 });
  assert.equal(fsm.list(T0).length, 2);
  assert.equal(fsm.list(T0 + 5000).length, 0);
});

test('controller 는 활성 리스 아래 입력이 허용된다', () => {
  const lease = { nodeId: 'pi4', state: LEASE_STATE.ACTIVE, actorId: 'alice', fencingToken: 7 };
  const res = authorize({ role: ROLE.CONTROLLER, capability: CAPABILITY.INPUT_KEY, actorId: 'alice', lease, fencingToken: 7 });
  assert.equal(res.allowed, true);
  assert.equal(res.code, 'allowed');
});

test('viewer 는 입력이 안 되고 조회는 리스 없이 된다', () => {
  const lease = { nodeId: 'pi4', state: LEASE_STATE.ACTIVE, actorId: 'alice', fencingToken: 7 };
  assert.equal(authorize({ role: ROLE.VIEWER, capability: CAPABILITY.INPUT_KEY, lease }).code, 'capability_not_granted');
  const read = authorize({ role: ROLE.VIEWER, capability: CAPABILITY.VIEW_FRAMES });
  assert.equal(read.allowed, true);
  assert.equal(read.code, 'public_read');
});

test('agent 는 브릿지 동작은 되고 직접 입력은 안 된다', () => {
  const lease = { nodeId: 'pi4', state: LEASE_STATE.ACTIVE, actorId: 'alice', fencingToken: 7 };
  const bridge = authorize({ role: ROLE.AGENT, capability: CAPABILITY.BRIDGE_HID, actorId: 'alice', lease, fencingToken: 7 });
  assert.equal(bridge.allowed, true);
  assert.equal(authorize({ role: ROLE.AGENT, capability: CAPABILITY.INPUT_KEY, actorId: 'alice', lease }).code, 'capability_not_granted');
});

test('리스 없음·만료·다른 액터·낡은 토큰을 구분해 거부한다', () => {
  const lease = { nodeId: 'pi4', state: LEASE_STATE.ACTIVE, actorId: 'alice', fencingToken: 7 };
  const base = { role: ROLE.CONTROLLER, capability: CAPABILITY.INPUT_POINTER, actorId: 'alice' };
  assert.equal(authorize(base).code, 'lease_required');
  const expired = { ...lease, state: LEASE_STATE.EXPIRED };
  assert.equal(authorize({ ...base, lease: expired, fencingToken: 7 }).code, 'lease_inactive');
  assert.equal(authorize({ ...base, lease, fencingToken: 6 }).code, 'stale_fence');
  assert.equal(authorize({ ...base, actorId: 'bob', lease, fencingToken: 7 }).code, 'wrong_actor');
  const grace = { ...lease, state: LEASE_STATE.GRACE };
  assert.equal(authorize({ ...base, lease: grace, fencingToken: 7 }).allowed, true);
});

test('관리자는 takeover·stop 을 강제할 수 있다', () => {
  assert.equal(authorize({ role: ROLE.VIEWER, capability: CAPABILITY.LEASE_TAKE_OVER, admin: true }).code, 'admin_override');
  assert.equal(authorize({ role: ROLE.AGENT, capability: CAPABILITY.SESSION_STOP, admin: true }).allowed, true);
  const lease = { nodeId: 'pi4', state: LEASE_STATE.ACTIVE, actorId: 'alice', fencingToken: 7 };
  assert.equal(authorize({ role: ROLE.CONTROLLER, capability: CAPABILITY.LEASE_TAKE_OVER, lease }).code, 'capability_not_granted');
});

test('누락·모르는 값은 각각의 코드로 거부한다', () => {
  assert.equal(authorize({ capability: CAPABILITY.VIEW_FRAMES }).code, 'missing_role');
  assert.equal(authorize({ role: 'root', capability: CAPABILITY.VIEW_FRAMES }).code, 'unknown_role');
  assert.equal(authorize({ role: ROLE.VIEWER }).code, 'missing_capability');
});

test('negotiate 는 역할이 받는 것만 통과시킨다', () => {
  const res = negotiate({
    role: ROLE.AGENT,
    requested: [CAPABILITY.VIEW_FRAMES, CAPABILITY.INPUT_KEY, CAPABILITY.BRIDGE_VIDEO, CAPABILITY.LEASE_TAKE_OVER],
  });
  assert.deepEqual(res.granted, [CAPABILITY.VIEW_FRAMES, CAPABILITY.BRIDGE_VIDEO]);
  assert.deepEqual(res.denied, [CAPABILITY.INPUT_KEY, CAPABILITY.LEASE_TAKE_OVER]);
});

test('capabilitiesFor·hasCapability 는 역할 집합을 반영한다', () => {
  assert.deepEqual(capabilitiesFor(ROLE.VIEWER), [CAPABILITY.VIEW_FRAMES, CAPABILITY.VIEW_METADATA]);
  assert.equal(hasCapability(ROLE.CONTROLLER, CAPABILITY.INPUT_KEY), true);
  assert.equal(hasCapability(ROLE.AGENT, CAPABILITY.INPUT_KEY), false);
  assert.deepEqual(capabilitiesFor('nobody'), []);
});

test('leaseMachine 을 넘기면 현재 리스로 판정한다', () => {
  const fsm = new LeaseStateMachine({ defaultTtlMs: 1000, graceMs: 500 });
  const granted = fsm.grant({ nodeId: 'pi4', actorId: 'alice', now: T0 });
  const before = authorize({ role: ROLE.CONTROLLER, capability: CAPABILITY.INPUT_KEY, actorId: 'alice', leaseMachine: fsm, nodeId: 'pi4', now: T0 });
  assert.equal(before.code, 'lease_inactive');
  fsm.activate({ nodeId: 'pi4', actorId: 'alice', fencingToken: granted.lease.fencingToken, now: T0 });
  const after = authorize({
    role: ROLE.CONTROLLER,
    capability: CAPABILITY.INPUT_KEY,
    actorId: 'alice',
    fencingToken: granted.lease.fencingToken,
    leaseMachine: fsm,
    nodeId: 'pi4',
    now: T0,
  });
  assert.equal(after.allowed, true);
  const later = authorize({ role: ROLE.CONTROLLER, capability: CAPABILITY.INPUT_KEY, actorId: 'alice', leaseMachine: fsm, nodeId: 'pi4', now: T0 + 5000 });
  assert.equal(later.code, 'lease_inactive');
});

test('takeover 뒤 이전 액터는 RBAC 에서도 막힌다', () => {
  const fsm = new LeaseStateMachine({ defaultTtlMs: 1000, graceMs: 500 });
  const first = fsm.grant({ nodeId: 'pi4', actorId: 'alice', now: T0 });
  fsm.activate({ nodeId: 'pi4', actorId: 'alice', fencingToken: first.lease.fencingToken, now: T0 });
  const second = fsm.grant({ nodeId: 'pi4', actorId: 'bob', admin: true, now: T0 + 10 });
  fsm.activate({ nodeId: 'pi4', actorId: 'bob', fencingToken: second.lease.fencingToken, now: T0 + 10 });
  const stale = authorize({
    role: ROLE.CONTROLLER,
    capability: CAPABILITY.INPUT_KEY,
    actorId: 'alice',
    fencingToken: first.lease.fencingToken,
    leaseMachine: fsm,
    nodeId: 'pi4',
    now: T0 + 20,
  });
  assert.equal(stale.code, 'wrong_actor');
  const fresh = authorize({
    role: ROLE.CONTROLLER,
    capability: CAPABILITY.INPUT_KEY,
    actorId: 'bob',
    fencingToken: second.lease.fencingToken,
    leaseMachine: fsm,
    nodeId: 'pi4',
    now: T0 + 20,
  });
  assert.equal(fresh.allowed, true);
});
