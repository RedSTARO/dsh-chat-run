import { languages, snippet, RunError, createLauncher } from './runner.js';

export function chatRunPlugin(React, id, dictionaries, css) {
  const { createElement: h, useState } = React;
  const locale = 'localChatRun';

  function Play() {
    return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none' },
      h('path', { d: 'M3 2.75a1 1 0 0 1 1.5-.87l9 5.25a1 1 0 0 1 0 1.74l-9 5.25a1 1 0 0 1-1.5-.87Z',
        stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke', strokeLinejoin: 'round' }));
  }

  return {
    inject: ['slots', 'locale', 'sidebarRight', 'webTerminals', 'remote', 'remote.terminal'],
    apply(ctx) {
      ctx.effect(() => ctx.locale.register(locale, dictionaries));
      const launch = createLauncher(ctx);

      function Action({ sessionId, t, command, selection }) {
        const [pending, setPending] = useState(false);
        const [error, setError] = useState(null);
        const label = t(selection ? 'selection' : 'block');
        const message = error instanceof RunError ? t(error.message) : error && t('failed');
        async function run(event) {
          if (!event.isTrusted || event.detail > 1 || pending) return;
          const text = selection?.readText();
          if (selection && !text?.trim()) { selection.dismiss(); return; }
          setPending(true);
          setError(null);
          try {
            const sent = await launch(event, sessionId, selection ? snippet('', text) : command);
            if (sent && selection) {
              if (selection.readText() === text) selection.clearSelection();
              selection.dismiss();
            }
          } catch (reason) {
            setError(reason);
          } finally { setPending(false); }
        }
        const button = h('button', {
          type: 'button', className: selection ? 'dcr-selection' : 'dcr-action',
          title: message || label, 'aria-label': pending ? t('starting') : label,
          'aria-busy': pending, disabled: pending, onClick: run,
          onPointerDown: selection ? event => event.preventDefault() : undefined,
        }, h(Play), selection && h('span', null, pending ? t('starting') : t('run')));
        if (selection) return h(React.Fragment, null, button,
          message && h('span', { role: 'alert', className: 'dcr-selection-error', title: message }, message));
        return h(React.Fragment, null,
          message && h('div', { role: 'alert', className: 'dcr-error', 'data-text-interaction-exclude': '' }, message),
          h('div', { className: 'dcr-toolbar', 'data-text-interaction-exclude': '' }, button));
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
