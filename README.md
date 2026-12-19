# herdr-durable

Keep Claude Code, Codex, and Pi running across [Herdr TUI](https://herdr.dev/tui) and [Herdr App](https://herdr.dev/) restarts.

Herdr TUI restores panes from its session snapshot, but drops permission and sandbox bypass flags such as `--dangerously-bypass-approvals-and-sandbox` and `--dangerously-skip-permissions`. The plugin reports a resume command through `herdr pane report-agent-session` to keep those flags.

Herdr App recovers a kept terminal by replaying the resume command its agent reported over OSC 7577. herdr-durable reports that command for Claude Code, Codex and Pi and marks the terminal kept.

## Herdr TUI

| Running in the pane    | After a restart                             |
| ---------------------- | ------------------------------------------- |
| Claude Code            | Reopens as `claude <options> --resume <id>` |
| Codex                  | Reopens as `codex <options> resume <id>`    |
| Other agent or process | Herdr's built-in restore                    |

### Install

```sh
herdr plugin install Ziy1-Tan/herdr-durable
```

### Update or remove

```sh
herdr plugin update herdr-durable
herdr plugin uninstall herdr-durable
```

## Herdr App

### Install

```sh
curl -fsSL https://raw.githubusercontent.com/Ziy1-Tan/herdr-durable/main/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/Ziy1-Tan/herdr-durable/main/install.sh | sh -s -- uninstall
```

Restart Claude Code, Codex and Pi after installing. Requires a Herdr App build with herdr-core 0.1.23 or newer and an unelevated core.

## Test

```sh
npm test                                             # unit tests
npm run test:e2e                                     # headless Herdr TUI with fake agents
npm run test:e2e:hc                                  # headless Herdr App command path with fake agents
node e2e.js real claude <session-id> codex <session-id>   # real agents, no prompts sent
```

## License

[MIT](LICENSE)

References:

- https://herdr.dev/tui/docs/add-herdr-support/#report-the-resume-command
- OSC 7577: https://www.superlogical.com/rex/docs/build/program-resume)
