import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ConnectionStore } from '../src/server/vnc_store.mjs';
import { validateSshTarget } from '../src/server/ssh_proxy.mjs';
import { validateRdpTarget } from '../src/server/rdp_proxy.mjs';
import { createBrokerServer } from '../src/server/broker.mjs';
import { extractAssistantActions } from '../src/server/assistant_api.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kh-multi-'));
}

test('ConnectionStore supports vnc, ssh (key+password), and rdp without leaking secrets', () => {
  const dir = tmpDir();
  try {
    const store = new ConnectionStore({ dataDir: dir });

    const s1 = store.create({
      name: 'Ubuntu SSH', protocol: 'ssh', host: '192.0.2.10',
      username: 'operator', authType: 'key', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----',
    });
    assert.equal(s1.ok, true);
    assert.equal(s1.connection.port, 22);
    assert.equal(s1.connection.hasPrivateKey, true);
    assert.equal('privateKey' in s1.connection, false);
    assert.equal(s1.connection.viewOnly, false);

    const r1 = store.create({
      name: 'Win RDP', protocol: 'rdp', host: '198.51.100.20',
      username: 'operator', domain: 'LOCAL', password: 'secret-value', ignoreCert: true,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.connection.port, 3389);
    assert.equal(r1.connection.hasPassword, true);
    assert.equal('password' in r1.connection, false);
    assert.equal(r1.connection.ignoreCert, true);

    const cleared = store.update(s1.connection.id, { clearPrivateKey: true });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.connection.hasPrivateKey, false);

    const bad = store.create({ protocol: 'telnet', host: '10.0.0.1' });
    assert.equal(bad.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SSH and RDP target validators block unsafe hosts and missing usernames', () => {
  assert.equal(validateSshTarget({ host: '-oProxyCommand=id', username: 'a', port: 22 }).ok, false);
  assert.equal(validateSshTarget({ host: '10.0.0.1;id', username: 'a', port: 22 }).ok, false);
  assert.equal(validateSshTarget({ host: '10.0.0.1', username: '', port: 22 }).ok, false);
  assert.equal(validateSshTarget({ host: '192.0.2.10', username: 'operator', port: 22 }).ok, true);
  assert.equal(validateRdpTarget({ host: 'bad host', port: 3389 }).ok, false);
  assert.equal(validateRdpTarget({ host: '198.51.100.20', port: 3389 }).ok, true);
});

test('broker serves /console, /ssh_term.js, and /api/connections/:id/rdp-file without password', async () => {
  const dir = tmpDir();
  const broker = createBrokerServer({ port: 0, host: '127.0.0.1', dataDir: dir });
  try {
    const addr = await broker.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    const consoleRes = await fetch(`${base}/console`);
    assert.equal(consoleRes.status, 200);
    const html = await consoleRes.text();
    assert.match(html, /SSH 터미널/);
    assert.match(html, /RDP 원격 데스크톱/);

    const jsRes = await fetch(`${base}/ssh_term.js`);
    assert.equal(jsRes.status, 200);

    const tileJsRes = await fetch(`${base}/stream_tile.js`);
    assert.equal(tileJsRes.status, 200);
    const tileJs = await tileJsRes.text();
    assert.match(tileJs, /inputmode.*none/);

    const vkbdJsRes = await fetch(`${base}/vkbd_chat.js`);
    assert.equal(vkbdJsRes.status, 200);
    assert.match(await vkbdJsRes.text(), /AbortController/);

    const streamJsRes = await fetch(`${base}/stream.js`);
    assert.equal(streamJsRes.status, 200);
    const streamJs = await streamJsRes.text();
    assert.match(streamJs, /escHtml/);
    assert.match(streamJs, /visibilitychange/);

    const appJsRes = await fetch(`${base}/app.js`);
    assert.equal(appJsRes.status, 200);
    assert.match(await appJsRes.text(), /visibilitychange/);

    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.match(rootHtml, /data-preset="auto"/);
    assert.match(rootHtml, /id="proto-filters"/);
    assert.match(rootHtml, /data-preset="cols"/);
    assert.match(rootHtml, /id="vkbd"/);
    assert.match(rootHtml, /id="vkbd-blur"/);
    assert.match(rootHtml, /id="vkbd-oskbd"/);
    assert.match(rootHtml, /interactive-widget=resizes-content/);
    assert.match(rootHtml, /body\.kbd-open/);
    assert.match(rootHtml, /--media-ar/);
    assert.match(rootHtml, /wall\.is-tiled/);
    assert.equal(rootHtml.includes('maximum-scale=1'), false);
    assert.match(rootHtml, /pinch-zoom/);
    assert.match(rootHtml, /id="mobile-dock"/);
    assert.match(rootHtml, /id="mobile-sheet"/);
    assert.match(rootHtml, /id="mdock-zoom"/);
    assert.match(tileJs, /cycleZoom/);
    assert.match(tileJs, /insertLineBreak/);
    assert.match(tileJs, /IME_SENTINEL/);
    assert.match(streamJs, /cycleZoom/);
    assert.match(streamJs, /insertLineBreak/);
    assert.match(rootHtml, /id="chat-drawer"/);
    assert.match(rootHtml, /id="mobile-tabs"/);

    const created = await fetch(`${base}/api/connections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'My Win PC', protocol: 'rdp', host: '198.51.100.20',
        username: 'operator', password: 'do-not-leak-password',
      }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);

    const rdpRes = await fetch(`${base}/api/connections/${created.connection.id}/rdp-file`);
    assert.equal(rdpRes.status, 200);
    const rdpTxt = await rdpRes.text();
    assert.match(rdpTxt, /full address:s:198\.51\.100\.20/);
    assert.match(rdpTxt, /username:s:operator/);
    assert.equal(rdpTxt.includes('do-not-leak-password'), false);
  } finally {
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assistant API hides raw provider/model and extracts HITL kh-action blocks', async () => {
  const mockLlm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      assert.equal(req.headers.authorization, 'Bearer test-key');
      assert.equal(body.model, 'fast');
      const reply = '디스크를 확인해 보세요.\n```kh-action\n{"action":"type_text","label":"디스크 확인","text":"df -h","enter":true}\n```';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'secret-provider/hidden-model-id', choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const llmPort = mockLlm.address().port;

  const dir = tmpDir();
  const broker = createBrokerServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    llmConfig: { baseUrl: `http://127.0.0.1:${llmPort}`, apiKey: 'test-key', brand: 'Test AI' },
  });
  try {
    const addr = await broker.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    const st = await fetch(`${base}/api/assistant/status`).then((r) => r.json());
    assert.equal(st.ok, true);
    assert.equal(st.enabled, true);
    assert.equal(st.brand, 'Test AI');
    assert.equal(st.modes.length, 4);

    const chat = await fetch(`${base}/api/assistant/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'fast', messages: [{ role: 'user', content: '디스크 확인' }] }),
    }).then((r) => r.json());
    assert.equal(chat.ok, true);
    assert.equal(chat.mode, 'fast');
    assert.equal(JSON.stringify(chat).includes('secret-provider'), false);
    assert.equal(JSON.stringify(chat).includes('hidden-model-id'), false);
    assert.equal(chat.actions.length, 1);
    assert.equal(chat.actions[0].text, 'df -h');
    assert.equal(chat.actions[0].enter, true);

    const parsed = extractAssistantActions('ok\n```kh-action\n{"action":"bad"}\n```');
    assert.equal(parsed.actions.length, 0);
  } finally {
    await broker.close();
    await new Promise((r) => mockLlm.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assistant_api supports runtime KEYHELM_LLM_MODES override without hardcoded brands', async () => {
  const { resolveModes } = await import('../src/server/assistant_api.mjs');
  const prev = process.env.KEYHELM_LLM_MODES;
  try {
    process.env.KEYHELM_LLM_MODES = JSON.stringify([
      { id: 'custom-auto', label: 'Custom Auto', desc: 'env routed' },
      { id: 'invalid id with spaces', label: 'Bad' },
      { id: 'custom-deep', label: 'Custom Deep', temperature: 0.2 },
    ]);
    const modes = resolveModes();
    assert.equal(modes.length, 2);
    assert.equal(modes[0].id, 'custom-auto');
    assert.equal(modes[1].temperature, 0.2);
    delete process.env.KEYHELM_LLM_MODES;
    const def = resolveModes();
    assert.equal(def[0].id, 'default');
  } finally {
    if (prev === undefined) delete process.env.KEYHELM_LLM_MODES;
    else process.env.KEYHELM_LLM_MODES = prev;
  }
});
