import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TILE_CODEC,
  clampCopyRect,
  encodeCopyRect,
  encodeLosslessTile,
  decodeTilePayload,
} from '../src/protocol/tile.mjs';
import {
  LosslessTileScheduler,
  dirtyBlocks,
  detectVerticalScroll,
  scrollPlausible,
  scrollPlan,
  tileBlocks,
} from '../src/server/tile_scheduler.mjs';

const WIDTH = 128;

function makeFrame(height, paintRow = (y) => (Math.imul(y + 1, 2654435761) >>> 13) & 0xff) {
  const width = WIDTH;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const value = paintRow(y) & 0xff;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

function copyInto(target, source, srcY, dstY, height) {
  const rowBytes = WIDTH * 4;
  target.data.set(
    source.data.subarray(srcY * rowBytes, (srcY + height) * rowBytes),
    dstY * rowBytes,
  );
}

function fillBlock(frame, { x, y, width, height }, value) {
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const i = ((y + row) * frame.width + (x + col)) * 4;
      frame.data[i] = value;
      frame.data[i + 1] = value;
      frame.data[i + 2] = value;
      frame.data[i + 3] = 255;
    }
  }
}

test('CopyRect 타일 페이로드가 16바이트로 인코딩·디코딩된다', () => {
  const payload = encodeCopyRect({ dstX: 0, dstY: 0, srcX: 0, srcY: 64, width: 128, height: 64 });
  assert.equal(payload.byteLength, 16);
  const decoded = decodeTilePayload(payload);
  assert.equal(decoded.codec, TILE_CODEC.COPY_RECT);
  assert.deepEqual(
    {
      dstX: decoded.dstX,
      dstY: decoded.dstY,
      srcX: decoded.srcX,
      srcY: decoded.srcY,
      width: decoded.width,
      height: decoded.height,
    },
    { dstX: 0, dstY: 0, srcX: 0, srcY: 64, width: 128, height: 64 },
  );
});

test('무손실 타일 헤더는 좌표·코덱·길이를 보존한다', () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const payload = encodeLosslessTile({ x: 64, y: 32, codec: TILE_CODEC.WEBP, data: bytes });
  const decoded = decodeTilePayload(payload);
  assert.equal(decoded.codec, TILE_CODEC.WEBP);
  assert.equal(decoded.x, 64);
  assert.equal(decoded.y, 32);
  assert.deepEqual([...decoded.data], [1, 2, 3, 4]);
});

test('clampCopyRect는 캔버스 경계를 넘는 복사를 잘라내고 불가능하면 null이다', () => {
  assert.deepEqual(
    clampCopyRect({ dstX: 100, dstY: 100, srcX: 100, srcY: 100, width: 64, height: 64 }, 128, 128),
    { dstX: 100, dstY: 100, srcX: 100, srcY: 100, width: 28, height: 28 },
  );
  assert.equal(clampCopyRect({ dstX: 128, dstY: 0, srcX: 0, srcY: 0, width: 64, height: 64 }, 128, 128), null);
  assert.equal(clampCopyRect({ dstX: 0, dstY: 0, srcX: 0, srcY: 0, width: 0, height: 64 }, 128, 128), null);
});

test('dirtyBlocks는 변경된 타일만 골라낸다', () => {
  const before = makeFrame(128);
  const after = makeFrame(128);
  fillBlock(after, { x: 0, y: 0, width: 64, height: 64 }, 200);
  const dirty = dirtyBlocks(before, after, 64);
  assert.equal(dirty.length, 1);
  assert.deepEqual(dirty[0], { x: 0, y: 0, width: 64, height: 64 });
  assert.equal(tileBlocks(128, 128, 64).length, 4);
});

test('detectVerticalScroll는 위로 올라간 화면을 dy=+1 타일로 찾는다', () => {
  const height = 512;
  const base = makeFrame(height);
  const scrolled = makeFrame(height);
  copyInto(scrolled, base, 64, 0, height - 64);
  fillBlock(scrolled, { x: 0, y: height - 64, width: WIDTH, height: 64 }, 240);
  const scroll = detectVerticalScroll(base, scrolled, 64, 3);
  assert.ok(scroll, 'scroll must be detected');
  assert.equal(scroll.dir, 1);
  assert.equal(scroll.shiftTiles, 1);
  assert.equal(scroll.shiftPx, 64);
});

test('scrollPlan은 이동 영역과 노출 띠를 나눈다', () => {
  const plan = scrollPlan({ dir: 1, shiftTiles: 1, shiftPx: 64, matchRatio: 1 }, 128, 512);
  assert.deepEqual(plan.copyRect, { dstX: 0, dstY: 0, srcX: 0, srcY: 64, width: 128, height: 448 });
  assert.deepEqual(plan.exposed, { x: 0, y: 448, width: 128, height: 64 });
});

