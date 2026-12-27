import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { terminalInput } from '../src/runner.js';

const anchor = process.env.DSH_INSTALL_DIR;
const unavailable = !anchor || process.platform !== 'linux';

test('DSH native PTY: Bash accepts single and multi-line input in the intended directory', {
  skip: unavailable && 'Requires a Linux DSH installation with DSH_INSTALL_DIR', timeout: 12000,
}, async () => {
  const load = createRequire(join(anchor, 'package.json'));
  assert.equal(load('./package.json').name, '@deepseek-ai/dsh');
  const { Context } = load('@deepseek-ai/cordis');
  const { LocalSubprocessRuntime } = load('@deepseek-ai/dsh-subprocess-local');
  const ctx = new Context();
  const root = await realpath(tmpdir());
  const cwd = await mkdtemp(join(root, 'dcr-pty-'));
  const fiber = ctx.plugin(LocalSubprocessRuntime);
  let terminal;
  try {
    await fiber;
    const signal = AbortSignal.timeout(7000);
    const path = await ctx.subprocess.resolveExecutable('bash', undefined, signal);
    terminal = await ctx.subprocess.spawnTerminal({
      argv: [path, '--noprofile', '--norc', '-i'], env: { HISTFILE: '/dev/null', PS1: 'dcr> ' },
      cwd, signal, shellActivity: true, terminalType: 'xterm-256color', cols: 120, rows: 24, graceMs: 500,
    });
    let output = '';
    terminal.output.setEncoding('utf8').on('data', chunk => { output += chunk; });
    const input = text => terminalInput(text, path, { maxInputBytes: 65536 });
    await terminal.write(input('pwd'));
    await terminal.write(input(`greeting='你好!'\nprintf 'DSH:%s\\n' "$greeting"\ncat <<'END'\nunchanged $greeting\nEND`));
    await terminal.write(input('exit'));
    const expired = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const result = await Promise.race([terminal.done, expired]);
    assert.equal(result.exitCode, 0);
    assert.ok(output.includes(cwd));
    assert.equal(output.split('DSH:你好!').length, 2);
    assert.match(output, /DSH:你好!\r?\nunchanged \$greeting\r?\n/);
  } finally {
    try { await terminal?.terminate(); } finally {
      await fiber.dispose();
      assert.equal(dirname(cwd), root);
      assert.match(basename(cwd), /^dcr-pty-/);
      assert.equal(await realpath(cwd), cwd);
      await rmdir(cwd);
    }
  }
});
