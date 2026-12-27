import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { apply } from '../index.js';

test('owner-only activity check exposes no terminal content or write method', async () => {
  let route;
  let state = 'idle';
  const terminal = { id: 'T', origin: 'user', control: 'user', state: 'running' };
  const host = {
    agents: { get: id => id === 'S' ? { id } : undefined },
    terminalController: {
      list: id => id === 'S' ? [terminal] : [],
      inspectActivity: async (agent, id) => agent.id === 'S' && id === terminal.id ? state : 'unknown',
    },
    webServer: { register(value) { route = value; return () => { route = null; }; } },
  };
  let dispose;
  if (process.env.DSH_INSTALL_DIR) {
    const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
    const { Context } = load('@deepseek-ai/cordis');
    const ctx = new Context();
    for (const [name, value] of Object.entries(host)) ctx.provide(name, value);
    const fiber = ctx.plugin({ apply });
    await fiber;
    dispose = () => fiber.dispose();
  } else {
    apply({ inject: (_, install) => install({ ...host, effect: setup => { dispose = setup(); } }) });
  }
  try {
    assert.equal(route.auth, 'required');
    assert.equal(route.path, '/api/local-chat-run/idle');
    assert.equal(route.handler, undefined);
    const request = (kind, session = 'S', id = 'T') => route.resource(new Request('http://localhost/', {
      headers: { 'X-DSH-Chat-Session': session, 'X-DSH-Chat-Terminal': id },
    }), kind && { principal: { kind } });
    assert.equal((await request()).status, 403);
    assert.equal((await request('viewer')).status, 403);
    assert.equal((await request('owner', 'S', 'bad id')).status, 400);
    assert.deepEqual(await (await request('owner', 'other')).json(), { idle: false });
    for (state of ['idle', 'busy', 'unknown']) {
      const response = await request('owner');
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.deepEqual(await response.json(), { idle: state === 'idle' });
    }
    state = 'idle';
    terminal.origin = 'agent';
    assert.deepEqual(await (await request('owner')).json(), { idle: false });
  } finally { await dispose(); }
  assert.equal(route, null);
});
