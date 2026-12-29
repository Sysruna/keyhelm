// P2-02: 정지 무손실 보정(Build-to-Lossless) + CopyRect 스크롤 벡터화 스케줄러
//
// 서버(캡처/인코더) 측에서 프레임 스트림을 받아 "무엇을 어떻게 보낼지"만 계획한다.
//  - CopyRect: 세로 스크롤을 감지하면 픽셀 재전송 대신 기존 영역 이동 + 새로 노출된 띠만 타일로 보정
//  - 정지 보정: 화면 변화가 dwell(기본 100ms) 동안 멈추면 누적된 변경 블록을 무손실 타일로 1회 패치
//  - 동적 모드: 그 사이 큰 변화는 영상 스트림이 담당하므로 타일 op 없음
//
// 실제 픽셀 인코딩(QOI/WebP)은 인코더 계층의 몫이고, 여기서는 타일 좌표/코덱/이동 벡터만 낸다.
import { TILE_CODEC } from '../protocol/tile.mjs';

export const DEFAULT_TILE_SIZE = 64;
export const DEFAULT_DWELL_MS = 100;
export const DEFAULT_DYNAMIC_DIRTY_RATIO = 0.35;
export const DEFAULT_MAX_SCROLL_TILES = 8;
/** 스크롤로 인정할 최소 타일 일치율 */
export const SCROLL_MATCH_RATIO = 0.98;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function normalizeFrame(frame) {
  if (!frame || typeof frame !== 'object') throw new TypeError('frame is required');
  const { width, height, data } = frame;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('frame width/height must be positive integers');
  }
  const stride = width * 4;
  if (!data || typeof data.length !== 'number' || data.length < stride * height) {
    throw new TypeError('frame data must hold at least width*height*4 bytes (RGBA)');
  }
  return { width, height, data, stride };
}

/** 프레임을 타일 블록 목록으로 나눈다(가장자리 블록은 잘린 크기). */
export function tileBlocks(width, height, tileSize = DEFAULT_TILE_SIZE) {
  if (!Number.isInteger(tileSize) || tileSize <= 0) throw new TypeError('tileSize must be a positive integer');
  const blocks = [];
  for (let y = 0; y < height; y += tileSize) {
    for (let x = 0; x < width; x += tileSize) {
      blocks.push({
        x,
        y,
        width: Math.min(tileSize, width - x),
        height: Math.min(tileSize, height - y),
      });
    }
  }
  return blocks;
}

/** 한 블록의 RGBA 바이트를 FNV-1a 32bit로 해싱한다(해시 비교로 변경 여부 판단). */
export function hashBlock(data, stride, block) {
  let hash = FNV_OFFSET;
  for (let row = 0; row < block.height; row += 1) {
    let index = (block.y + row) * stride + block.x * 4;
    const end = index + block.width * 4;
    for (; index < end; index += 1) {
      hash ^= data[index];
      hash = Math.imul(hash, FNV_PRIME) >>> 0;
    }
  }
  return hash >>> 0;
}

export function blockHashes(frame, tileSize = DEFAULT_TILE_SIZE) {
  const { width, height, data, stride } = normalizeFrame(frame);
  return tileBlocks(width, height, tileSize).map((block) => hashBlock(data, stride, block));
}

/** 이전/다음 프레임 비교로 변경된 블록만 골라낸다(prev가 없으면 전체). */
export function dirtyBlocks(prevFrame, nextFrame, tileSize = DEFAULT_TILE_SIZE) {
  const next = normalizeFrame(nextFrame);
  const all = tileBlocks(next.width, next.height, tileSize);
  if (!prevFrame) return all;
  const prev = normalizeFrame(prevFrame);
  if (prev.width !== next.width || prev.height !== next.height) return all;
  return all.filter(
    (block) => hashBlock(prev.data, prev.stride, block) !== hashBlock(next.data, next.stride, block),
  );
}

export function dirtyAreaRatio(blocks, width, height) {
  const area = blocks.reduce((sum, block) => sum + block.width * block.height, 0);
  return area / (width * height);
}

/**
 * 세로 스크롤 탐지.
 * dir = 1 이면 내용이 위로 올라갔다(아래로 스크롤) → 다음 프레임의 ty 행 = 이전 프레임의 ty+shift 행.
 * dir = -1 이면 반대. 겹치는 영역의 타일 해시 일치율이 SCROLL_MATCH_RATIO 이상일 때만 후보로 삼는다.
 */
