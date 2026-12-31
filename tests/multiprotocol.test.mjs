import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConnectionStore } from '../src/server/vnc_store.mjs';
import { validateSshTarget } from '../src/server/ssh_proxy.mjs';
import { validateRdpTarget } from '../src/server/rdp_proxy.mjs';
import { createBrokerServer } from '../src/server/broker.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kh-multi-'));
}

test('ConnectionStore supports vnc, ssh (key+password), and rdp without leaking secrets', () => {
  const dir = tmpDir();
  try {
    const store = new ConnectionStore({ dataDir: dir });

    const s1 = store.create({
      name: 'Ubuntu SSH', protocol: 'ssh', host: '192.168.45.191',
      username: 'asdf', authType: 'key', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----',
    });
    assert.equal(s1.ok, true);
    assert.equal(s1.connection.port, 22);
    assert.equal(s1.connection.hasPrivateKey, true);
    assert.equal('privateKey' in s1.connection, false);
    assert.equal(s1.connection.viewOnly, false);

    const r1 = store.create({
      name: 'Win RDP', protocol: 'rdp', host: '192.168.45.180',
      username: 'j', domain: 'LOCAL', password: 'secret-value', ignoreCert: true,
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
  assert.equal(validateSshTarget({ host: '192.168.45.191', username: 'asdf', port: 22 }).ok, true);
  assert.equal(validateRdpTarget({ host: 'bad host', port: 3389 }).ok, false);
  assert.equal(validateRdpTarget({ host: '192.168.45.180', port: 3389 }).ok, true);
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

    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.match(rootHtml, /data-preset="auto"/);
    assert.match(rootHtml, /id="proto-filters"/);
    assert.match(rootHtml, /data-preset="cols"/);

    const created = await fetch(`${base}/api/connections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'My Win PC', protocol: 'rdp', host: '192.168.45.180',
        username: 'j', password: 'do-not-leak-password',
      }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);

    const rdpRes = await fetch(`${base}/api/connections/${created.connection.id}/rdp-file`);
    assert.equal(rdpRes.status, 200);
    const rdpTxt = await rdpRes.text();
    assert.match(rdpTxt, /full address:s:192\.168\.45\.180/);
    assert.match(rdpTxt, /username:s:j/);
    assert.equal(rdpTxt.includes('do-not-leak-password'), false);
  } finally {
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
