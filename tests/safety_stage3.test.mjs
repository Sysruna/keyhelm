import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ApprovalGate,
  APPROVAL_TOOL,
  classifyDestructive,
  expectedPhrase,
  peekRequestState,
  canonicalJson,
  paramsHash,
} from '../src/server/mrtr_approval.mjs';
import { safeWriteFile, previewDiff, previewWrite, restoreBackup } from '../src/server/safe_write.mjs';

const T0 = 3_000_000;

function gate(ttlMs = 120_000) {
  return new ApprovalGate({ secret: Buffer.alloc(32, 7), ttlMs, clock: () => T0 });
}

function approvalFor(g, { tool = APPROVAL_TOOL.POWER_ACTION, target = 'srv-01', params = { action: 'reset_hard' }, actor = 'agent-1', now = T0 } = {}) {
  const res = g.evaluate({ tool, target, params, actor, now });
  const peek = peekRequestState(res.request_state);
  return { res, peek };
}

test('non-destructive requests pass straight through', () => {
  const g = gate();
  assert.equal(g.evaluate({ tool: APPROVAL_TOOL.POWER_ACTION, target: 'n1', params: { action: 'reset' } }).status, 'allow');
  assert.equal(g.evaluate({ tool: APPROVAL_TOOL.MOUNT_VIRTUAL_MEDIA, target: 'n1', params: { action: 'insert' } }).status, 'allow');
  assert.equal(classifyDestructive(APPROVAL_TOOL.POWER_ACTION, 'n1', { action: 'on' }), null);
});

test('destructive requests return InputRequiredResult with signed request_state and no phrase leaked', () => {
  const g = gate();
  const { res, peek } = approvalFor(g);
  assert.equal(res.status, 'input_required');
  assert.equal(res.result_type, 'InputRequiredResult');
  assert.equal(res.approval_required, true);
  assert.equal(res.tool, 'PowerAction');
  assert.equal(res.target, 'srv-01');
  assert.ok(res.request_state.includes('.'));
  assert.equal(res.confirm_phrase, undefined, 'phrase is shown by the approval UI, not handed to the caller');
  assert.equal(res.requestState, undefined);
  assert.equal(peek.verb, 'RESET');
  assert.equal(peek.target, 'srv-01');
  assert.equal(peek.confirm_phrase, expectedPhrase(peek));
  assert.match(peek.confirm_phrase, /^RESET srv-01 #[0-9a-f]{4}$/);
  assert.equal(res.expires_at, T0 + 120_000);
  assert.equal(peek.params_hash, paramsHash({ action: 'reset_hard' }));
});

test('approval succeeds only with the exact confirm_phrase and a human approver', () => {
  const g = gate();
  const { res, peek } = approvalFor(g);
  const denied = g.verify({
    request_state: res.request_state,
    confirm_phrase: 'RESET srv-01 #0000',
    approver: 'human:master',
    tool: APPROVAL_TOOL.POWER_ACTION,
    target: 'srv-01',
    params: { action: 'reset_hard' },
    now: T0 + 100,
  });
  assert.equal(denied.status, 'error');
  assert.equal(denied.error, 'CONFIRM_PHRASE_MISMATCH');

  const ok = g.verify({
    request_state: res.request_state,
    confirm_phrase: peek.confirm_phrase,
    approver: 'human:master',
    tool: APPROVAL_TOOL.POWER_ACTION,
    target: 'srv-01',
    params: { action: 'reset_hard' },
    now: T0 + 100,
  });
  assert.equal(ok.status, 'approved');
  assert.equal(ok.approver, 'human:master');
  assert.equal(ok.tool, 'PowerAction');
  assert.match(ok.approval_id, /^apr_/);
});

test('an approval is single-use and cannot be replayed', () => {
  const g = gate();
  const { res, peek } = approvalFor(g);
  const args = { request_state: res.request_state, confirm_phrase: peek.confirm_phrase, approver: 'human:master', params: { action: 'reset_hard' }, now: T0 + 1 };
  assert.equal(g.verify(args).status, 'approved');
  const replay = g.verify(args);
  assert.equal(replay.status, 'error');
  assert.equal(replay.error, 'APPROVAL_REPLAYED');
});

test('expired or tampered request_state is rejected', () => {
  const g = gate(1000);
  const { res, peek } = approvalFor(g);
  const expired = g.verify({ request_state: res.request_state, confirm_phrase: peek.confirm_phrase, approver: 'human:master', params: { action: 'reset_hard' }, now: T0 + 1001 });
  assert.equal(expired.error, 'REQUEST_STATE_EXPIRED');

  const tampered = res.request_state.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  const bad = g.verify({ request_state: tampered, confirm_phrase: peek.confirm_phrase, approver: 'human:master', params: { action: 'reset_hard' }, now: T0 + 1 });
  assert.equal(bad.error, 'REQUEST_STATE_INVALID');
});

test('approval is bound to the original tool, target and params', () => {
  const g = gate();
  const { res, peek } = approvalFor(g);
  const otherTarget = g.verify({ request_state: res.request_state, confirm_phrase: peek.confirm_phrase, approver: 'human:master', target: 'srv-02', params: { action: 'reset_hard' }, now: T0 + 1 });
  assert.equal(otherTarget.error, 'REQUEST_STATE_INVALID');
  const otherParams = g.verify({ request_state: res.request_state, confirm_phrase: peek.confirm_phrase, approver: 'human:master', params: { action: 'off_hard' }, now: T0 + 1 });
  assert.equal(otherParams.error, 'REQUEST_STATE_INVALID');
  const otherTool = g.verify({ request_state: res.request_state, confirm_phrase: peek.confirm_phrase, approver: 'human:master', tool: 'MountVirtualMedia', params: { action: 'reset_hard' }, now: T0 + 1 });
  assert.equal(otherTool.error, 'REQUEST_STATE_INVALID');
});

test('self approval by the requesting agent and missing approver are denied', () => {
  const g = gate();
  const { res, peek } = approvalFor(g, { actor: 'agent-1' });
  const self = g.verify({ request_state: res.request_state, confirm_phrase: peek.confirm_phrase, approver: 'agent-1', params: { action: 'reset_hard' }, now: T0 + 1 });
  assert.equal(self.error, 'APPROVAL_REQUIRED');
  assert.equal(self.detail, 'self_approval_denied');
  const none = g.verify({ request_state: res.request_state, confirm_phrase: peek.confirm_phrase, approver: '', params: { action: 'reset_hard' }, now: T0 + 1 });
  assert.equal(none.error, 'APPROVAL_REQUIRED');
});

test('virtual media delete/eject and config overwrite require approval too', () => {
  const g = gate(120_000);
  const media = g.evaluate({ tool: APPROVAL_TOOL.MOUNT_VIRTUAL_MEDIA, target: 'iso-1', params: { action: 'delete', media_id: 'iso-1' } });
  assert.equal(media.status, 'input_required');
  assert.match(peekRequestState(media.request_state).confirm_phrase, /^DELETE-MEDIA iso-1 #/);
  const cfg = g.evaluate({ tool: APPROVAL_TOOL.CONFIG_WRITE, params: { path: '/etc/kvmd/override.yaml', content: 'x' } });
  assert.equal(cfg.status, 'input_required');
  assert.equal(cfg.target, '/etc/kvmd/override.yaml');
});

test('canonicalJson is stable regardless of key order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }), canonicalJson({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }));
});

test('previewDiff reports additions and deletions without touching disk', () => {
  const diff = previewDiff('line1\nline2\nline3', 'line1\nline2 changed\nline3\nline4');
  assert.equal(diff.identical, false);
  assert.equal(diff.additions, 2);
  assert.equal(diff.deletions, 1);
  assert.ok(diff.hunks.some((h) => h.op === '+' && h.line === 'line4'));
  assert.equal(previewDiff('same', 'same').identical, true);
});

test('safeWriteFile creates a backup, writes content, validates and marks the file read-only', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akvm-safe-'));
  const file = path.join(dir, 'override.yaml');
  await fs.writeFile(file, 'old: true\n');

  let seen = null;
  const res = await safeWriteFile({
    path: file,
    content: 'new: true\n',
    now: Date.UTC(2026, 11, 21, 8, 30, 0),
    validate: async ({ path: p, content }) => { seen = { p, content }; return { ok: true }; },
  });
  assert.equal(res.ok, true);
  assert.equal(res.backup, `${file}.bak-20261221-083000`);
  assert.equal(await fs.readFile(file, 'utf8'), 'new: true\n');
  assert.equal(await fs.readFile(res.backup, 'utf8'), 'old: true\n');
  assert.equal(seen.p, file);
  assert.equal(res.read_only, true);
  const mode = (await fs.stat(file)).mode & 0o777;
  assert.equal(mode, 0o444);
  assert.equal(res.diff.additions, 1);
  assert.equal(res.diff.deletions, 1);
});

