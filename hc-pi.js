export default function piExtension(pi, deps = {}) {
  const env = deps.env || process.env;
  if (!env.OSC7577_TOKEN || !env.HC_TERMINAL_ID) return;
  pi.on('session_start', async (_event, ctx) => {
    if (ctx?.mode !== 'tui') return;
    try {
      const { reportPiSession } = await import('./hc-lib.js');
      await reportPiSession(ctx, deps);
    } catch {}
  });
}
