// AdapterRegistry — 노드 하나에 어댑터 하나를 묶는 레지스트리 (P3-01)
// register 단계에서 계열(family)을 검증하고, 세션 협상과 어댑터 인스턴스 수명을 맡는다.
import {
  ADAPTER_FAMILY,
  FAMILY_DEFAULTS,
  DEFAULT_PLAN_LIMITS,
  normalizeCapabilities,
  negotiateSession,
} from './node_adapter.mjs';
import { TerminalAdapter } from './terminal_adapter.mjs';
import { DesktopAdapter } from './desktop_adapter.mjs';
import { ExternalBridgeAdapter } from './external_bridge_adapter.mjs';

const IMPLEMENTATIONS = Object.freeze({
  [ADAPTER_FAMILY.TERMINAL]: TerminalAdapter,
  [ADAPTER_FAMILY.DESKTOP]: DesktopAdapter,
  // P3-02: pi4 아웃바운드 External Video/HID Bridge 클라이언트 어댑터
  [ADAPTER_FAMILY.EXTERNAL_BRIDGE]: ExternalBridgeAdapter,
});

// 선언만 되어 있고 구현이 아직 없는 계열(현재 없음).
const DECLARED_ONLY = Object.freeze({});

export function createAdapterRegistry({ planLimits, adapters } = {}) {
  const implementations = { ...IMPLEMENTATIONS, ...(adapters || {}) };
  const bound = new Map();

  function families() {
    return Object.values(ADAPTER_FAMILY).map((family) => ({
      family,
      implemented: Boolean(implementations[family]),
      pending_task: DECLARED_ONLY[family] || null,
      defaults: normalizeCapabilities(family).capabilities,
    }));
  }

  function hasFamily(family) {
    return Object.values(ADAPTER_FAMILY).includes(family);
  }

  // 등록 검증: 계열이 알려져 있고 선언된 상한이 계열 기본값과 맞는지 확인한다.
  function validateRegistration({ node_id: nodeId, adapter_family: family, capabilities } = {}) {
    if (!nodeId || typeof nodeId !== 'string') return { ok: false, error: 'node_id_required' };
    if (!family) return { ok: false, error: 'adapter_family_required' };
    if (!hasFamily(family)) {
      return { ok: false, error: 'unknown_adapter_family', family, known: Object.values(ADAPTER_FAMILY) };
    }
    const norm = normalizeCapabilities(family, capabilities);
    if (!norm.ok) return norm;
    return { ok: true, capabilities: norm.capabilities };
  }

  function adopt(nodeRecord) {
    return validateRegistration(nodeRecord);
  }

  // 등록된 노드 레코드로 세션을 협상한다. 노드가 없으면 unknown_node.
  function negotiate({ nodeRecord, client, plan } = {}) {
    if (!nodeRecord || !nodeRecord.node_id) return { ok: false, error: 'unknown_node' };
    if (!nodeRecord.adapter_family) return { ok: false, error: 'adapter_family_required' };
    return negotiateSession({
      family: nodeRecord.adapter_family,
      node: nodeRecord.capabilities || {},
      client,
      plan: plan || planLimits || DEFAULT_PLAN_LIMITS,
    });
  }

  // 노드 하나에 어댑터 하나. 이미 묶여 있으면 force 없이는 거부한다.
  function bind({ nodeRecord, onPacket, clock, force = false } = {}) {
    if (!nodeRecord || !nodeRecord.node_id) return { ok: false, error: 'unknown_node' };
    const nodeId = nodeRecord.node_id;
    const existing = bound.get(nodeId);
    if (existing && !force) return { ok: false, error: 'node_already_bound', adapter: existing.family };

    const Adapter = implementations[nodeRecord.adapter_family];
    if (!Adapter) {
      return {
        ok: false,
        error: 'adapter_not_implemented',
        family: nodeRecord.adapter_family,
        pending_task: DECLARED_ONLY[nodeRecord.adapter_family] || null,
      };
    }
    const adapter = new Adapter({
      nodeId,
      capabilities: nodeRecord.capabilities || {},
      planLimits: planLimits || DEFAULT_PLAN_LIMITS,
      onPacket,
      clock,
    });
    bound.set(nodeId, adapter);
    return { ok: true, adapter };
  }

  function get(nodeId) {
    return bound.get(nodeId) || null;
  }

  async function unbind(nodeId, reason = 'unbound') {
    const adapter = bound.get(nodeId);
    if (!adapter) return { ok: false, error: 'unknown_node' };
    await adapter.stopSession(reason);
    bound.delete(nodeId);
    return { ok: true };
  }

  async function stopAll(reason = 'shutdown') {
    const stopped = [];
    for (const [nodeId, adapter] of Array.from(bound.entries())) {
      await adapter.stopSession(reason);
      bound.delete(nodeId);
      stopped.push(nodeId);
    }
    return stopped;
  }

  function list() {
    return Array.from(bound.values()).map((adapter) => ({
      nodeId: adapter.nodeId,
      family: adapter.family,
      state: adapter.state,
      media_kind: adapter.getCapabilities().media_kind,
    }));
  }

  return {
    families,
    hasFamily,
    validateRegistration,
    adopt,
    negotiate,
    bind,
    get,
    unbind,
    stopAll,
    list,
    size: () => bound.size,
    defaultsFor: (family) => normalizeCapabilities(family),
  };
}
