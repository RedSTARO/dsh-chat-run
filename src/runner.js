// DSH dispatches only language-tagged fences. Unlabelled text is opt-in via selection.
const profiles = {
  bash: ['bash'], sh: ['sh', 'bash'], zsh: ['zsh'],
  shell: ['bash', 'sh', 'zsh'], shellscript: ['bash', 'sh', 'zsh'],
  powershell: ['pwsh', 'powershell'], pwsh: ['pwsh'], ps1: ['pwsh', 'powershell'],
  cmd: ['cmd'], bat: ['cmd'], batch: ['cmd'],
};
const transcripts = ['console', 'terminal', 'shell-session', 'shellsession'];
export const languages = [...Object.keys(profiles), ...transcripts];
const supportedKinds = new Set(Object.values(profiles).flat());
const singleLine = new Set(['powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch']);

export function snippet(lang, code, streaming = false) {
  if (streaming || (lang && !languages.includes(lang)) || !code.trim()) return null;
  const text = code.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const first = lines.find(line => line.trim() && !/^\s*#/.test(line));
  const prompt = /^[ \t]*\$[ \t]+(?=\S)/;
  const prompted = prompt.test(first ?? '');
  if (transcripts.includes(lang) && !prompted) return null;
  if (prompted) {
    // Never send an example's printed output as the next command. A continued
    // prompt cannot be split safely: the user can select the script instead.
    const commands = lines.filter(line => prompt.test(line)).map(line => line.replace(prompt, ''));
    if (commands.some(line => /\\\s*$/.test(line))) return null;
    const body = commands.join('\n');
    if (singleLine.has(lang) && /[\n\t]/.test(body)) return null;
    return { lang: lang || 'shell', text: body, prompted: true };
  }
  if (lang && !first) return null;
  if (singleLine.has(lang) && /[\n\t]/.test(text)) return null;
  return { lang, text, prompted: false };
}

export function shellKind(path) {
  return path.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
}

export function chooseShell(lang, { shells, selectedShell }) {
  const supported = shells.filter(shell => supportedKinds.has(shellKind(shell.path)));
  if (!lang) return supported.find(shell => shell.path === selectedShell) ?? supported[0];
  if (!languages.includes(lang)) return;
  const kinds = transcripts.includes(lang) ? profiles.shell : profiles[lang];
  for (const kind of kinds ?? []) {
    const shell = supported.find(item => shellKind(item.path) === kind);
    if (shell) return shell;
  }
}

export class RunError extends Error {}

// No control keys, bidirectional overrides or invisible format characters may
// reach the terminal. Do not remove them silently and change the program.
const unsafe = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Cf}\p{Cs}]/u;

export function terminalInput(text, path, environment) {
  if (unsafe.test(text)) throw new RunError('control');
  if (!text.trim()) throw new RunError('empty');
  const limit = Math.min(4095, environment.maxInputBytes);
  if (text.length >= limit) throw new RunError('tooLong');
  const kind = shellKind(path);
  let line = text;
  // A block is one input, not a sequence of simulated keystrokes. In particular
  // a program reading stdin must not consume subsequent lines or Tab completion.
  if (['bash', 'zsh', 'sh'].includes(kind)) {
    if (/[\n\t!]|^\^/.test(text)) {
      const escaped = text.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\t', '\\t');
      if (kind === 'sh') {
        const quoted = escaped.replaceAll("'", "'\\''");
        line = `command sh -c "$(command printf '%b' '${quoted}')"`;
      } else {
        const quoted = escaped.replaceAll("'", "\\'").replaceAll('!', '\\041');
        line = `command ${kind} -c $'${quoted}'`;
      }
    }
  } else if (['powershell', 'pwsh', 'cmd'].includes(kind)) {
    if (/[\n\t]/.test(text)) throw new RunError('oneLine');
  } else throw new RunError('noShell');

  const input = `${line}\r`;
  // A newly opened POSIX PTY can still be in canonical mode before readline
  // starts. Refuse oversized lines rather than risk submitting a prefix.
  if (new TextEncoder().encode(input).length > limit) {
    throw new RunError('tooLong');
  }
  return input;
}

export async function discover(ctx, sessionId, lang, signal) {
  const [result, choices] = await Promise.all([
    ctx.remote.terminal.environment(sessionId, signal),
    ctx.webTerminals.launchShells(sessionId, signal),
  ]);
  signal.throwIfAborted();
  if (!result.ok) throw result.error;
  const shell = chooseShell(lang, choices);
  if (!shell) throw new RunError('noShell');
  return { shell, environment: result.value };
}

async function isIdle(sessionId, terminalId, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 1500);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const response = await fetch('/api/local-chat-run/idle', {
      credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'X-DSH-Chat-Session': encodeURIComponent(sessionId), 'X-DSH-Chat-Terminal': terminalId },
      signal: controller.signal,
    });
    return response.ok && (await response.json()).idle === true;
  } catch { return false; }
  finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

