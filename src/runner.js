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
    return { lang: lang || 'shell', text: commands.join('\n'), prompted: true };
  }
  if (lang && !first) return null;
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
  return { shell, environment: result.value, changesShell: choices.selectedShell !== shell.path };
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

// Reuse exactly the view DSH mounts for the new tab. No attacher of our own,
// no input to pre-existing tabs, no click replay on reconnect or remount.
export async function runInTerminal(ctx, sessionId, target, text, signal) {
  const { sidebarRight: sidebar, webTerminals: terminals } = ctx;
  const { shell, environment } = target;
  const input = terminalInput(text, shell.path, environment);
  signal.throwIfAborted();
  if (sidebar.mounted.getSnapshot() !== sessionId) throw new RunError('changed');
  const previous = sidebar.tabsIn(sessionId);
  sidebar.openTabIn(sessionId, 'terminal', { params: { shellPath: shell.path } });
  const tab = sidebar.active();
  if (tab?.kind !== 'terminal' || previous.some(old => old.id === tab.id || old.contentId === tab.contentId)
    || sidebar.mounted.getSnapshot() !== sessionId) {
    throw new RunError('unavailable');
  }
  const view = terminals.view(sessionId, tab.id, tab.contentId, undefined, shell.path);
  await waitForConnection(view, signal);
  signal.throwIfAborted();
  const { phase, writable, info, environment: actual } = view.state.getSnapshot();
  const current = sidebar.active();
  if (sidebar.mounted.getSnapshot() !== sessionId || !sidebar.isExpanded()
    || current?.contentId !== tab.contentId || current?.id !== tab.id
    || !info || info.cwd !== environment.cwd || info.shell.path !== shell.path) throw new RunError('changed');
  if (phase !== 'connected' || !writable || info.id !== view.id || info.state !== 'running'
    || info.origin !== 'user' || info.control !== 'user') throw new RunError('unavailable');
  if (new TextEncoder().encode(input).length > actual.maxInputBytes) throw new RunError('tooLong');
  try { view.write(input, true); }
  catch { throw new RunError('checkTerminal'); }
  const after = view.state.getSnapshot();
  if (after.phase !== 'connected' || !after.writable) throw new RunError('checkTerminal');
}
