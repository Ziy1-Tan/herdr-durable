#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERDR = process.env.HERDR_BIN_PATH || 'herdr';
const ROOT = dirname(fileURLToPath(import.meta.url));
const USAGE = 'usage: node e2e.js [fake | real claude <session-id> codex <session-id>]';
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const attempt = fn => {
  try {
    return fn();
  } catch {
    return null;
  }
};

function waitFor(predicate, description, timeout = 30_000) {
  for (const deadline = Date.now() + timeout; ; sleep(100)) {
    const value = attempt(predicate);
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('timeout waiting for ' + description);
  }
}

function sh(args, env) {
  const result = spawnSync(HERDR, args, { env, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 << 20 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('herdr ' + args.join(' ') + ' failed: ' + (result.stderr || result.stdout));
  return result.stdout;
}

// Runs before() on a fresh server, restarts it, then runs after() and returns its result.
async function restart({ prefix, path, extraEnv, cwd = root => root, before, after, diagnose }) {
  const root = mkdtempSync(join('/tmp', 'hd-' + prefix + '-'));
  const home = join(root, 'home');
  mkdirSync(join(home, '.config', 'herdr'), { recursive: true });
  for (const rc of ['.zshrc', '.bashrc']) writeFileSync(join(home, rc), '');
  writeFileSync(join(home, '.config', 'herdr', 'config.toml'), 'onboarding = false\n');
  writeFileSync(join(home, '.profile'), 'PATH=' + JSON.stringify(path) + '; export PATH\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(HERDR_|CODEX_|CLAUDE)/.test(key)));
  Object.assign(env, { HOME: home, SHELL: '/bin/sh', PATH: path }, extraEnv(root));
  sh(['plugin', 'link', ROOT], env);
  mkdirSync(cwd(root), { recursive: true });

  const session = 'durable-' + prefix;
  const ctx = { root, home, session, env };
  let server;
  const start = () => {
    const child = spawn(HERDR, ['--session', session, 'server'], {
      env,
      cwd: cwd(root),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
    });
    child.stderr.on('data', chunk => {
      output += chunk;
    });
    const text = args => sh(['--session', session, ...args], env);
    const run = args => JSON.parse(text(args).trim() || 'null');
    waitFor(() => run(['pane', 'list']) || true, 'Herdr API ready');
    server = { run, text, output: () => output };
    server.stop = async () => {
      attempt(() => spawnSync(HERDR, ['session', 'stop', session], { env, timeout: 10_000 }));
      attempt(() => child.kill('SIGTERM'));
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for Herdr server exit')), 10_000);
        child.once('exit', () => resolve(clearTimeout(timer)));
      });
    };
    return server;
  };

  const started = Date.now();
  try {
    await before(start(), ctx);
    await server.stop();
    const result = await after(start(), ctx);
    await server.stop();
    return { result, ms: Date.now() - started };
  } catch (error) {
    if (server) console.error(server.output());
    if (diagnose && server)
      console.error(
        JSON.stringify(
          attempt(() => diagnose(server, ctx)),
          null,
          2,
        ),
      );
    throw error;
  } finally {
    await server?.stop().catch(() => {});
    if (!process.env.HERDR_DURABLE_DEBUG) rmSync(root, { recursive: true, force: true });
  }
}

const processArgv = p =>
  Array.isArray(p.argv)
    ? p.argv
    : attempt(() => readFileSync(`/proc/${p.pid}/cmdline`, 'utf8').split('\0').filter(Boolean)) || [];

const FAKE_CASES = [
  {
    label: 'claude-saved',
    agent: 'claude',
    session: '11111111-1111-4111-8111-111111111111',
    saved: true,
    launch: ['--dangerously-skip-permissions', '--model', 'opus', 'first prompt'],
    resumed: ['--dangerously-skip-permissions', '--model', 'opus', '--resume'],
  },
  {
    label: 'claude-new',
    agent: 'claude',
    session: '22222222-2222-4222-8222-222222222222',
    saved: false,
    launch: ['--dangerously-skip-permissions'],
    resumed: ['--dangerously-skip-permissions', '--session-id'],
  },
  {
    label: 'codex-saved',
    agent: 'codex',
    session: '01a1e775-d57d-7bb1-b899-4f42050f326f',
    saved: true,
    launch: [
      '--no-daemon',
      '--dangerously-bypass-approvals-and-sandbox',
      'resume',
      '01a1e775-d57d-7bb1-b899-4f42050f326f',
    ],
    resumed: ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox', 'resume'],
  },
].map(item => ({ ...item, resumed: [...item.resumed, item.session].join(' ') }));

async function fake() {
  const dirs = root => ({ bin: join(root, 'bin'), runs: join(root, 'runs'), project: join(root, 'project') });
  const savedResume = ({ home, session }) => {
    const file = join(home, '.config', 'herdr', 'sessions', session, 'session.json');
    if (!existsSync(file)) return {};
    const panes = JSON.parse(readFileSync(file, 'utf8')).workspaces.flatMap(workspace =>
      workspace.tabs.flatMap(tab => Object.values(tab.panes)),
    );
    return Object.fromEntries(
      panes.filter(pane => pane.agent_resume).map(pane => [pane.agent_resume.argv.join(' '), pane.agent_resume]),
    );
  };
  const root0 = mkdtempSync(join('/tmp', 'hd-bin-'));
  const { bin } = dirs(root0);
  mkdirSync(bin);

  const { result, ms } = await restart({
    prefix: 'e2e',
    path: bin + ':' + process.env.PATH,
    extraEnv: root => ({ CLAUDE_CONFIG_DIR: join(root, 'claude-config'), CODEX_HOME: join(root, 'codex-home') }),
    cwd: root => dirs(root).project,
    diagnose: (server, ctx) => savedResume(ctx),
    before(server, ctx) {
      const { project, runs } = dirs(ctx.root);
      const claudeProjects = join(ctx.env.CLAUDE_CONFIG_DIR, 'projects', 'p');
      const codexSessions = join(ctx.env.CODEX_HOME, 'sessions', '2026');
      for (const dir of [project, runs, claudeProjects, codexSessions]) mkdirSync(dir, { recursive: true });
      for (const agent of ['claude', 'codex']) {
        writeFileSync(
          join(bin, agent),
          '#!/bin/sh\n' +
            'label="$(cat "$PWD/.label-$HERDR_PANE_ID" 2>/dev/null)"\n' +
            `printf "%s\\n" "$@" > "${runs}/$label.$$"\n` +
            'session="$(cat "$PWD/.session-$HERDR_PANE_ID")"\n' +
            `"$HERDR_BIN_PATH" pane report-agent-session "$HERDR_PANE_ID" --source herdr:${agent} --agent ${agent}` +
            ' --seq "$(date +%s)000000000" --agent-session-id "$session" >/dev/null\nsleep 600\n',
          { mode: 0o755 },
        );
      }
      for (const item of FAKE_CASES.filter(item => item.saved)) {
        writeFileSync(
          item.agent === 'claude'
            ? join(claudeProjects, item.session + '.jsonl')
            : join(codexSessions, 'rollout-2026-11-23T10-00-00-' + item.session + '.jsonl'),
          '',
        );
      }
      let paneId = server.run(['workspace', 'create', '--cwd', project, '--label', 'e2e']).result.root_pane.pane_id;
      FAKE_CASES.forEach((item, index) => {
        if (index > 0) {
          paneId = server.run(['pane', 'split', paneId, '--direction', 'right', '--cwd', project, '--no-focus']).result
            .pane.pane_id;
        }
        writeFileSync(join(project, '.label-' + paneId), item.label);
        writeFileSync(join(project, '.session-' + paneId), item.session);
        server.run(['pane', 'run', paneId, [item.agent, ...item.launch].join(' ')]);
      });
      waitFor(
        () => {
          const saved = savedResume(ctx);
          return FAKE_CASES.every(item => saved[item.agent + ' ' + item.resumed]?.source === 'plugin:herdr-durable');
        },
        'Herdr to save every resume command',
        45_000,
      );
    },
    after(server, { root }) {
      const { runs } = dirs(root);
      for (const item of FAKE_CASES) {
        waitFor(
          () =>
            readdirSync(runs)
              .filter(name => name.startsWith(item.label + '.'))
              .some(name => readFileSync(join(runs, name), 'utf8').trim().split('\n').join(' ') === item.resumed),
          item.label + ' to resume with ' + item.resumed,
        );
      }
      sleep(300);
      return FAKE_CASES.map(item => item.label);
    },
  }).finally(() => rmSync(root0, { recursive: true, force: true }));
  console.log(JSON.stringify({ resumed: result, ms }));
}

const REAL_FLAGS = {
  claude: ['--dangerously-skip-permissions'],
  codex: ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust'],
};
const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');

function sessionCwd(agent, session) {
  const dir = agent === 'claude' ? join(CLAUDE_HOME, 'projects') : join(CODEX_HOME, 'sessions');
  const suffix = (agent === 'claude' ? '/' : '-') + session + '.jsonl';
  const match = readdirSync(dir, { recursive: true })
    .map(String)
    .find(file => ('/' + file).endsWith(suffix));
  if (!match) throw new Error(agent + ' session ' + session + ' not found under ' + dir);
  for (const line of readFileSync(join(dir, match), 'utf8').split('\n')) {
    const entry = attempt(() => JSON.parse(line));
    if (entry?.cwd || entry?.payload?.cwd) return entry.cwd || entry.payload.cwd;
  }
  throw new Error('no cwd recorded in ' + agent + ' session ' + session);
}

async function real(args) {
  const cases = [];
  for (let i = 0; i < args.length; i += 2) {
    const [agent, session] = args.slice(i, i + 2);
    if (!REAL_FLAGS[agent] || !session) throw new Error(USAGE);
    const argv =
      agent === 'claude'
        ? ['claude', ...REAL_FLAGS.claude, '--resume', session]
        : ['codex', ...REAL_FLAGS.codex, 'resume', session];
    cases.push({ agent, session, argv, cwd: sessionCwd(agent, session) });
  }
  if (cases.length === 0) throw new Error(USAGE);
  const logs = server => server.run(['plugin', 'log', 'list', '--plugin', 'herdr-durable']).result.logs;
  const agentPid = (server, item, skip) =>
    (server.run(['pane', 'process-info', '--pane', item.paneId]).result.process_info.foreground_processes || []).find(
      p => p.pid !== skip && processArgv(p).includes(item.session),
    );

  const { result, ms } = await restart({
    prefix: 'real',
    path: process.env.PATH,
    extraEnv: () => ({ CLAUDE_CONFIG_DIR: CLAUDE_HOME, CODEX_HOME }),
    diagnose: server => ({
      logs: logs(server).map(({ event, status, stdout, stderr }) => ({ event, status, stdout, stderr })),
      panes: cases.map(item => ({
        agent: item.agent,
        status: server.run(['pane', 'get', item.paneId]).result.pane.agent_status,
        screen: attempt(() => server.text(['pane', 'read', item.paneId, '--lines', '20'])),
      })),
    }),
    before(server) {
      for (const item of cases) {
        item.paneId = server.run([
          'workspace',
          'create',
          '--cwd',
          item.cwd,
          '--label',
          item.agent,
          '--env',
          'HOME=' + homedir(),
        ]).result.root_pane.pane_id;
        server.run(['pane', 'run', item.paneId, item.argv.join(' ')]);
      }
      for (const item of cases) {
        waitFor(
          () => logs(server).some(log => (log.stdout || '').includes(JSON.stringify(item.argv))),
          'plugin to report ' + item.argv.join(' '),
        );
      }
      for (const item of cases) {
        item.pid = agentPid(server, item)?.pid;
        assert.ok(item.pid, item.agent + ' is not running before the restart');
      }
    },
    after(server) {
      return cases.map(item => {
        const restored = waitFor(
          () => agentPid(server, item, item.pid),
          item.agent + ' to come back after restart',
          90_000,
        );
        const argv = processArgv(restored);
        for (const flag of REAL_FLAGS[item.agent]) assert.ok(argv.includes(flag), item.agent + ' lost ' + flag);
        const settled = waitFor(
          () => {
            const pane = server.run(['pane', 'get', item.paneId]).result.pane;
            return pane.agent_status === 'idle' && pane.agent === item.agent && pane;
          },
          item.agent + ' to report idle after restore',
          60_000,
        );
        const screen = attempt(() => server.text(['pane', 'read', item.paneId, '--lines', '12'])) || '';
        assert.doesNotMatch(
          screen,
          /Hooks need review|No conversation found|Do you trust/,
          item.agent + ' stopped after restore:\n' + screen,
        );
        return {
          agent: item.agent,
          pane_id: item.paneId,
          pid_before: item.pid,
          pid_after: restored.pid,
          status: settled.agent_status,
          argv,
        };
      });
    },
  });
  console.log(JSON.stringify({ results: result, ms }, null, 2));
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'real') await real(args);
else if (mode === undefined || mode === 'fake') await fake();
else throw new Error(USAGE);
