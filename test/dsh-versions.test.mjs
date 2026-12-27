import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Script } from 'node:vm';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));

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
  assert.ok(boot.evaluatePluginCompatibility(manifest, {}, '0.4.0-alpha.3'));
  const source = (pkg, file) => readFileSync(join(dirname(fromCli.resolve(`@deepseek-ai/dsh-${pkg}/package.json`)), 'src/client', file), 'utf8');
  assert.match(source('client-ui-chat', 'contract/slots.ts'), /'conversation\.chat\.markdown\.fence':/);
  assert.match(source('message-quotes', 'QuoteSelection.tsx'), /'conversation\.chat\.selection-actions':/);
  assert.match(source('client-ui-sidebar-right', 'service.ts'), /\bopenTabIn\b/);
  assert.match(source('api-terminal-controller', 'index.ts'), /\blaunchShells\(/);
  assert.match(source('api-terminal-controller', 'model.ts'), /write\(data: string, typed: boolean/);
});
