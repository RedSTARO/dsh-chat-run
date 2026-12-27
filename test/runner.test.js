import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseShell, discover, languages, RunError, runInTerminal, snippet, terminalInput } from '../src/runner.js';

const shell = { path: '/bin/bash', name: 'bash' };
const environment = { cwd: '/project', maxInputBytes: 65536 };
const target = { shell, environment };
const errorKey = key => error => error instanceof RunError && error.message === key;

test('only settled shell fences are eligible; preserve code and normalize CRLF', () => {
  for (const lang of ['bash', 'shell', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd']) {
    assert.ok(languages.includes(lang));
    assert.equal(snippet(lang, 'pwd', true), null);
    assert.equal(snippet(lang, ' \r\n'), null);
    assert.equal(snippet(lang, '  pwd\r\n  echo "hello world"').text, '  pwd\n  echo "hello world"');
  }
  for (const lang of ['html', 'python', 'text', 'diff', 'json', 'action-card', 'constructor']) {
    assert.equal(snippet(lang, 'pwd'), null);
  }
  assert.equal(snippet('bash', '#!/bin/bash\n# no command'), null);
  assert.equal(snippet('', 'git status').text, 'git status');
});

test('extract only $ prompt lines, never the surrounding output or partial continuations', () => {
  const sample = '# demo\r\n$ pwd\r\n/home\n $ echo ok\nextra output';
  for (const lang of ['bash', 'console', 'shell-session', 'terminal', '']) {
    const command = snippet(lang, sample);
    assert.equal(command.text, 'pwd\necho ok');
    assert.equal(command.prompted, true);
    assert.equal(snippet(lang, '$ echo \\\n> ok'), null);
  }
  assert.equal(snippet('console', 'server ready\n$ pwd'), null);
  assert.equal(snippet('bash', 'echo "$HOME"').text, 'echo "$HOME"');
  assert.equal(snippet('powershell', '$name = "DSH"').text, '$name = "DSH"');
});

test('honor exact shell requests and the selection preference without crossing shell families', () => {
  const ps = { path: 'C:\\Program Files\\PowerShell\\pwsh.EXE' };
  const choices = { shells: [ps, shell], selectedShell: ps.path };
  for (const lang of ['sh', 'bash', 'shell', 'console']) assert.equal(chooseShell(lang, choices), shell);
  for (const lang of ['', 'pwsh', 'powershell', 'ps1']) assert.equal(chooseShell(lang, choices), ps);
  assert.equal(chooseShell('bash', { shells: [ps] }), undefined);
  assert.equal(chooseShell('zsh', choices), undefined);
  assert.equal(chooseShell('constructor', choices), undefined);
});

test('control characters, bidi overrides, blank and oversized input are rejected, not stripped', () => {
  for (const bad of ['\0', '\r', '\u001b', '\u0003', '\u007f', '\u200b', '\u202e', '\u2066', '\u2028', '\uD800']) {
    assert.throws(() => terminalInput(`echo a${bad}b`, shell.path, environment), errorKey('control'));
  }
  assert.throws(() => terminalInput(' \t ', shell.path, environment), errorKey('empty'));
  assert.throws(() => terminalInput('echo 中文', shell.path, { maxInputBytes: 11 }), errorKey('tooLong'));
  assert.throws(() => terminalInput('x'.repeat(4095), shell.path, environment), errorKey('tooLong'));
  assert.throws(() => terminalInput('a\nb', shell.path, { maxInputBytes: 12 }), errorKey('tooLong'));
  assert.equal(terminalInput('pwd', shell.path, { maxInputBytes: 4 }), 'pwd\r');
});

test('each accepted script submits exactly once, including tabs and multi-line Bash', () => {
  for (const path of ['bash', '/bin/sh', '/bin/zsh']) {
    const input = terminalInput('x=hello\n\tprintf "%s" "$x!"', path, environment);
    assert.ok(input.endsWith('\r'));
    assert.doesNotMatch(input.slice(0, -1), /[\r\t\n]/);
  }
  for (const path of ['cmd.exe', 'pwsh', 'powershell.exe']) {
    assert.equal(terminalInput('echo hi', path, environment), 'echo hi\r');
    assert.throws(() => terminalInput('echo hi\npwd', path, environment), errorKey('oneLine'));
  }
  assert.throws(() => terminalInput('pwd', '/bin/unknown', environment), errorKey('noShell'));
});

test('discovery reads only shell profiles and cwd in the requested session', async () => {
  const signal = new AbortController().signal;
  const ctx = {
    remote: { terminal: { environment(id, s) {
      assert.equal(id, 'S'); assert.equal(s, signal);
      return { ok: true, value: environment };
    } } },
    webTerminals: { launchShells(id, s) {
      assert.equal(id, 'S'); assert.equal(s, signal);
      return { shells: [shell], selectedShell: shell.path };
    } },
  };
  assert.deepEqual(await discover(ctx, 'S', 'bash', signal), { ...target, changesShell: false });
  await assert.rejects(discover(ctx, 'S', 'cmd', signal), errorKey('noShell'));
  ctx.remote.terminal.environment = () => ({ ok: false, error: new Error('refused') });
  await assert.rejects(discover(ctx, 'S', 'bash', signal), /refused/);
});

// The terminal service contract is independent of React and the browser.
function fixture() {
  const listeners = new Set();
  const writes = [];
  const old = { id: 'old', contentId: 'existing', kind: 'terminal' };
  const tab = { id: 'new', contentId: 'new-content', kind: 'terminal' };
  const info = { id: 'pty', shell, cwd: environment.cwd, state: 'running', origin: 'user', control: 'user' };
  const state = { phase: 'creating', writable: false, environment, info };
  const view = {
    id: info.id,
    state: {
      getSnapshot: () => state,
      subscribe: callback => { listeners.add(callback); return () => listeners.delete(callback); },
    },
    write: (...args) => writes.push(args),
  };
  const controller = new AbortController();
  const sidebarRight = {
    mounted: { getSnapshot: () => 'S' }, tabsIn: () => [old], isExpanded: () => true,
    active: () => old,
    openTabIn(sessionId, kind, options) {
      assert.equal(sessionId, 'S'); assert.equal(kind, 'terminal');
      assert.deepEqual(options, { params: { shellPath: shell.path } });
      this.active = () => tab;
    },
  };
  const webTerminals = { view(...args) {
    assert.deepEqual(args, ['S', tab.id, tab.contentId, undefined, shell.path]);
    return view;
  } };
  return {
    listeners, writes, view, controller, sidebarRight, info, old,
    start: () => runInTerminal({ sidebarRight, webTerminals }, 'S', target, 'pwd', controller.signal),
    publish(update = {}) {
      Object.assign(state, { phase: 'connected', writable: true }, update);
      for (const listener of listeners) listener();
    },
  };
}

test('writes once only after the new session tab connects, then unsubscribes', async () => {
  const f = fixture();
  const pending = f.start();
  f.publish({ phase: 'connecting' });
  assert.equal(f.writes.length, 0);
  f.publish();
  await pending;
  f.publish();
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.writes, [['pwd\r', true]]);
});