export function detectVerticalScroll(
  prevFrame,
  nextFrame,
  tileSize = DEFAULT_TILE_SIZE,
  maxShiftTiles = DEFAULT_MAX_SCROLL_TILES,
) {
  const prev = normalizeFrame(prevFrame);
  const next = normalizeFrame(nextFrame);
  if (prev.width !== next.width || prev.height !== next.height) return null;
  const cols = Math.ceil(next.width / tileSize);
  const rows = Math.ceil(next.height / tileSize);
  const shiftLimit = Math.min(maxShiftTiles, rows - 1);
  if (shiftLimit < 1) return null;
  const prevHashes = blockHashes(prev, tileSize);
  const nextHashes = blockHashes(next, tileSize);
  let best = null;
  for (const dir of [1, -1]) {
    for (let shift = 1; shift <= shiftLimit; shift += 1) {
      let matched = 0;
      let total = 0;
      for (let ty = 0; ty + shift < rows; ty += 1) {
        for (let tx = 0; tx < cols; tx += 1) {
          const prevTy = dir > 0 ? ty + shift : ty;
          const nextTy = dir > 0 ? ty : ty + shift;
          total += 1;
          if (prevHashes[prevTy * cols + tx] === nextHashes[nextTy * cols + tx]) matched += 1;
        }
      }
      if (total === 0) continue;
      const matchRatio = matched / total;
      if (matchRatio < SCROLL_MATCH_RATIO) continue;
      if (!best || matchRatio > best.matchRatio) {
        best = { dir, shiftTiles: shift, matchRatio, shiftPx: shift * tileSize };
      }
    }
  }
  return best;
}

/** 스크롤 이동에 대한 CopyRect op + 새로 노출된 띠의 기하. */
export function scrollPlan(scroll, width, height) {
  const shiftPx = Math.min(scroll.shiftPx, height);
  const movedHeight = height - shiftPx;
  if (movedHeight <= 0) return null;
  const exposed = scroll.dir > 0
    ? { x: 0, y: movedHeight, width, height: shiftPx }
    : { x: 0, y: 0, width, height: shiftPx };
  const copyRect = scroll.dir > 0
    ? { dstX: 0, dstY: 0, srcX: 0, srcY: shiftPx, width, height: movedHeight }
    : { dstX: 0, dstY: shiftPx, srcX: 0, srcY: 0, width, height: movedHeight };
  return { copyRect, exposed };
}

/**
 * 스크롤 후보가 실제 화면 변화와 맞는지 검사한다.
 * 내용이 이동하면 같은 자리의 타일은 거의 전부 "변경"으로 보이므로,
 * 변경 타일 수가 노출 띠 타일 수보다 많아야 진짜 스크롤이다.
 * (단색 화면에서 한 타일만 바뀐 것을 스크롤로 오인하지 않게 하는 장치)
 */
export function scrollPlausible(dirty, exposedBlocks, scroll, height, tileSize = DEFAULT_TILE_SIZE) {
  if (!scroll || scroll.matchRatio < SCROLL_MATCH_RATIO) return false;
  if (!exposedBlocks || exposedBlocks.length === 0) return false;
  const movedRows = Math.ceil((height - scroll.shiftPx) / tileSize);
  if (movedRows < 2) return false;
  return dirty.length > exposedBlocks.length;
}

function tileOp(block, codec = TILE_CODEC.WEBP) {
  return { type: 'tile', x: block.x, y: block.y, width: block.width, height: block.height, codec };
}

function blockKey(block) {
  return `${block.x},${block.y},${block.width},${block.height}`;
}

function exposedOf(plan, width, height, tileSize) {
  return tileBlocks(width, height, tileSize).filter(
    (block) => block.y < plan.exposed.y + plan.exposed.height && block.y + block.height > plan.exposed.y,
  );
}

/**
 * 프레임을 순서대로 push하면 그 프레임에 보낼 op 목록을 돌려준다.
 * ops: { type: 'tile', x, y, width, height, codec } | { type: 'copyRect', dstX, dstY, srcX, srcY, width, height }
 */
