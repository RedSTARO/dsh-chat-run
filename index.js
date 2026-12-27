// The browser's `writable` flag only describes input ownership. A foreground
// program (or a partially typed line) can still be waiting for that input.
// Expose only a boolean, never a terminal screen, command or write operation.
export function apply(ctx) {
  ctx.inject(['webServer', 'agents', 'terminalController'], host => {
    host.effect(() => host.webServer.register({
      kind: 'exact', path: '/api/local-chat-run/idle', auth: 'required',
      async resource(request, peer) {
        const headers = { 'Cache-Control': 'no-store' };
        if (peer?.principal?.kind !== 'owner') return new Response(null, { status: 403, headers });
        const session = request.headers.get('X-DSH-Chat-Session');
        const id = request.headers.get('X-DSH-Chat-Terminal');
        if (!session || session.length > 256 || !id || !/^[\w-]{1,128}$/.test(id)) {
          return new Response(null, { status: 400, headers });
        }
        try {
          const agent = host.agents.get(decodeURIComponent(session));
          if (agent && !request.signal.aborted) {
            const terminal = host.terminalController.list(agent.id).find(item => item.id === id);
            if (terminal?.origin === 'user' && terminal.control === 'user' && terminal.state === 'running'
              && await host.terminalController.inspectActivity(agent, id) === 'idle') {
              return Response.json({ idle: true }, { headers });
            }
          }
        } catch { /* Missing, closed or unobservable terminals are not candidates. */ }
        return Response.json({ idle: false }, { headers });
      },
    }));
  });
}