function waitForConnection(view, signal) {
  return new Promise((resolve, reject) => {
    function finish(error) {
      unsubscribe();
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    }
    const abort = () => finish(signal.reason);
    function check() {
      const state = view.state.getSnapshot();
      if (state.phase === 'connected') finish();
      else if (state.issue === 'terminalLimit') finish(new RunError('limit'));
      else if (['closing', 'closed', 'disconnected', 'failed'].includes(state.phase)) {
        finish(state.error ? new Error(state.error) : new RunError('unavailable'));
      }
    }
    const unsubscribe = view.state.subscribe(check);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else check();
  });
}

function matches(state, id, target) {
  const { phase, writable, info } = state;
  return phase === 'connected' && writable && info?.id === id && info.state === 'running'
    && info.origin === 'user' && info.control === 'user'
    && info.cwd === target.environment.cwd && info.shell.path === target.shell.path;
}

function checkActive(sidebar, sessionId, tab) {
  const current = sidebar.active();
  if (sidebar.mounted.getSnapshot() !== sessionId || current?.id !== tab?.id
    || current?.contentId !== tab?.contentId) throw new RunError('changed');
}

// Never attach to a background terminal or take input control from another
// window. Only the already selected, live user terminal is eligible for reuse.
async function reusable(ctx, sessionId, tab, id, target, signal, probe) {
  const terminals = ctx.webTerminals;
  const view = terminals.view(sessionId, tab.id, tab.contentId, id);
  const before = view.state.getSnapshot();
  if (view.id !== id || !matches(before, id, target)) return;
  const idle = await probe(sessionId, id, signal);
  signal.throwIfAborted();
  checkActive(ctx.sidebarRight, sessionId, tab);
  if (!idle || terminals.boundTerminal(sessionId, tab.contentId) !== id
    || view.state.getSnapshot() !== before) return;
  if (!ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded();
  return view;
}

// Queue one submission on the native terminal view. Never retry a write, even
// if its status becomes uncertain, or let a late connection replay the click.
export async function runInTerminal(ctx, sessionId, target, text, signal, probe = isIdle) {
  const { sidebarRight: sidebar, webTerminals: terminals } = ctx;
  const { shell, environment } = target;
  const input = terminalInput(text, shell.path, environment);
  signal.throwIfAborted();
  if (sidebar.mounted.getSnapshot() !== sessionId) throw new RunError('changed');
  let tab = sidebar.active();
  const id = tab?.kind === 'terminal' && terminals.boundTerminal?.(sessionId, tab.contentId);
  let view = id ? await reusable(ctx, sessionId, tab, id, target, signal, probe) : undefined;
  signal.throwIfAborted();
  checkActive(sidebar, sessionId, tab);
  if (!view) {
    const previous = sidebar.tabsIn(sessionId);
    sidebar.openTabIn(sessionId, 'terminal', { params: { shellPath: shell.path } });
    tab = sidebar.active();
    if (tab?.kind !== 'terminal' || previous.some(old => old.id === tab.id || old.contentId === tab.contentId)
      || sidebar.mounted.getSnapshot() !== sessionId) throw new RunError('unavailable');
    view = terminals.view(sessionId, tab.id, tab.contentId, undefined, shell.path);
    await waitForConnection(view, signal);
  }
  signal.throwIfAborted();
  checkActive(sidebar, sessionId, tab);
  const state = view.state.getSnapshot();
  if (!sidebar.isExpanded() || state.info?.cwd !== environment.cwd || state.info?.shell.path !== shell.path) {
    throw new RunError('changed');
  }
  if (!matches(state, view.id, target)) throw new RunError('unavailable');
  if (new TextEncoder().encode(input).length > state.environment.maxInputBytes) throw new RunError('tooLong');
  try { view.write(input, true); }
  catch { throw new RunError('checkTerminal'); }
  const after = view.state.getSnapshot();
  if (after.phase !== 'connected' || !after.writable) throw new RunError('checkTerminal');
}

// Shared by the code and selection actions. Only a real click starts work;
// mounting, reconnecting or switching sessions cannot start a command.
export function createLauncher(ctx) {
  let active;
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
    active?.abort(new RunError('changed'));
  });
  return async function launch(event, sessionId, command) {
    if (!event.isTrusted || event.detail > 1 || disposed) return false;
    if (!command) throw new RunError('continued');
    if (active) throw new RunError('pending');
    const sidebar = ctx.sidebarRight;
    if (sidebar.mounted.getSnapshot() !== sessionId) throw new RunError('changed');
    const tab = sidebar.active();
    const controller = new AbortController();
    const off = sidebar.mounted.subscribe(() => controller.abort(new RunError('changed')));
    active = controller;
    const timer = setTimeout(() => controller.abort(new RunError('timeout')), 20000);
    try {
      const { signal } = controller;
      const target = await discover(ctx, sessionId, command.lang, signal);
      checkActive(sidebar, sessionId, tab);
      await runInTerminal(ctx, sessionId, target, command.text, signal);
      return true;
    } catch (error) {
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      off();
      clearTimeout(timer);
      if (active === controller) active = undefined;
    }
  };
}