test('safeWriteFile rolls back to the backup when validation fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akvm-safe-'));
  const file = path.join(dir, 'kvmd.conf');
  await fs.writeFile(file, 'good syntax\n');
  const res = await safeWriteFile({
    path: file,
    content: 'broken {{{',
    now: T0,
    validate: async () => ({ ok: false, detail: 'syntax error at line 1' }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'VALIDATION_FAILED');
  assert.equal(res.rolled_back, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'good syntax\n');
  assert.ok(res.backup && await fs.readFile(res.backup, 'utf8') === 'good syntax\n');
});

test('safeWriteFile rolls back when the validator throws and removes a newly created file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akvm-safe-'));
  const file = path.join(dir, 'new.conf');
  const res = await safeWriteFile({ path: file, content: 'abc', validate: () => { throw new Error('boom'); } });
  assert.equal(res.ok, false);
  assert.equal(res.rolled_back, true);
  await assert.rejects(fs.access(file));

  const newFile = path.join(dir, 'ok.conf');
  const ok = await safeWriteFile({ path: newFile, content: 'works', validate: () => true });
  assert.equal(ok.ok, true);
  assert.equal(ok.backup, null);
  assert.equal(await fs.readFile(newFile, 'utf8'), 'works');
});

test('safeWriteFile is a no-op when content is identical, and restoreBackup brings back the old file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akvm-safe-'));
  const file = path.join(dir, 'same.conf');
  await fs.writeFile(file, 'same\n');
  const same = await safeWriteFile({ path: file, content: 'same\n' });
  assert.equal(same.ok, true);
  assert.equal(same.unchanged, true);
  assert.equal(same.backup, undefined);

  const changed = await safeWriteFile({ path: file, content: 'changed\n', now: T0, readOnly: false });
  assert.equal(changed.ok, true);
  const restored = await restoreBackup(changed.backup, file);
  assert.equal(restored.ok, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'same\n');

  const preview = await previewWrite({ path: file, content: 'again\n' });
  assert.equal(preview.exists, true);
  assert.equal(preview.additions, 1);
  assert.equal(preview.deletions, 1);
});
