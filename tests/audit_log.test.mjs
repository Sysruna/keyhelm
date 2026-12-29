import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  AuditLog,
  LocalWormStore,
  AUDIT_EVENT,
  sanitizeAuditData,
  createRecordingManifest,
  recordingPath,
  HISTORY_PATH_TEMPLATE,
  otelSpanAttributes,
} from '../src/server/audit_log.mjs';

const T0 = 4_000_000;

test('append builds a sha256 hash chain and verify recomputes every link', () => {
  const log = new AuditLog({ clock: () => T0 });
  const a = log.append({ trace_id: 'tr-1', actor: 'agent-1', mcp_method: 'tools/call', mcp_name: 'remote_connect', event: AUDIT_EVENT.REQUEST_RECEIVED, data: { node_id: 'n1' } });
  const b = log.append({ trace_id: 'tr-1', actor: 'agent-1', mcp_method: 'tools/call', mcp_name: 'remote_click', event: AUDIT_EVENT.TOOL_EXECUTED, data: { generation_id: 2 } });
  assert.equal(a.seq, 1);
  assert.equal(a.prev_hash, '0'.repeat(64));
  assert.equal(b.prev_hash, a.hash);
  assert.equal(b.seq, 2);
  assert.match(a.hash, /^[0-9a-f]{64}$/);
  const v = log.verify();
  assert.equal(v.ok, true);
  assert.equal(v.count, 2);
  assert.equal(v.head_hash, b.hash);
  assert.equal(log.size, 2);
});

test('committed entries are frozen and cannot be edited in place', () => {
  const log = new AuditLog({ clock: () => T0 });
  const e = log.append({ event: AUDIT_EVENT.REQUEST_RECEIVED, data: { nested: { a: 1 } } });
  assert.equal(Object.isFrozen(e), true);
  assert.equal(Object.isFrozen(e.data), true);
  assert.throws(() => { e.event = 'tampered'; });
  assert.throws(() => { e.data.nested.a = 2; });
});

test('verify detects a tampered entry or forged chain', () => {
  const log = new AuditLog({ clock: () => T0 });
  log.append({ trace_id: 't', event: AUDIT_EVENT.REQUEST_RECEIVED });
  const second = log.append({ trace_id: 't', event: AUDIT_EVENT.TOOL_EXECUTED });
  log.entries[0] = Object.freeze({ ...log.entries[0], event: 'edited' });
  const tampered = log.verify();
  assert.equal(tampered.ok, false);
  assert.equal(tampered.broken_at, 1);
  assert.ok(['hash_mismatch', 'prev_hash_mismatch'].includes(tampered.reason));

  const fresh = new AuditLog({ clock: () => T0 });
  fresh.append({ event: 'a' });
  fresh.append({ event: 'b' });
  // 중간 항목을 빼면 prev_hash 불일치로 탐지된다.
  fresh.entries.splice(0, 1);
  const gap = fresh.verify();
  assert.equal(gap.ok, false);
  assert.equal(gap.reason, 'prev_hash_mismatch');
  assert.equal(second.seq, 2);
});

test('trace() groups the full decision pipeline by trace_id and query filters events', () => {
  const log = new AuditLog({ clock: () => T0 });
  log.append({ trace_id: 'tr-a', event: AUDIT_EVENT.REQUEST_RECEIVED, mcp_name: 'reset', actor: 'agent-1' });
  log.append({ trace_id: 'tr-a', event: AUDIT_EVENT.STAGE3_APPROVAL_REQUIRED, mcp_name: 'reset', actor: 'agent-1' });
  log.append({ trace_id: 'tr-a', event: AUDIT_EVENT.STAGE3_APPROVED, mcp_name: 'reset', actor: 'agent-1' });
  log.append({ trace_id: 'tr-a', event: AUDIT_EVENT.TOOL_EXECUTED, mcp_name: 'reset', actor: 'agent-1' });
  log.append({ trace_id: 'tr-b', event: AUDIT_EVENT.REQUEST_RECEIVED, mcp_name: 'click', actor: 'agent-2' });

  const tl = log.trace('tr-a');
  assert.equal(tl.length, 4);
  assert.deepEqual(tl.map((e) => e.event), [
    'request.received', 'stage3.approval_required', 'stage3.approved', 'tool.executed',
  ]);
  assert.equal(log.query({ event: AUDIT_EVENT.TOOL_EXECUTED }).length, 1);
  assert.equal(log.query({ actor: 'agent-2' }).length, 1);
  assert.equal(log.query({ trace_id: 'tr-a', since_seq: 2 }).length, 2);
});

