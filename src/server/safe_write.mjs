// 안전 쓰기 패턴 — Diff 미리보기 → 백업(.bak-date) → 기록 → 구문 검증 → 실패 시 자동 롤백 → 읽기 전용 복원 (P6-05)
// 설계서 05 §1.6 "안전 쓰기 패턴(설정 파일 수정)" 공통 유틸.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

function stamp(ms) {
  const d = new Date(Number(ms) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

// 줄 단위 LCS Diff. 쓰기 전에 무엇이 바뀌는지 미리 보여 준다.
export function previewDiff(oldText = '', newText = '') {
  const a = String(oldText ?? '').split('\n');
  const b = String(newText ?? '').split('\n');
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const hunks = [];
  let i = 0;
  let j = 0;
  let additions = 0;
  let deletions = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      hunks.push({ op: ' ', line: a[i] });
      i += 1; j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      hunks.push({ op: '-', line: a[i] });
      deletions += 1;
      i += 1;
    } else {
      hunks.push({ op: '+', line: b[j] });
      additions += 1;
      j += 1;
    }
  }
  while (i < n) { hunks.push({ op: '-', line: a[i] }); deletions += 1; i += 1; }
  while (j < m) { hunks.push({ op: '+', line: b[j] }); additions += 1; j += 1; }
  return { identical: oldText === newText, additions, deletions, hunks };
}

async function exists(filePath) {
  try { await fs.access(filePath); return true; } catch { return false; }
}

// 설정 파일 안전 쓰기.
// 1) diff 미리보기  2) 기존 파일 백업(.bak-YYYYMMDD-HHmmss)  3) 원자적 기록
// 4) validate 콜백(서비스 구문 검증 등)  5) 실패 시 백업 자동 롤백  6) 성공 시 읽기 전용(0444) 복원
export async function safeWriteFile({
  path: filePath,
  content,
  validate = null,
  now = Date.now(),
  backup = true,
  readOnly = true,
  encoding = 'utf8',
  backupSuffix = null,
} = {}) {
  if (!filePath || typeof filePath !== 'string') return { ok: false, error: 'path_required' };
  if (typeof content !== 'string') return { ok: false, error: 'content_must_be_string' };

  const hadOriginal = await exists(filePath);
  const oldText = hadOriginal ? await fs.readFile(filePath, encoding) : '';
  const diff = previewDiff(oldText, content);
  if (diff.identical && hadOriginal) {
    return { ok: true, unchanged: true, path: filePath, diff: { additions: 0, deletions: 0 } };
  }

  const originalStat = hadOriginal ? await fs.stat(filePath) : null;
  const originalMode = originalStat ? (originalStat.mode & 0o777) : 0o644;
  let backupPath = null;

  if (hadOriginal && backup) {
    backupPath = `${filePath}.bak-${backupSuffix || stamp(now)}`;
    await fs.copyFile(filePath, backupPath);
  }

  // 읽기 전용 파일도 임시 파일 교체(rename)로 쓸 수 있게 상위 디렉터리에서 작업한다.
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  await fs.writeFile(tmpPath, content, { encoding, mode: originalMode });
  if (hadOriginal) {
    try { await fs.chmod(filePath, 0o644); } catch { /* ignore */ }
  }
  await fs.rename(tmpPath, filePath);

  let validation = { ok: true, skipped: true };
  if (typeof validate === 'function') {
    try {
      const res = await validate({ path: filePath, content, backupPath });
      if (res === false) validation = { ok: false, detail: 'validator_returned_false' };
      else if (res && typeof res === 'object' && res.ok === false) validation = { ok: false, ...res };
      else validation = { ok: true, detail: res && typeof res === 'object' ? res : undefined };
    } catch (e) {
      validation = { ok: false, detail: e?.message || String(e) };
    }
  }

  if (!validation.ok) {
    // 자동 롤백: 백업이 있으면 복원, 없으면 새로 만든 파일을 지운다.
    if (backupPath && await exists(backupPath)) {
      await fs.copyFile(backupPath, filePath);
      await fs.chmod(filePath, originalMode);
    } else {
      await fs.rm(filePath, { force: true });
    }
    return {
      ok: false,
      error: 'VALIDATION_FAILED',
      rolled_back: true,
      path: filePath,
      backup: backupPath,
      validation,
      diff: { additions: diff.additions, deletions: diff.deletions },
    };
  }

  if (readOnly) {
    try { await fs.chmod(filePath, 0o444); } catch { /* best-effort */ }
  }
  return {
    ok: true,
    path: filePath,
    backup: backupPath,
    diff: { additions: diff.additions, deletions: diff.deletions, hunks: diff.hunks },
    validation,
    mode: readOnly ? '0444' : originalMode.toString(8),
    read_only: Boolean(readOnly),
  };
}

// 백업에서 복원(읽기 전용 파일이면 먼저 쓰기 가능하게).
export async function restoreBackup(backupPath, filePath) {
  if (!backupPath || !(await exists(backupPath))) return { ok: false, error: 'backup_not_found' };
  try { await fs.chmod(filePath, 0o644); } catch { /* new file */ }
  await fs.copyFile(backupPath, filePath);
  return { ok: true, restored: filePath, from: backupPath };
}

// 미리보기만 — 파일 시스템을 건드리지 않는다.
export async function previewWrite({ path: filePath, content, encoding = 'utf8' }) {
  const had = await exists(filePath);
  const oldText = had ? await fs.readFile(filePath, encoding) : '';
  const diff = previewDiff(oldText, content);
  return {
    path: filePath,
    exists: had,
    identical: diff.identical,
    additions: diff.additions,
    deletions: diff.deletions,
    hunks: diff.hunks,
  };
}
