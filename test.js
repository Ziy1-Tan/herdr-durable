import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  agentProcess,
  launchInfo,
  nativeResumeEnabled,
  parseEvent,
  parseLaunchArgs,
  readProcArgv,
  resumeArgv,
  resumeArgvProblem,
  syncAll,
  syncPane,
} from './plugin.js';

const launchFlags = (agent, argv) => launchInfo(agent, argv)?.flags ?? null;
const touch = (file, content = '') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

function sandbox(responses = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-durable-'));
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
  process.env.CODEX_HOME = path.join(dir, 'codex');
  const log = path.join(dir, 'calls.log');
  const cases = Object.entries(responses).map(
    ([key, value]) => `  ${JSON.stringify(key)}) cat <<"JSON"\n${JSON.stringify({ result: value })}\nJSON\n;;`,
  );
  process.env.HERDR_BIN_PATH = path.join(dir, 'herdr');
  fs.writeFileSync(
    process.env.HERDR_BIN_PATH,
    `#!/bin/sh\nprintf "%s\\n" "$*" >> ${JSON.stringify(log)}\ncase "$1 $2" in\n${cases.join('\n')}\nesac\n`,
    { mode: 0o755 },
  );
  return {
    dir,
    claudeSession: id => touch(path.join(dir, 'claude', 'projects', 'p', id + '.jsonl')),
    codexSession: id => touch(path.join(dir, 'codex', 'sessions', '2026', 'rollout-x-' + id + '.jsonl')),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

const pane = (agent, session) => ({
  pane: {
    pane_id: 'w1:p1',
    agent,
    ...(session && { agent_session: { source: 'herdr:' + agent, agent, kind: 'id', value: session } }),
  },
});
const procs = (argv, pid = 42) => ({
  process_info: { foreground_process_group_id: pid, foreground_processes: [{ pid, argv }] },
});
const agentPane = (agent, argv, session) => ({
  'pane get': pane(agent, session),
  'pane process-info': procs(argv),
  'pane report-agent-session': {},
});

test('keeps launch flags and drops session and prompt arguments', () => {
  for (const [argv, flags] of [
    [
      ['/opt/homebrew/bin/claude', '--dangerously-skip-permissions', '--model', 'opus'],
      ['--dangerously-skip-permissions', '--model', 'opus'],
    ],
    [['claude', '--dangerously-skip-permissions', '--resume', 'abc', '--continue'], ['--dangerously-skip-permissions']],
    [['claude', '--dangerously-skip-permissions', 'fix the build'], ['--dangerously-skip-permissions']],
    [
      ['codex', '--no-daemon', '--yolo', 'resume', '01a1e775'],
      ['--no-daemon', '--yolo'],
    ],
    [
      ['codex', '--dangerously-bypass-approvals-and-sandbox', '-p', 'work', 'explain this'],
      ['--dangerously-bypass-approvals-and-sandbox', '-p', 'work'],
    ],
    [
      ['claude', '--some-new-flag', '-n', 'worker-1', '--worktree', 'feat', '--tmux', '--file', 'f:a.txt'],
      ['--some-new-flag', '-n', 'worker-1'],
    ],
    [
      ['codex', '--yolo', '-c', 'model="o3"', '--worktree', '-i', 'a.png', 'b.png', '--search'],
      ['--yolo', '-c', 'model="o3"', '--search'],
    ],
    [['codex', '--yolo', 'explain this'], ['--yolo']],
    [['claude', '--dangerously-skip-permissions', '-p', 'summarize this'], null],
    [['claude', '--help'], null],
    [['codex', 'exec', '--yolo', 'run tests'], null],
    [['codex', 'mcp', 'list'], null],
  ])
    assert.deepEqual(launchFlags(path.basename(argv[0]), argv), flags, argv.join(' '));
});

test('parses option values the way the CLIs do', () => {
  for (const [args, flags, positionals = []] of [
    [
      ['--allowedTools', 'Bash Edit', 'Write', '--verbose'],
      ['--allowedTools', 'Bash Edit', 'Write', '--verbose'],
    ],
    [['--model=sonnet', '--resume=abc', 'hello'], ['--model=sonnet'], ['hello']],
    [['--resume', '--verbose'], ['--verbose']],
    [
      ['--append-system-prompt', '--model sonnet', '--add-dir', 'a', 'b', '--verbose'],
      ['--append-system-prompt', '--model sonnet', '--add-dir', 'a', 'b', '--verbose'],
    ],
    [['--', '--model', 'x'], [], ['--model', 'x']],
  ])
    assert.deepEqual(parseLaunchArgs('claude', args), { flags, positionals, blocked: false });
});

test('reads the original argv from /proc when Herdr omits it', { skip: process.platform !== 'linux' }, () => {
  const argv = readProcArgv(process.pid);
  assert.equal(argv[0], process.execPath);
  assert.match(argv.at(-1), /test\.js$/);
  assert.equal(readProcArgv(-1), null);
});

test('finds the agent process through wrappers and .exe names', () => {
  const find = (argv, agent) => agentProcess(procs(argv).process_info, agent)?.pid ?? null;
  assert.equal(find(['claude.exe', '--model', 'opus'], 'claude'), 42);
  assert.equal(find(['node', '/usr/local/bin/codex', '--yolo'], 'codex'), 42);
  assert.equal(find(['node', '/usr/local/bin/other-tool', 'codex'], 'codex'), null);
  assert.equal(find(['codex', 'exec', 'ls'], 'claude'), null);
  const two = {
    foreground_process_group_id: 7,
    foreground_processes: [
      { pid: 6, argv: ['codex', 'exec', 'ls'] },
      { pid: 7, argv: ['codex', '--yolo'] },
    ],
  };
  assert.equal(agentProcess(two, 'codex')?.pid, 7);
});

test('rejects resume commands Herdr would refuse', () => {
  assert.equal(resumeArgvProblem(['claude', '--resume', 'abc']), null);
  assert.match(resumeArgvProblem(['claude', '--add-dir', "o'brien"]), /apostrophe/);
  assert.match(resumeArgvProblem(['claude', '--resume', 'a\u0007b']), /control character/);
  assert.match(resumeArgvProblem(['claude', ...Array(64).fill('x')]), /64 arguments/);
  assert.match(resumeArgvProblem(['claude', 'x'.repeat(9000)]), /8 KiB/);
});

test('starts a new session instead of resuming one that was never saved', () => {
  const box = sandbox();
  box.claudeSession('live');
  box.codexSession('live');
  const flags = ['--dangerously-skip-permissions'];
  assert.deepEqual(resumeArgv('claude', flags, 'live'), ['claude', ...flags, '--resume', 'live']);
  assert.deepEqual(resumeArgv('claude', flags, 'missing'), ['claude', ...flags, '--session-id', 'missing']);
  assert.deepEqual(resumeArgv('codex', ['--yolo'], 'live'), ['codex', '--yolo', 'resume', 'live']);
  assert.deepEqual(resumeArgv('codex', ['--yolo'], 'missing'), ['codex', '--yolo']);
});

test('reports the resume command for a running agent pane', async () => {
  const box = sandbox(
    agentPane('claude', ['claude.exe', '--dangerously-skip-permissions', '--model', 'opus'], 'sess-1'),
  );
  box.claudeSession('sess-1');
  const argv = ['claude', '--dangerously-skip-permissions', '--model', 'opus', '--resume', 'sess-1'];
  assert.deepEqual(await syncPane('w1:p1'), { pane_id: 'w1:p1', agent: 'claude', reported: argv });
  const report = box.calls().find(call => call.startsWith('pane report-agent-session'));
  assert.match(
    report,
    new RegExp('--source plugin:herdr-durable --agent claude --seq \\d+ -- ' + argv.join(' ') + '$'),
  );
});

test('uses the launch session until the agent reports one', async () => {
  const id = '01a1e775-d57d-7bb1-b899-4f42050f326f';
  assert.equal(launchInfo('codex', ['codex', '--yolo', 'resume', id]).session, id);
  assert.equal(launchInfo('codex', ['codex', '--yolo', 'resume', '--last']).session, null);
  assert.equal(launchInfo('codex', ['codex', '--yolo', 'resume', 'my-thread-name']).session, null);
  assert.equal(launchInfo('claude', ['claude', '--resume', 'abc', '--verbose']).session, 'abc');
  assert.equal(launchInfo('claude', ['claude', '--session-id=abc']).session, 'abc');
  assert.equal(launchInfo('claude', ['claude', '--dangerously-skip-permissions']).session, null);
  sandbox(agentPane('codex', ['codex', '--yolo', 'resume', id])).codexSession(id);
  assert.deepEqual((await syncPane('w1:p1')).reported, ['codex', '--yolo', 'resume', id]);
});

test('prefers the session Herdr reports over the launch session', async () => {
  sandbox(
    agentPane('claude', ['claude', '--dangerously-skip-permissions', '--resume', 'before-clear'], 'after-clear'),
  ).claudeSession('after-clear');
  assert.deepEqual((await syncPane('w1:p1')).reported, [
    'claude',
    '--dangerously-skip-permissions',
    '--resume',
    'after-clear',
  ]);
});

test('waits when neither Herdr nor the launch names a session', async () => {
  sandbox(agentPane('codex', ['codex', '--yolo']));
  assert.equal((await syncPane('w1:p1')).skipped, 'no_session');
});

test('ignores panes without a supported agent', async () => {
  const box = sandbox({ 'pane get': pane(undefined), 'pane list': { panes: [{ pane_id: 'w1:p1', agent: 'vim' }] } });
  assert.equal((await syncPane('w1:p1')).skipped, 'unsupported_agent');
  assert.deepEqual(await syncAll(), []);
  assert.equal(
    box.calls().some(call => call.startsWith('pane process-info')),
    false,
  );
});

test('parses plugin events and ignores anything else', () => {
  const event = (name, data) => parseEvent(JSON.stringify({ event: name, data: { pane_id: 'w1:p1', ...data } }));
  assert.deepEqual(event('pane.agent_detected'), { paneId: 'w1:p1', detected: true });
  assert.deepEqual(event('pane_agent_status_changed'), { paneId: 'w1:p1', detected: false });
  assert.deepEqual(event('pane.agent_status_changed', { agent: 'codex' }), { paneId: 'w1:p1', detected: false });
  assert.equal(event('pane.closed'), null);
  assert.equal(event('pane.agent_detected', { agent: 'pi' }), null);
  assert.equal(event('pane.agent_detected', { agent: 'claude', released: true }), null);
  assert.equal(parseEvent('not json'), null);
  assert.equal(parseEvent(''), null);
});

test('checks that Herdr will run reported resume commands', () => {
  process.env.HERDR_CONFIG_PATH = path.join(sandbox().dir, 'config.toml');
  for (const [content, enabled] of [
    ['onboarding = false\n', true],
    ['[session]\nresume_agents_on_restore = false\n', false],
    ['session.resume_agents_on_restore = false\n', false],
    ['[session]\nresume_agents_on_restore = true\n', true],
    ['[ui]\nresume_agents_on_restore = false\n', true],
  ]) {
    fs.writeFileSync(process.env.HERDR_CONFIG_PATH, content);
    assert.equal(nativeResumeEnabled(), enabled, content);
  }
});