test('never use an existing tab or start in an unrelated session', async () => {
  const f = fixture();
  f.sidebarRight.openTabIn = () => {};
  await assert.rejects(f.start(), errorKey('unavailable'));
  f.sidebarRight.mounted.getSnapshot = () => 'other';
  await assert.rejects(f.start(), errorKey('changed'));
  assert.deepEqual(f.writes, []);
});

test('disconnect, cancellation, state changes and ownership mismatches fail closed', async () => {
  for (const change of [
    f => f.controller.abort(), f => { f.sidebarRight.mounted.getSnapshot = () => 'other'; },
    f => { f.sidebarRight.active = () => f.old; }, f => { f.sidebarRight.isExpanded = () => false; },
    f => { f.info.cwd = '/different'; }, f => { f.info.shell = { path: '/bin/sh' }; },
    f => { f.info.origin = 'agent'; }, f => { f.info.control = 'agent'; },
    f => { f.info.id = 'other-terminal'; }, f => { f.info.state = 'exited'; },
    f => f.publish({ phase: 'disconnected' }), f => f.publish({ phase: 'closed' }),
    f => f.publish({ phase: 'failed', issue: 'terminalLimit' }),
  ]) {
    const f = fixture();
    const pending = f.start();
    change(f);
    f.publish();
    await assert.rejects(pending, /changed|unavailable|abort|limit/i);
    assert.equal(f.listeners.size, 0);
    assert.deepEqual(f.writes, []);
  }
});

test('considers read-only or lost input a failure, never retries', async () => {
  const f = fixture();
  const denied = f.start();
  f.publish({ writable: false });
  await assert.rejects(denied, errorKey('unavailable'));
  assert.equal(f.writes.length, 0);
  const other = fixture();
  other.view.write = input => { other.writes.push(input); other.publish({ phase: 'failed' }); };
  const uncertain = other.start();
  other.publish();
  await assert.rejects(uncertain, errorKey('checkTerminal'));
  other.publish();
  assert.equal(other.writes.length, 1);
});
