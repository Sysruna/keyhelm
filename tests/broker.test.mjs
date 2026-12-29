import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrokerServer } from '../src/server/broker.mjs';

test('broker health and node capability registration', async () => {
  const broker = createBrokerServer({ port: 0 });
  const addr = await broker.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const reg = await fetch(`${base}/api/nodes/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        node_id: 'node-pikvm-01',
        adapter_family: 'external_bridge',
        capabilities: { max_fps: 60, physical_modes: ['live_pass', 'air_work'] },
      }),
    });
    assert.equal(reg.status, 200);
    const list = await fetch(`${base}/api/nodes`).then((r) => r.json());
    assert.equal(list.nodes.length, 1);
    assert.equal(list.nodes[0].node_id, 'node-pikvm-01');
  } finally {
    await broker.close();
  }
});