test('scrollPlausible: 노출 띠 타일보다 변경이 많은 진짜 스크롤만 인정한다', () => {
  const scroll = { dir: 1, shiftTiles: 1, shiftPx: 64, matchRatio: 1 };
  const exposed = [{ x: 0, y: 448, width: 128, height: 64 }, { x: 64, y: 448, width: 64, height: 64 }];
  const manyDirty = new Array(16).fill({ x: 0, y: 0, width: 64, height: 64 });
  assert.equal(scrollPlausible(manyDirty, exposed, scroll, 512, 64), true);
  assert.equal(scrollPlausible([{ x: 0, y: 0, width: 64, height: 64 }], exposed, scroll, 512, 64), false);
  assert.equal(scrollPlausible(manyDirty, [], scroll, 512, 64), false);
  assert.equal(scrollPlausible(manyDirty, exposed, { ...scroll, matchRatio: 0.5 }, 512, 64), false);
});

test('스케줄러: 첫 프레임은 전체 타일, 정지 후 dwell이 지나면 변경 블록만 무손실 패치', () => {
  const scheduler = new LosslessTileScheduler({ tileSize: 64, dwellMs: 100 });
  const frame = makeFrame(128);

  const first = scheduler.push(frame, 0);
  assert.equal(first.mode, 'dynamic');
  assert.equal(first.ops.length, 4);

  const changed = makeFrame(128);
  fillBlock(changed, { x: 0, y: 0, width: 64, height: 64 }, 90);
  const during = scheduler.push(changed, 16);
  assert.equal(during.mode, 'pending');
  assert.equal(during.ops.length, 0, '정지 전에는 무손실 패치를 보내지 않는다');
  assert.equal(scheduler.pendingCount, 1);

  const stillWaiting = scheduler.push(changed, 80);
  assert.equal(stillWaiting.ops.length, 0);
  assert.equal(stillWaiting.reason, 'idle-wait');

  const patched = scheduler.push(changed, 130);
  assert.equal(patched.mode, 'lossless');
  assert.equal(patched.ops.length, 1);
  assert.deepEqual(patched.ops[0], { type: 'tile', x: 0, y: 0, width: 64, height: 64, codec: TILE_CODEC.WEBP });

  const later = scheduler.push(changed, 400);
  assert.equal(later.ops.length, 0, '같은 블록을 반복 패치하지 않는다');
});

test('스케줄러: 단색 화면의 작은 변경은 CopyRect로 오인하지 않는다', () => {
  const scheduler = new LosslessTileScheduler({ tileSize: 64, dwellMs: 100 });
  const flat = makeFrame(128, () => 0);
  scheduler.push(flat, 0);
  const changed = makeFrame(128, () => 0);
  fillBlock(changed, { x: 0, y: 0, width: 64, height: 64 }, 90);
  const result = scheduler.push(changed, 16);
  assert.equal(result.mode, 'pending');
  assert.equal(result.ops.length, 0);
});

test('스케줄러: 세로 스크롤은 CopyRect + 노출 띠 타일로 처리한다', () => {
  const height = 512;
  const scheduler = new LosslessTileScheduler({ tileSize: 64, dwellMs: 100 });
  const base = makeFrame(height);
  scheduler.push(base, 0);

  const scrolled = makeFrame(height);
  copyInto(scrolled, base, 64, 0, height - 64);
  fillBlock(scrolled, { x: 0, y: height - 64, width: WIDTH, height: 64 }, 200);
  const result = scheduler.push(scrolled, 16);

  assert.equal(result.mode, 'copyrect');
  const copyOp = result.ops.find((op) => op.type === 'copyRect');
  assert.ok(copyOp, 'copyRect op must be planned');
  assert.deepEqual(copyOp, {
    type: 'copyRect',
    dstX: 0,
    dstY: 0,
    srcX: 0,
    srcY: 64,
    width: 128,
    height: 448,
  });
  const tileOps = result.ops.filter((op) => op.type === 'tile');
  assert.equal(tileOps.length, 2, '노출된 마지막 띠 두 타일만 다시 보낸다');
  assert.ok(tileOps.every((op) => op.y >= height - 64));
});

test('스케줄러: 큰 변화는 동적 모드로 넘기고 정지 후 한 번만 보정한다', () => {
  const scheduler = new LosslessTileScheduler({ tileSize: 64, dwellMs: 100 });
  const base = makeFrame(128);
  scheduler.push(base, 0);

  const busy = makeFrame(128, () => 250);
  const dynamic = scheduler.push(busy, 16);
  assert.equal(dynamic.mode, 'dynamic');
  assert.equal(dynamic.reason, 'dirty-ratio');
  assert.equal(dynamic.ops.length, 0);
  assert.ok(dynamic.dirtyRatio > 0.35);

  const corrected = scheduler.push(busy, 130);
  assert.equal(corrected.mode, 'lossless');
  assert.equal(corrected.ops.length, 4);
});
