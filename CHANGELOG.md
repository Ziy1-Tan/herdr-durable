# Changelog

## 3.0.0 - 2026-12-19

- Add Herdr App support for Claude Code, Codex and Pi. Hooks or a Pi extension report an OSC 7577 resume command and set `terminal.keep`, so kept terminals recover after `hc server stop`/`start`, a core loss or a reboot.
- Install the hooks with `install.sh` via curl, without cloning the repository.
- Share launch flag parsing, resume command building and session checks in `core.js`; Herdr TUI keeps its existing `plugin.js` behavior.
- Use the Herdr socket API for TUI pane events with a CLI fallback, skip `terminal.get` when ancestor argv identifies the agent, and exit before loading Node modules for hooks outside Herdr App.
- Add `hc-install.js` for installing and removing the Claude, Codex and Pi hooks, and `npm run test:e2e:hc` for the headless herdr-core simulation.

## 2.0.1 - 2026-11-30

No change in behavior. Reported resume commands are the same as in 2.0.0.

- `configure.js` is folded into `plugin.js`. The build step now runs `node plugin.js check`.
- The manifest no longer declares the manual `sync` action. Startup and pane events still report resume commands.
- Unit and e2e tests share setup helpers, and the codebase is about a third smaller.

## 2.0.0 - 2026-11-23

- Reports a resume command with the original launch flags to Herdr, which saves it in the pane snapshot and runs it on restore.
- Keeps Claude Code and Codex permission and sandbox bypass flags across restarts; drops session-selection and one-shot options.
- Reads launch argv from `/proc` on Linux when Herdr redacts agent process argv.
- Requires Herdr 0.9.5+ with native restore on. Remove `session.resume_agents_on_restore = false` left over from 1.x configs.
- Pi is no longer handled here; Herdr's official integration restores it.
- E2E tests are merged into `e2e.js` (`npm run test:e2e` and `node e2e.js real <agent> <session-id> ...`).

## 1.0.0 - 2026-11-22

- Captures Claude Code, Codex, and Pi sessions with their original launch arguments, retrying until each agent reports its session identity and writes its session file.
- Restores agents in their original panes on Herdr startup, keeping flags such as `--dangerously-skip-permissions` and `--yolo`.
- Manual actions: status, restore-dry-run, restore, and save (save also prunes records whose panes no longer exist).
- Requires `session.resume_agents_on_restore = false` in the Herdr config.
