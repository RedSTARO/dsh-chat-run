import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Script } from 'node:vm';
import { runLabels } from '../src/view.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));

test('both action labels disclose immediate execution outside the sandbox; feedback only confirms dispatch', () => {
  for (const lang of ['zh', 'en']) {
    const { ui } = JSON.parse(readFileSync(new URL(`../locale/${lang}.json`, import.meta.url)));
    for (const action of [ui.selection, ui.block]) {
      assert.match(action, /立即|immediately/);
      assert.match(action, /不受 Agent 沙箱限制|outside the agent sandbox/);
    }
    assert.match(ui.sent, /已发送到终端|sent to the terminal/);
    assert.notEqual(ui.sent, ui.starting);
  }
});

test('a sticky action retains the failure and permission warning until the next submission', () => {
  const { ui } = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url)));
  for (const label of [ui.block, ui.selection]) {
    const failure = runLabels(label, '', ui.checkTerminal, 'error-1');
    assert.ok(failure.title.includes(ui.checkTerminal));
    assert.ok(failure.title.includes(label));
    assert.equal(failure['aria-label'], label);
    assert.equal(failure['aria-describedby'], 'error-1');
    const pending = runLabels(label, ui.starting, null, 'error-1');
    assert.equal(pending.title, ui.starting);
    assert.equal(pending['aria-describedby'], undefined);
  }
});

test('registers DSH chat contributions without allocating or writing to a terminal', () => {
  let module;
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  new Script(source).runInNewContext({ window: { __ModuleLoader__: { load(item) { module = item; } } } });
  assert.equal(module.id, manifest.name);
  const plugin = module.factory(id => { assert.equal(id, 'react'); return {}; });
  const slots = new Set();
  plugin.apply({
    effect: setup => setup(), locale: { register: () => () => {} },
    slots: { inject: name => slots.add(name) },
  });
  assert.deepEqual([...slots].sort(), ['conversation.chat.markdown.fence', 'conversation.chat.selection-actions', 'shell.overlay']);
});

test('installed DSH exposes the chat and terminal contracts used by this package', {
  skip: !process.env.DSH_INSTALL_DIR && 'Set DSH_INSTALL_DIR to the CLI package directory',
}, () => {
  const fromCli = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const boot = fromCli('@deepseek-ai/dsh-app-boot');
  assert.equal(boot.evaluatePluginCompatibility(manifest), undefined);
  assert.equal(manifest.engines?.dsh, undefined);
  assert.equal(boot.evaluatePluginCompatibility(manifest, {}, '99.0.0-alpha.1'), undefined);
  const source = (pkg, file) => readFileSync(join(dirname(fromCli.resolve(`@deepseek-ai/dsh-${pkg}/package.json`)), 'src/client', file), 'utf8');
  assert.match(source('client-ui-chat', 'contract/slots.ts'), /'conversation\.chat\.markdown\.fence':/);
  assert.match(source('message-quotes', 'QuoteSelection.tsx'), /'conversation\.chat\.selection-actions':/);
  assert.match(source('client-ui-sidebar-right', 'service.ts'), /\bopenTabIn\b/);
  assert.match(source('api-terminal-controller', 'index.ts'), /\blaunchShells\(/);
  assert.match(source('api-terminal-controller', 'model.ts'), /write\(data: string, typed: boolean/);
});
