// 4-Tier Closed-Loop Adaptive Resource Governor with Asymmetric Hysteresis
// Spec: docs/KeyHelm/01_Protocol_and_Media_Engine.md §3

export const GOVERNOR_TIERS = Object.freeze([
  Object.freeze({
    tier: 0,
    name: 'Ultra-Sync',
    maxFps: 60,
    maxHeight: 2160,
    bitrateKbps: 16000,
    chroma: '4:4:4',
    losslessDwellMs: 80,
    policy: 'full_frame_lossless',
  }),
  Object.freeze({
    tier: 1,
    name: 'Balanced',
    maxFps: 60,
    maxHeight: 1440,
    bitrateKbps: 8000,
    chroma: '4:2:0',
    losslessDwellMs: 120,
    policy: 'dirty_rect_copyrect',
  }),
  Object.freeze({
    tier: 2,
    name: 'Constrained',
    maxFps: 30,
    maxHeight: 1080,
    bitrateKbps: 3500,
    chroma: '4:2:0',
    losslessDwellMs: 250,
    policy: 'cursor_roi_only',
  }),
  Object.freeze({
    tier: 3,
    name: 'Survival',
    maxFps: 15,
    maxHeight: 720,
    bitrateKbps: 1000,
    chroma: '4:2:0',
    losslessDwellMs: 500,
    policy: 'keyframe_delta_polling',
  }),
]);

export function classifyTelemetryTier(metrics = {}) {
  const rttMs = Number(metrics.rttMs ?? 0);
  const lossPct = Number(metrics.lossPct ?? 0);
  const encodeMs = Number(metrics.encodeMs ?? 0);
  const decodeQueueDepth = Number(metrics.decodeQueueDepth ?? 0);
  const rafDropPct = Number(metrics.rafDropPct ?? 0);

  if (rttMs > 150 || lossPct > 5 || encodeMs > 30 || rafDropPct > 30) {
    return { tier: 3, reason: 'survival_threshold_exceeded' };
  }
  if (encodeMs > 12 || lossPct > 1 || rttMs > 40 || decodeQueueDepth >= 2) {
    return { tier: 2, reason: 'constrained_threshold_exceeded' };
  }
  if (rttMs >= 10 || lossPct >= 0.1 || encodeMs >= 6) {
    return { tier: 1, reason: 'balanced_operating_range' };
  }
  return { tier: 0, reason: 'ultra_sync_optimal' };
}

export class AdaptiveGovernor {
  constructor(nodeId, opts = {}) {
    this.nodeId = nodeId;
    this.currentTier = opts.initialTier ?? 0;
    this.upgradeStableMs = opts.upgradeStableMs ?? 4000;
    this.downgradeConfirmSamples = opts.downgradeConfirmSamples ?? 1;
    this.stableSinceMs = null;
    this.downgradeStreak = 0;
    this.lastMetrics = null;
    this.lastUpdatedAt = null;
    this.history = [];
  }

  getProfile() {
    return GOVERNOR_TIERS[this.currentTier];
  }

  ingest(metrics = {}, nowMs = Date.now()) {
    const normalized = {
      rttMs: Number(metrics.rttMs ?? 0),
      jitterMs: Number(metrics.jitterMs ?? 0),
      lossPct: Number(metrics.lossPct ?? 0),
      sendQueueDepth: Number(metrics.sendQueueDepth ?? 0),
      encodeMs: Number(metrics.encodeMs ?? 0),
      cpuPct: Number(metrics.cpuPct ?? 0),
      decodeQueueDepth: Number(metrics.decodeQueueDepth ?? 0),
      rafDropPct: Number(metrics.rafDropPct ?? 0),
      ts: Number(metrics.ts ?? nowMs),
    };
    this.lastMetrics = normalized;
    this.lastUpdatedAt = nowMs;

    const { tier: targetTier, reason } = classifyTelemetryTier(normalized);
    const prevTier = this.currentTier;
    let changed = false;

    if (targetTier > this.currentTier) {
      this.stableSinceMs = null;
      this.downgradeStreak += 1;
      if (this.downgradeStreak >= this.downgradeConfirmSamples) {
        this.currentTier = targetTier;
        this.downgradeStreak = 0;
        changed = true;
      }
    } else if (targetTier < this.currentTier) {
      this.downgradeStreak = 0;
      if (this.stableSinceMs === null) {
        this.stableSinceMs = nowMs;
      } else if (nowMs - this.stableSinceMs >= this.upgradeStableMs) {
        this.currentTier = Math.max(0, this.currentTier - 1);
        this.stableSinceMs = nowMs;
        changed = true;
      }
    } else {
      this.downgradeStreak = 0;
      this.stableSinceMs = null;
    }

    if (changed) {
      this.history.push({ at: nowMs, fromTier: prevTier, toTier: this.currentTier, reason });
      if (this.history.length > 50) this.history.shift();
    }

    return {
      changed,
      nodeId: this.nodeId,
      prevTier,
      currentTier: this.currentTier,
      targetTier,
      reason,
      profile: this.getProfile(),
      metrics: normalized,
    };
  }

  snapshot() {
    return {
      nodeId: this.nodeId,
      currentTier: this.currentTier,
      profile: this.getProfile(),
      stableSinceMs: this.stableSinceMs,
      lastMetrics: this.lastMetrics,
      lastUpdatedAt: this.lastUpdatedAt,
      history: this.history.slice(-10),
    };
  }
}

export class GovernorRegistry {
  constructor(opts = {}) {
    this.opts = opts;
    this.nodes = new Map();
  }

  getOrCreate(nodeId) {
    if (!this.nodes.has(nodeId)) {
      this.nodes.set(nodeId, new AdaptiveGovernor(nodeId, this.opts));
    }
    return this.nodes.get(nodeId);
  }

  ingest(nodeId, metrics, nowMs = Date.now()) {
    return this.getOrCreate(nodeId).ingest(metrics, nowMs);
  }

  getSnapshot(nodeId) {
    const gov = this.nodes.get(nodeId);
    return gov ? gov.snapshot() : null;
  }

  listSnapshots() {
    return [...this.nodes.values()].map((g) => g.snapshot());
  }
}