export class LosslessTileScheduler {
  constructor({
    tileSize = DEFAULT_TILE_SIZE,
    dwellMs = DEFAULT_DWELL_MS,
    dynamicDirtyRatio = DEFAULT_DYNAMIC_DIRTY_RATIO,
    maxScrollTiles = DEFAULT_MAX_SCROLL_TILES,
  } = {}) {
    this.tileSize = tileSize;
    this.dwellMs = dwellMs;
    this.dynamicDirtyRatio = dynamicDirtyRatio;
    this.maxScrollTiles = maxScrollTiles;
    this.prev = null;
    this.pending = new Map();
    this.mode = 'idle';
    this.lastChangeAt = 0;
    this.patchesSent = 0;
    this.copyRectsSent = 0;
  }

  reset() {
    this.prev = null;
    this.pending.clear();
    this.mode = 'idle';
    this.lastChangeAt = 0;
    this.patchesSent = 0;
    this.copyRectsSent = 0;
  }

  /** 정지 후 패치 대기 중인 블록 수 */
  get pendingCount() {
    return this.pending.size;
  }

  push(frame, nowMs = 0) {
    const next = normalizeFrame(frame);
    const now = Number.isFinite(nowMs) ? nowMs : 0;

    // 첫 프레임(또는 해상도 변경) → 전체 타일 1회
    if (!this.prev || this.prev.width !== next.width || this.prev.height !== next.height) {
      const ops = tileBlocks(next.width, next.height, this.tileSize).map((block) => tileOp(block));
      this.prev = { width: next.width, height: next.height, data: next.data };
      this.pending.clear();
      this.mode = 'dynamic';
      this.lastChangeAt = now;
      return { mode: 'dynamic', reason: 'keyframe', ops, dirtyRatio: 1, idleMs: 0, scroll: null };
    }

    const prevFrame = this.prev;
    const dirty = dirtyBlocks(prevFrame, next, this.tileSize);
    const ratio = dirtyAreaRatio(dirty, next.width, next.height);

    // 변화 없음 → dwell이 지났으면 누적된 변경 블록을 무손실 타일로 1회 패치
    if (dirty.length === 0) {
      const idleMs = now - this.lastChangeAt;
      if (this.pending.size > 0 && idleMs >= this.dwellMs) {
        const ops = [...this.pending.values()].map((block) => tileOp(block));
        const patched = this.pending.size;
        this.pending.clear();
        this.mode = 'lossless';
        this.patchesSent += patched;
        return { mode: 'lossless', reason: 'dwell', ops, dirtyRatio: 0, idleMs, scroll: null };
      }
      return { mode: this.mode, reason: 'idle-wait', ops: [], dirtyRatio: 0, idleMs, scroll: null };
    }

    this.lastChangeAt = now;
    this.prev = { width: next.width, height: next.height, data: next.data };

    // 세로 스크롤 → CopyRect + 노출 띠만 타일.
    // 스크롤은 모든 타일의 내용을 옮기므로 dirty 비율 게이트보다 먼저 판단한다.
    const scroll = detectVerticalScroll(prevFrame, next, this.tileSize, this.maxScrollTiles);
    if (scroll) {
      const plan = scrollPlan(scroll, next.width, next.height);
      const exposedBlocks = plan ? exposedOf(plan, next.width, next.height, this.tileSize) : [];
      if (plan && scrollPlausible(dirty, exposedBlocks, scroll, next.height, this.tileSize)) {
        this.pending.clear();
        for (const block of exposedBlocks) this.pending.set(blockKey(block), block);
        this.mode = 'copyrect';
        this.copyRectsSent += 1;
        return {
          mode: 'copyrect',
          reason: 'scroll',
          ops: [{ type: 'copyRect', ...plan.copyRect }, ...exposedBlocks.map((block) => tileOp(block))],
          dirtyRatio: ratio,
          idleMs: 0,
          scroll,
        };
      }
    }

    // 큰 변화 → 영상 스트림이 담당. 정지 후 보정을 위해 변경 블록은 기억해 둔다.
    if (ratio > this.dynamicDirtyRatio) {
      for (const block of dirty) this.pending.set(blockKey(block), block);
      this.mode = 'dynamic';
      return { mode: 'dynamic', reason: 'dirty-ratio', ops: [], dirtyRatio: ratio, idleMs: 0, scroll: null };
    }

    // 작은 변화 → dwell 대기 후 무손실 패치
    for (const block of dirty) this.pending.set(blockKey(block), block);
    this.mode = 'pending';
    return { mode: 'pending', reason: 'dwell-wait', ops: [], dirtyRatio: ratio, idleMs: 0, scroll: null };
  }
}
