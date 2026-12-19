#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HC =
  process.env.HC_BIN_PATH ||
  (spawnSync('sh', ['-c', 'command -v hc'], { encoding: 'utf8' }).stdout || '').trim() ||
  'hc';
const USAGE = 'usage: node e2e-hc.js';
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function hc(args, env, timeout = 30_000) {
  const result = spawnSync(HC, args, { env, encoding: 'utf8', timeout, maxBuffer: 32 << 20 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`hc ${args.join(' ')} failed (${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result.stdout;
}

function waitFor(predicate, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    let value;
    try {
      value = predicate();
    } catch {}
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('timeout waiting for ' + description);
    sleep(100);
  }
}

function writeFakeAgents(dir, agents) {
  fs.mkdirSync(path.join(dir, 'transcripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  for (const agent of ['claude', 'codex']) {
    const file = path.join(dir, agent);
    fs.writeFileSync(
      file,
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const config = JSON.parse(fs.readFileSync(path.join(dir, 'e2e.json'), 'utf8'));
const agent = ${JSON.stringify(agent)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'runs.log'), JSON.stringify({ agent, pid: process.pid, args, cwd: process.cwd(), at: Date.now() }) + '\\n');
const transcript = path.join(dir, 'transcripts', agent + '.jsonl');
const input = { hook_event_name: 'SessionStart', session_id: config.sessions[agent], transcript_path: transcript, cwd: process.cwd() };
const result = spawnSync(process.execPath, [config.hook, agent], { input: JSON.stringify(input), env: process.env, encoding: 'utf8', timeout: 8000 });
fs.writeFileSync(path.join(dir, 'ready-' + agent + '-' + process.pid + '.json'), JSON.stringify({ status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(dir, 'transcripts', agent + '.jsonl'), '');
  }
  fs.writeFileSync(
    path.join(dir, 'pi'),
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const config = JSON.parse(fs.readFileSync(path.join(dir, 'e2e.json'), 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'runs.log'), JSON.stringify({ agent: 'pi', pid: process.pid, args, cwd: process.cwd(), at: Date.now() }) + '\\n');
const { default: piExtension } = await import(pathToFileURL(config.pi).href);
const handlers = {};
piExtension({ on: (name, handler) => { handlers[name] = handler; } }, {});
if (handlers.session_start) {
  await handlers.session_start({ reason: 'startup' }, {
    mode: 'tui',
    cwd: process.cwd(),
    sessionManager: { getSessionFile: () => config.sessions.pi, getSessionId: () => 'pi-e2e' },
  });
}
fs.writeFileSync(path.join(dir, 'ready-pi-' + process.pid + '.json'), JSON.stringify({ status: 0 }));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(dir, 'e2e.json'),
    JSON.stringify({
      hook: path.join(ROOT, 'hc-durable.js'),
      pi: path.join(ROOT, 'hc-pi.js'),
      sessions: agents.sessions,
    }),
  );
}

function readRuns(dir) {
  const file = path.join(dir, 'runs.log');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function parseTerminal(text) {
  try {
    const value = JSON.parse(text.trim());
    if (typeof value === 'string') return value;
    if (value?.address) return value.address;
    if (value?.terminal?.address) return value.terminal.address;
  } catch {}
  const match = String(text).match(/\bt[0-9a-z]+\b/i);
  if (!match) throw new Error('could not parse terminal address: ' + text);
  return match[0];
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-hc-e2e-'));
  const home = path.join(dir, 'home');
  const state = path.join(dir, 'state');
  const runtime = path.join(dir, 'run');
  const project = path.join(dir, 'project');
  const bin = path.join(dir, 'bin');
  for (const folder of [home, state, project, bin]) fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  fs.chmodSync(runtime, 0o700);

  const sessions = {
    claude: '11111111-1111-4111-8111-111111111111',
    codex: '01a1e775-d57d-7bb1-b899-4f42050f326f',
    pi: path.join(project, 'sessions', 'pi-e2e.jsonl'),
  };
  writeFakeAgents(bin, { sessions });

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(HC_|HERDR_|OSC7577)/.test(key)));
  Object.assign(env, {
    HOME: home,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime,
    HC_SESSION: `durable-e2e-${process.pid}-${Date.now()}`,
    PATH: `${bin}:${process.env.PATH || ''}`,
    SHELL: '/bin/sh',
  });

  const cases = [
    {
      agent: 'claude',
      name: 'claude-e2e',
      initial: ['--dangerously-skip-permissions', '--model', 'opus'],
      resumed: ['--dangerously-skip-permissions', '--model', 'opus', '--resume', sessions.claude],
    },
    {
      agent: 'codex',
      name: 'codex-e2e',
      initial: ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox'],
      resumed: ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox', 'resume', sessions.codex],
    },
    {
      agent: 'pi',
      name: 'pi-e2e',
      initial: ['--provider', 'magpie', '--model', 'tokenhub/hy4', '--thinking', 'high'],
      resumed: ['--provider', 'magpie', '--model', 'tokenhub/hy4', '--thinking', 'high', '--session', sessions.pi],
    },
  ];

  let failed = false;
  try {
    for (const item of cases) {
      const output = hc(['run', '--bg', '--name', item.name, '--cwd', project, '--', item.agent, ...item.initial], env);
      item.address = parseTerminal(output);
      item.initialPid = waitFor(
        () => readRuns(bin).find(run => run.agent === item.agent)?.pid,
        item.agent + ' initial start',
        15_000,
      );
      waitFor(
        () => fs.existsSync(path.join(bin, `ready-${item.agent}-${item.initialPid}.json`)),
        item.agent + ' hook to finish',
        15_000,
      );
      waitFor(
        () => {
          const terminal = JSON.parse(hc(['get', item.address, '--json'], env));
          return terminal.keep === true && terminal.state === 'live';
        },
        item.agent + ' hc terminal to be kept',
        10_000,
      );
      sleep(400);
    }

    for (const item of cases) {
      const runs = readRuns(bin).filter(run => run.agent === item.agent);
      assert.equal(runs.length, 1, item.agent + ' should have one initial run');
      assert.deepEqual(runs[0].args, item.initial, item.agent + ' initial args');
    }

    hc(['server', 'stop'], env, 60_000);
    waitFor(
      () =>
        cases.every(item => {
          try {
            process.kill(item.initialPid, 0);
            return false;
          } catch {
            return true;
          }
        }),
      'initial agent processes to stop',
      15_000,
    );

    hc(['server', 'start'], env, 60_000);

    for (const item of cases) {
      const resumed = waitFor(
        () => readRuns(bin).filter(run => run.agent === item.agent)[1],
        item.agent + ' to resume',
        30_000,
      );
      assert.notEqual(resumed.pid, item.initialPid, item.agent + ' resumes in a new process');
      assert.deepEqual(resumed.args, item.resumed, item.agent + ' resumed args');
      assert.equal(resumed.cwd, project, item.agent + ' resumed cwd');
      waitFor(
        () => fs.existsSync(path.join(bin, `ready-${item.agent}-${resumed.pid}.json`)),
        item.agent + ' resumed hook to finish',
        15_000,
      );
      const terminal = JSON.parse(hc(['get', item.address, '--json'], env));
      assert.equal(terminal.state, 'live', item.agent + ' terminal live after resume');
      assert.equal(terminal.pid, resumed.pid, item.agent + ' terminal pid after resume');
      item.resumedPid = resumed.pid;
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          results: cases.map(item => ({
            agent: item.agent,
            address: item.address,
            initial_pid: item.initialPid,
            resumed_pid: item.resumedPid,
            resumed_args: item.resumed,
          })),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    failed = true;
    console.error(String(error?.stack || error));
    console.error(
      JSON.stringify(
        {
          dir,
          runs: readRuns(bin),
          terminals: (() => {
            try {
              return JSON.parse(hc(['ls', '--json'], env));
            } catch (e) {
              return String(e);
            }
          })(),
        },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    try {
      hc(['server', 'stop'], env, 15_000);
    } catch {}
    if (!failed && !process.env.HERDR_DURABLE_KEEP) fs.rmSync(dir, { recursive: true, force: true });
    else if (!failed) console.error('kept e2e directory: ' + dir);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv.length > 2) throw new Error(USAGE);
  await main();
}