test('secret-looking fields are masked before they reach the audit log', () => {
  const clean = sanitizeAuditData({ user: 'master', password: 'p@ss', nested: { api_key: 'k', token: 't', note: 'ok' } });
  assert.equal(clean.user, 'master');
  assert.equal(clean.password, '***');
  assert.equal(clean.nested.api_key, '***');
  assert.equal(clean.nested.token, '***');
  assert.equal(clean.nested.note, 'ok');
  const log = new AuditLog({ clock: () => T0 });
  const e = log.append({ event: 'x', data: { secret: 'never stored' } });
  assert.equal(e.data.secret, '***');
  assert.equal(JSON.stringify(e).includes('never stored'), false);
});

test('file sink appends JSONL and a reloaded log continues the same chain', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akvm-audit-'));
  const file = path.join(dir, 'audit.jsonl');
  const log = new AuditLog({ filePath: file, clock: () => T0 });
  log.append({ trace_id: 'tr-f', event: AUDIT_EVENT.REQUEST_RECEIVED, data: { n: 1 } });
  log.append({ trace_id: 'tr-f', event: AUDIT_EVENT.TOOL_EXECUTED, data: { n: 2 } });
  const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);

  const reloaded = new AuditLog({ filePath: file, clock: () => T0 + 1 });
  assert.equal(reloaded.size, 2);
  assert.equal(reloaded.verify().ok, true);
  const next = reloaded.append({ trace_id: 'tr-f', event: AUDIT_EVENT.TOOL_FAILED });
  assert.equal(next.seq, 3);
  assert.equal(next.prev_hash, log.entries[1].hash);
  assert.equal(reloaded.verify().ok, true);
  const all = (await fs.readFile(file, 'utf8')).trim().split('\n');
  assert.equal(all.length, 3);
});

test('LocalWormStore enforces Compliance Mode immutability until retention expires', () => {
  const worm = new LocalWormStore({ clock: () => T0 });
  const put = worm.putObject('audit/2026/12/session-1.jsonl', 'immutable-bytes', { retainUntil: T0 + 3600_000, trace_id: 'tr-1' });
  assert.equal(put.ok, true);
  assert.equal(put.mode, 'COMPLIANCE');
  assert.match(put.sha256, /^[0-9a-f]{64}$/);
  assert.equal(worm.getObject('audit/2026/12/session-1.jsonl').body.toString(), 'immutable-bytes');

  const overwrite = worm.putObject('audit/2026/12/session-1.jsonl', 'new');
  assert.equal(overwrite.ok, false);
  assert.equal(overwrite.error, 'object_locked');

  const early = worm.deleteObject('audit/2026/12/session-1.jsonl', { now: T0 + 3599_999, rootAdmin: true });
  assert.equal(early.ok, false);
  assert.equal(early.error, 'object_locked');
  assert.equal(early.root_admin_denied, true);

  const late = worm.deleteObject('audit/2026/12/session-1.jsonl', { now: T0 + 3600_000, rootAdmin: true });
  assert.equal(late.ok, true);
  assert.equal(worm.objects.size, 0);
  assert.equal(worm.deleteObject('missing').error, 'object_not_found');
});

test('recording manifest follows HISTORY_PATH/{HISTORY_UUID} and is always-on', () => {
  assert.equal(HISTORY_PATH_TEMPLATE, 'HISTORY_PATH/{HISTORY_UUID}');
  assert.equal(recordingPath('HISTORY_PATH/', 'abc-123'), 'HISTORY_PATH/abc-123');
  const m = createRecordingManifest({ history_uuid: 'abc-123', node_id: 'srv-1', actor: 'agent-1', started_at: T0, trace_id: 'tr-1' });
  assert.equal(m.ok, true);
  assert.equal(m.manifest.path, 'HISTORY_PATH/abc-123');
  assert.equal(m.manifest.always_on, true);
  assert.equal(m.manifest.codec, 'guacenc');
  assert.deepEqual(m.manifest.tools, { keylog: 'guaclog', encoder: 'guacenc' });
  assert.equal(createRecordingManifest({}).ok, false);
});

test('otelSpanAttributes maps a trace across human, agent, MCP and approval fields', () => {
  const attrs = otelSpanAttributes({
    trace_id: 'tr-1', human_sub: 'human:master', agent_spiffe_id: 'spiffe://keyhelm.local/agent/a1',
    mcp_method: 'tools/call', mcp_name: 'remote_click', target_env: 'dev', node_id: 'n1', approval_id: 'apr_x',
  });
  assert.equal(attrs['trace.id'], 'tr-1');
  assert.equal(attrs['enduser.id'], 'human:master');
  assert.equal(attrs['mcp.method'], 'tools/call');
  assert.equal(attrs['mcp.name'], 'remote_click');
  assert.equal(attrs['target.env'], 'dev');
  assert.equal(attrs['security.agent.spiffe_id'], 'spiffe://keyhelm.local/agent/a1');
  assert.equal(attrs['keyhelm.approval_id'], 'apr_x');
});
