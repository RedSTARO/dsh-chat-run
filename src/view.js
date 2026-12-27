import { languages, snippet, discover, RunError, terminalInput, runInTerminal } from './runner.js';

export function chatRunPlugin(React, id, dictionaries, css) {
  const { createElement: h, useEffect, useId, useLayoutEffect, useRef, useState } = React;
  const locale = 'localChatRun';

  function Play() {
    return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none' },
      h('path', { d: 'M4.25 3.2a.7.7 0 0 1 1.06-.6l7.53 4.8a.71.71 0 0 1 0 1.2l-7.53 4.8a.7.7 0 0 1-1.06-.6z',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }));
  }

  function message(error, t) {
    if (error instanceof RunError) return t(error.message);
    return [t('failed'), error?.message].filter(Boolean).join(' ');
  }

  return {
    inject: ['slots', 'locale', 'sidebarRight', 'webTerminals', 'remote', 'remote.terminal'],
    apply(ctx) {
      ctx.effect(() => ctx.locale.register(locale, dictionaries));
      // The selection pill disappears immediately. A single frame-level owner
      // keeps its immutable command snapshot alive only while being reviewed.
      let review;

      function Fence({ sessionId, lang, code, streaming, children, useAccess, t }) {
        const allowed = useAccess('terminal/create');
        const attach = useAccess('terminal/attach');
        const command = allowed && attach ? snippet(lang, code, streaming) : null;
        if (!command) return children;
        return h('div', { className: 'dcr-fence' },
          h('div', { className: 'dcr-toolbar', 'data-text-interaction-exclude': '' },
            h('button', {
              className: 'dcr-action', type: 'button', title: t('review'), 'aria-label': t('review'),
              'aria-haspopup': 'dialog', onClick(event) {
                if (event.isTrusted) review?.({ sessionId, command });
              },
            }, h(Play), h('span', null, t('run')))),
          children);
      }

      function Selection({ sessionId, readText, clearSelection, dismiss, useAccess, t }) {
        const allowed = useAccess('terminal/create');
        const attach = useAccess('terminal/attach');
        if (!allowed || !attach) return null;
        return h('button', {
          type: 'button', className: 'dcr-selection', 'aria-haspopup': 'dialog', title: t('selection'),
          'aria-label': t('selection'), onPointerDown: event => event.preventDefault(),
          onClick(event) {
            if (!event.isTrusted) return;
            const text = readText();
            const command = snippet('', text ?? '');
            if (command) {
              review?.({ sessionId, command });
              clearSelection();
            } else if (text?.trim()) {
              review?.({ sessionId, command: { text, blocked: true } });
            }
            dismiss();
          },
        }, h(Play), t('run'));
      }

      function Review({ sessionId, command, dismiss, t, useSessionAccess }) {
        const dialog = useRef(null);
        const active = useRef(null);
        const title = useId();
        const warning = useId();
        const feedback = useId();
        const [text, setText] = useState(command.text);
        const [target, setTarget] = useState(null);
        const [error, setError] = useState(null);
        const [starting, setStarting] = useState(false);
        const [attempt, setAttempt] = useState(0);
        const create = useSessionAccess(sessionId, 'terminal/create');
        const attach = useSessionAccess(sessionId, 'terminal/attach');
        const allowed = create && attach;

        useLayoutEffect(() => {
          const node = dialog.current;
          node.showModal();
          const check = () => {
            if (ctx.sidebarRight.mounted.getSnapshot() !== sessionId) {
              active.current?.abort();
              dismiss(null);
            }
          };
          const off = ctx.sidebarRight.mounted.subscribe(check);
          check();
          return () => {
            off();
            active.current?.abort();
            node.close();
          };
        }, [sessionId, dismiss]);

        useEffect(() => {
          if (!allowed || command.blocked) {
            active.current?.abort();
            setStarting(false);
            return;
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new RunError('timeout')), 15000);
          setTarget(null);
          setError(null);
          discover(ctx, sessionId, command.lang, controller.signal).then(setTarget, reason => {
            if (!controller.signal.aborted || controller.signal.reason instanceof RunError) {
              setError(controller.signal.aborted ? controller.signal.reason : reason);
            }
          }).finally(() => clearTimeout(timer));
          return () => { clearTimeout(timer); controller.abort(); };
        }, [sessionId, command, attempt, allowed]);

        let issue = null;
        if (target) {
          try { terminalInput(text, target.shell.path, target.environment); }
          catch (reason) { issue = reason; }
        }
        const closeOnly = command.blocked || (error instanceof RunError && error.message === 'checkTerminal');
        const problem = !allowed ? t('denied') : command.blocked ? t('continued') : (error || issue) && message(error || issue, t);
        const pending = !problem && (!target || starting);

        function cancel() {
          active.current?.abort();
          dismiss(null);
        }

        async function confirm(event) {
          if (!event.isTrusted || active.current || !target || problem || pending) return;
          const controller = new AbortController();
          active.current = controller;
          setStarting(true);
          const timer = setTimeout(() => controller.abort(new RunError('timeout')), 20000);
          try {
            await runInTerminal(ctx, sessionId, target, text, controller.signal);
            dismiss(null);
          } catch (reason) {
            if (!controller.signal.aborted || controller.signal.reason instanceof RunError) {
              setError(controller.signal.aborted ? controller.signal.reason : reason);
              setStarting(false);
            }
          } finally {
            clearTimeout(timer);
            active.current = null;
          }
        }

        return h('dialog', {
          ref: dialog, className: 'dcr-dialog', 'aria-labelledby': title, 'aria-describedby': warning,
          onCancel(event) { event.preventDefault(); cancel(); },
          onClick(event) { if (event.target === event.currentTarget) cancel(); },
        }, h('div', { className: 'dcr-panel' },
          h('header', null,
            h('h2', { id: title }, t('title')),
            h('button', { type: 'button', className: 'dcr-close', 'aria-label': t('cancel'), onClick: cancel },
              h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
                h('path', { d: 'm3 3 10 10M3 13 13 3', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' })))),
          h('div', { className: 'dcr-body' },
            target && h('dl', null,
              h('dt', null, t('directory')), h('dd', { dir: 'ltr' }, target.environment.cwd),
              h('dt', null, t('shell')), h('dd', { dir: 'ltr' }, target.shell.path)),
            h('label', null, t(closeOnly ? 'preview' : command.prompted ? 'prompts' : 'command'),
              h('textarea', {
                value: text, rows: Math.min(12, Math.max(3, text.split('\n').length + 1)),
                dir: 'ltr', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, readOnly: starting || closeOnly,
                'aria-invalid': !!issue, 'aria-describedby': problem ? `${warning} ${feedback}` : warning,
                onChange: event => setText(event.target.value),
              })),
            h('p', { id: warning }, t('warning'), target?.changesShell && ` ${t('remember')}`)),
          pending && h('div', { className: 'dcr-progress', role: 'status' }, t(starting ? 'starting' : 'loading'),
            h('progress', { 'aria-label': t(starting ? 'starting' : 'loading') })),
          problem && h('p', { id: feedback, className: 'dcr-error', role: 'alert' }, problem),
          h('footer', null,
            h('button', { type: 'button', onClick: cancel }, t(closeOnly ? 'close' : 'cancel')),
            closeOnly ? null : error && allowed ? h('button', { type: 'button', onClick: () => setAttempt(value => value + 1) }, t('refresh'))
              : h('button', { className: 'dcr-confirm', type: 'button', disabled: Boolean(problem || pending || !target), onClick: confirm },
                h(Play), t('confirm')))));
      }

      function Overlay({ t, useSessionAccess, useDocumentPortal }) {
        const [request, setRequest] = useState(null);
        const Portal = useDocumentPortal();
        useLayoutEffect(() => {
          review = next => setRequest(current => current ?? next);
          return () => { review = undefined; };
        }, []);
        return h(React.Fragment, null, h('style', null, css),
          request && h(Portal, null, h(Review, { ...request, t, useSessionAccess, dismiss: setRequest })));
      }

      function register(name, component, options = {}) {
        ctx.slots.inject(name, () => ctx.slots.register({ name, id, locale, ...options }, component));
      }
      register('shell.overlay', Overlay);
      register('conversation.chat.selection-actions', Selection);
      for (const key of languages) register('conversation.chat.markdown.fence', Fence, { key });
    },
  };
}
