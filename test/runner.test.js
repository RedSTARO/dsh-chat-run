import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseShell, createLauncher, discover, languages, RunError, runInTerminal, snippet, terminalInput } from '../src/runner.js';

const shell = { path: '/bin/bash', name: 'bash' };
const environment = { cwd: '/project', maxInputBytes: 65536 };
const target = { shell, environment };
const errorKey = key => error => error instanceof RunError && error.message === key;

test('only settled shell fences are eligible; preserve code and normalize CRLF', () => {
  for (const lang of ['bash', 'shell', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd']) {
    assert.ok(languages.includes(lang));
    assert.equal(snippet(lang, 'pwd', true), null);
    assert.equal(snippet(lang, ' \r\n'), null);
    assert.equal(snippet(lang, 'echo hello').text, 'echo hello');
  }
  for (const lang of ['bash', 'shell', 'sh', 'zsh']) {
    assert.equal(snippet(lang, '  pwd\r\n  echo "hello world"').text, '  pwd\n  echo "hello world"');
  }
  for (const lang of ['pwsh', 'powershell', 'cmd', 'ps1', 'bat', 'batch']) {
    assert.equal(snippet(lang, 'echo hi\r\necho again'), null);
    assert.equal(snippet(lang, 'echo\tfoo'), null);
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
  assert.deepEqual(await discover(ctx, 'S', 'bash', signal), target);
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
    listeners, writes, view, controller, sidebarRight, webTerminals, info, old,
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

test('never use an unverified tab or start in an unrelated session', async () => {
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

function withExisting() {
  const f = fixture();
  const previousWrites = [];
  const info = { ...f.info, id: 'existing-pty' };
  const state = { phase: 'connected', writable: true, environment, info };
  const oldView = { id: info.id, state: { getSnapshot: () => state }, write: (...args) => previousWrites.push(args) };
  const newView = f.webTerminals.view;
  f.webTerminals.boundTerminal = (session, key) => session === 'S' && key === 'existing' ? oldView.id : undefined;
  f.webTerminals.view = (...args) => {
    if (args[1] !== 'old') return newView(...args);
    assert.deepEqual(args, ['S', 'old', 'existing', 'existing-pty']);
    return oldView;
  };
  f.publish();
  return { ...f, oldView, previousWrites, oldState: state,
    run: probe => runInTerminal(f, 'S', target, 'pwd', f.controller.signal, probe) };
}

test('an idle selected shell receives the command directly, reopening the collapsed sidebar', async () => {
  const f = withExisting();
  let expanded = false;
  f.sidebarRight.isExpanded = () => expanded;
  f.sidebarRight.toggleExpanded = () => { expanded = !expanded; };
  await f.run(async (sessionId, id) => {
    assert.equal(sessionId, 'S'); assert.equal(id, 'existing-pty');
    return true;
  });
  assert.ok(expanded);
  assert.equal(f.sidebarRight.active(), f.old);
  assert.deepEqual(f.previousWrites, [['pwd\r', true]]);
  assert.deepEqual(f.writes, []);
});

test('busy, incompatible, agent-controlled, stale, or read-only terminals get no input', async () => {
  for (const change of [
    () => false,
    f => { f.oldState.writable = false; },
    f => { f.oldState.info.control = 'agent'; },
    f => { f.oldState.info.origin = 'agent'; },
    f => { f.oldState.info.shell = { path: '/bin/zsh' }; },
    f => { f.oldState.info.cwd = '/elsewhere'; },
    f => { f.oldState.phase = 'disconnected'; },
  ]) {
    const f = withExisting();
    const idle = change(f) !== false;
    await f.run(async () => idle);
    assert.deepEqual(f.previousWrites, []);
    assert.deepEqual(f.writes, [['pwd\r', true]]);
  }
  const f = withExisting();
  await f.run(async () => {
    f.oldView.state.getSnapshot = () => ({ ...f.oldState });
    return true;
  });
  assert.deepEqual(f.previousWrites, []);
  assert.deepEqual(f.writes, [['pwd\r', true]]);
});

test('one trusted click performs discovery and submission, no replay on double click or teardown', async () => {
  const f = fixture();
  const subscriptions = new Set();
  f.sidebarRight.mounted.subscribe = cb => { subscriptions.add(cb); return () => subscriptions.delete(cb); };
  let dispose;
  const launch = createLauncher({
    effect: setup => { dispose = setup(); },
    sidebarRight: f.sidebarRight,
    remote: { terminal: { environment: () => ({ ok: true, value: environment }) } },
    webTerminals: { ...f.webTerminals, launchShells: () => ({ shells: [shell] }) },
  });
  const click = { isTrusted: true, detail: 1 };
  const command = snippet('bash', 'echo hello');
  assert.equal(await launch({ isTrusted: false }, 'S', command), false);
  assert.equal(await launch({ ...click, detail: 2 }, 'S', command), false);
  assert.equal(f.sidebarRight.active(), f.old);
  const pending = launch(click, 'S', command);
  await assert.rejects(launch(click, 'S', command), errorKey('pending'));
  f.publish();
  assert.equal(await pending, true);
  assert.equal(subscriptions.size, 0);
  assert.deepEqual(f.writes, [['echo hello\r', true]]);
  const stale = launch(click, 'S', command);
  for (const cb of subscriptions) cb();
  await assert.rejects(stale, errorKey('changed'));
  dispose();
  assert.equal(await launch(click, 'S', command), false);
  assert.equal(f.writes.length, 1);
});
