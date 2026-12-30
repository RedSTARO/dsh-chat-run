import { languages, snippet, RunError, createLauncher } from './runner.js';

// The toolbar may be pinned long after the error notice has scrolled away.
export function runLabels(label, status, message, errorId) {
  return {
    title: message ? `${message}\n${label}` : status || label,
    'aria-label': status || label,
    'aria-describedby': message ? errorId : undefined,
  };
}

export function chatRunPlugin(React, id, dictionaries, css) {
  const { createElement: h, useEffect, useId, useState } = React;
  const locale = 'localChatRun';

  function RunIcon({ pending, sent, failed }) {
    return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
      pending && h('circle', { cx: 8, cy: 8, r: 6, opacity: .25 }),
      h('path', { d: pending ? 'M8 2a6 6 0 0 1 6 6' : sent ? 'M2.5 8.5 6 12l7.5-8'
        : failed ? 'M7.1 2.5a1 1 0 0 1 1.8 0l5.7 10a1 1 0 0 1-.9 1.5H2.3a1 1 0 0 1-.9-1.5Z M8 6v3.25 M8 11.6v.1'
        : 'M3 2.75a1 1 0 0 1 1.5-.87l9 5.25a1 1 0 0 1 0 1.74l-9 5.25a1 1 0 0 1-1.5-.87Z' }));
  }

  return {
    inject: ['slots', 'locale', 'sidebarRight', 'webTerminals', 'remote', 'remote.terminal'],
    apply(ctx) {
      ctx.effect(() => ctx.locale.register(locale, dictionaries));
      const launch = createLauncher(ctx);

      function Action({ sessionId, t, command, selection }) {
        const [pending, setPending] = useState(false);
        const [sent, setSent] = useState(false);
        const [error, setError] = useState(null);
        const errorId = useId();
        const label = t(selection ? 'selection' : 'block');
        const message = error instanceof RunError ? t(error.message) : error && t('failed');
        // Like Copy, acknowledge the handoff briefly. The terminal owns the exit status.
        useEffect(() => {
          if (!sent) return;
          const timer = window.setTimeout(() => setSent(false), 1000);
          return () => window.clearTimeout(timer);
        }, [sent]);
        async function run(event) {
          if (!event.isTrusted || event.detail > 1 || pending || sent) return;
          const text = selection?.readText();
          if (selection && !text?.trim()) { selection.dismiss(); return; }
          setPending(true);
          setSent(false);
          setError(null);
          try {
            const submitted = await launch(event, sessionId, selection ? snippet('', text) : command);
            if (submitted && selection) {
              if (selection.readText() === text) selection.clearSelection();
              selection.dismiss();
            } else if (submitted) setSent(true);
          } catch (reason) {
            setError(reason);
          } finally { setPending(false); }
        }
        const status = pending ? t('starting') : sent ? t('sent') : '';
        const button = h('button', {
          type: 'button', className: selection ? 'dcr-selection' : 'dcr-action',
          ...runLabels(label, status, message, errorId),
          'aria-busy': pending, disabled: pending || sent, onClick: run,
          onPointerDown: selection ? event => event.preventDefault() : undefined,
        }, h(RunIcon, { pending, sent, failed: !!message }), selection && h('span', null, pending ? status : t('run')));
        if (selection) return h('span', { className: 'dcr-selection-wrap' }, button,
          message && h('span', { id: errorId, role: 'alert', className: 'dcr-selection-error', title: message }, message));
        return h(React.Fragment, null,
          message && h('div', { id: errorId, role: 'alert', className: 'dcr-error', 'data-text-interaction-exclude': '' }, message),
          h('div', { className: 'dcr-toolbar', 'data-text-interaction-exclude': '' }, button,
            h('span', { className: 'dcr-status', role: 'status' }, status)));
      }

      function useCanRun({ useAccess }) {
        const create = useAccess('terminal/create');
        const attach = useAccess('terminal/attach');
        return create && attach;
      }

      function Fence(props) {
        const { sessionId, lang, code, streaming, children, t } = props;
        const command = useCanRun(props) && snippet(lang, code, streaming);
        if (!command) return children;
        return h('div', { className: 'dcr-fence' }, h(Action, { sessionId, command, t }), children);
      }

      function Selection(props) {
        if (!useCanRun(props)) return null;
        return h(Action, { sessionId: props.sessionId, selection: props, t: props.t });
      }

      function register(name, component, options = {}) {
        ctx.slots.inject(name, () => ctx.slots.register({ name, id, locale, ...options }, component));
      }
      // One stylesheet for the whole chat. This seat never renders a dialog or a notification.
      register('shell.overlay', () => h('style', null, css), { id: `${id}/styles` });
      register('conversation.chat.selection-actions', Selection);
      for (const key of languages) register('conversation.chat.markdown.fence', Fence, { key });
    },
  };
}
