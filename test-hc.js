import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  ancestorPids,
  buildOsc7577,
  ensureKeep,
  findAgentLaunch,
  handleHook,
  osc7577Problem,
  piLaunchInfo,
  reportPiSession,
  rpc,
  sessionIdFromHook,
} from './hc-lib.js';
import piExtension from './hc-pi.js';
import { hookCommand, installHooks, uninstallHooks } from './hc-install.js';

const temp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-durable-hc-' + prefix + '-'));
const touch = (file, content = '') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

function decodeFrame(frame) {
  assert.ok(frame.startsWith('\x1b]7577;'));
  assert.ok(frame.endsWith('\x1b\\'));
  const body = frame.slice(7, -2);
  const macAt = body.lastIndexOf(':mac=');
  assert.ok(macAt > 0);
  const data = body.slice(0, macAt);
  const fields = Object.fromEntries(
    data.split(':').map(pair => {
      const at = pair.indexOf('=');
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
  const decode = value => Buffer.from(value, 'base64').toString('utf8');
  return {
    data,
    mac: body.slice(macAt + 5),
    pid: Number(fields.pid),
    time: Number(fields.time),
    argv: fields.argv?.split(',').map(decode),
    cwd: fields.cwd === undefined ? undefined : decode(fields.cwd),
  };
}
const mac = (data, token) => crypto.createHash('sha256').update(data).update(':').update(token).digest('hex');

test('builds an authenticated OSC 7577 report herdr-core accepts', () => {
  const token = '0123456789abcdef0123456789abcdef';
  const now = 1_795_543_200_123;
  const argv = ['claude', '--dangerously-skip-permissions', '--model', 'opus', '--resume', 'sess-1'];
  const report = decodeFrame(buildOsc7577({ pid: 74877, argv, cwd: '/home/user/project', token, now }));
  assert.equal(report.pid, 74877);
  assert.equal(report.time, 1_795_543_200);
  assert.deepEqual(report.argv, argv);
  assert.equal(report.cwd, '/home/user/project');
  assert.equal(report.mac, mac(report.data, token));
  const noCwd = decodeFrame(buildOsc7577({ pid: 1, argv: ['pi', '--session', '/tmp/s.jsonl'], token, now }));
  assert.equal(noCwd.cwd, undefined);
  assert.deepEqual(noCwd.argv, ['pi', '--session', '/tmp/s.jsonl']);
});

test('rejects reports the protocol or herdr-core would refuse', () => {
  assert.equal(osc7577Problem(['claude', '--resume', 'abc']), null);
  assert.equal(osc7577Problem(['/usr/bin/node', '/x/cli.js', 'a b']), null);
  assert.match(osc7577Problem(['', 'x']), /command/);
  assert.match(osc7577Problem(['./claude', 'x']), /command/);
  assert.match(osc7577Problem(['claude', 'a\nb']), /control/);
  assert.match(osc7577Problem([...Array(65).fill('x')]), /64/);
  assert.match(osc7577Problem(['claude'], 'relative'), /cwd/);
  assert.equal(
    buildOsc7577({ pid: 1, argv: ['claude', "it's"], token: 'token' }),
    buildOsc7577({ pid: 1, argv: ['claude', "it's"], token: 'token' }),
  );
  assert.equal(buildOsc7577({ pid: 1, argv: ['claude'], token: '' }), null);
  assert.equal(buildOsc7577({ pid: 1, argv: ['claude', 'x'.repeat(9000)], token: 'token' }), null);
  assert.equal(buildOsc7577({ pid: 0, argv: ['claude'], token: 'token' }), null);
});

test('runs the real hc rpc wire shape against a socket', async () => {
  const dir = temp('rpc');
  const socket = path.join(dir, 'core.sock');
  const received = [];
  const server = net.createServer(connection => {
    let buffer = '';
    connection.setEncoding('utf8');
    connection.on('data', chunk => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      received.push(request);
      connection.write(
        JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { keep: true, terminal: request.params.terminal } }) +
          '\n',
      );
    });
  });
  await new Promise(resolve => server.listen(socket, resolve));
  try {
    const response = await rpc(socket, 'terminal.keep', { terminal: 't7', keep: true });
    assert.deepEqual(response.result, { keep: true, terminal: 't7' });
    assert.deepEqual(received[0], {
      jsonrpc: '2.0',
      id: 1,
      method: 'terminal.keep',
      params: { terminal: 't7', keep: true },
    });
    assert.equal((await ensureKeep({ HC_TERMINAL_SOCKET: socket, HC_TERMINAL_ID: 't7' })).ok, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const env = { OSC7577_TOKEN: 'hook-token', HC_TERMINAL_ID: 't7', HC_TERMINAL_SOCKET: '/tmp/does-not-exist.sock' };
function deps(capture, extra = {}) {
  const calls = [];
  return {
    env,
    now: 1_795_543_200_000,
    calls,
    write: frame => {
      capture.frame = frame;
      return true;
    },
    rpc: async (socket, method, params) => {
      calls.push({ socket, method, params });
      return { result: { keep: true } };
    },
    ...extra,
  };
}

test('reports Claude resume commands with the launch flags and current session', async () => {
  const project = temp('claude');
  const transcript = touch(path.join(project, 'sess-1.jsonl'), '{}\n');
  const capture = {};
  const options = deps(capture, {
    ancestors: [900, 555, 1],
    readArgv: pid => (pid === 555 ? ['claude', '--dangerously-skip-permissions', '--model', 'opus'] : null),
  });
  const result = await handleHook(
    'claude',
    { hook_event_name: 'SessionStart', session_id: 'sess-1', transcript_path: transcript },
    options,
  );
  assert.equal(result.reported, true);
  assert.equal(result.pid, 555);
  assert.equal(result.kept, true);
  assert.deepEqual(result.argv, ['claude', '--dangerously-skip-permissions', '--model', 'opus', '--resume', 'sess-1']);
  const report = decodeFrame(capture.frame);
  assert.equal(report.pid, 555);
  assert.deepEqual(report.argv, result.argv);
  assert.equal(report.cwd, undefined);
  assert.equal(report.mac, mac(report.data, env.OSC7577_TOKEN));
  assert.deepEqual(options.calls, [
    { socket: env.HC_TERMINAL_SOCKET, method: 'terminal.keep', params: { terminal: 't7', keep: true } },
  ]);
  fs.rmSync(project, { recursive: true, force: true });
});

test('starts a named Claude session when the transcript is not saved yet', async () => {
  const project = temp('claude-new');
  const capture = {};
  const options = deps(capture, {
    ancestors: [901, 556, 1],
    facts: { foreground: { pid: 556, argv: ['claude', '--dangerously-skip-permissions'], cwd: project } },
  });
  const result = await handleHook(
    'claude',
    {
      hook_event_name: 'SessionStart',
      session_id: '11111111-1111-4111-8111-111111111111',
      transcript_path: path.join(project, 'missing.jsonl'),
    },
    options,
  );
  assert.equal(result.reported, true);
  assert.deepEqual(result.argv, [
    'claude',
    '--dangerously-skip-permissions',
    '--session-id',
    '11111111-1111-4111-8111-111111111111',
  ]);
  fs.rmSync(project, { recursive: true, force: true });
});

test('reports Codex resume commands and falls back to a fresh launch without a rollout', async () => {
  const project = temp('codex');
  const id = '01a1e775-d57d-7bb1-b899-4f42050f326f';
  const rollout = touch(path.join(project, 'rollout-2026-11-23T10-00-00-' + id + '.jsonl'), '{}\n');
  const flags = ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox'];
  let capture = {};
  const facts = { foreground: { pid: 557, argv: ['/opt/codex', ...flags], cwd: project } };
  let result = await handleHook(
    'codex',
    { hook_event_name: 'Stop', session_id: id, transcript_path: rollout },
    deps(capture, { ancestors: [902, 557, 1], facts }),
  );
  assert.deepEqual(result.argv, ['codex', ...flags, 'resume', id]);
  assert.equal(decodeFrame(capture.frame).pid, 557);
  capture = {};
  result = await handleHook(
    'codex',
    { hook_event_name: 'SessionStart', session_id: id, transcript_path: path.join(project, 'missing-rollout.jsonl') },
    deps(capture, { ancestors: [902, 557, 1], facts }),
  );
  assert.deepEqual(result.argv, ['codex', ...flags]);
  fs.rmSync(project, { recursive: true, force: true });
});

test('reads the launch argv from ancestors when terminal facts are absent', async () => {
  const capture = {};
  const options = deps(capture, {
    ancestors: [903, 558, 1],
    facts: null,
    readArgv: pid =>
      pid === 558
        ? ['/usr/bin/node', '/usr/local/bin/codex', '--no-daemon', 'resume', '01a1e775-d57d-7bb1-b899-4f42050f326f']
        : null,
  });
  const result = await handleHook(
    'codex',
    {
      hook_event_name: 'SessionStart',
      session_id: '01a1e775-d57d-7bb1-b899-4f42050f326f',
      transcript_path: '/tmp/missing-rollout.jsonl',
    },
    options,
  );
  assert.equal(result.reported, true);
  assert.equal(result.pid, 558);
  assert.deepEqual(result.argv, ['codex', '--no-daemon']);
});

test('queries terminal facts only when ancestors do not identify the agent', async () => {
  const capture = {};
  const options = deps(capture, {
    ancestors: [904, 559, 1],
    facts: undefined,
    readArgv: () => null,
    rpc: async (socket, method, params) => {
      options.calls.push({ socket, method, params });
      return method === 'terminal.get'
        ? { result: { foreground: { pid: 559, argv: ['claude', '--model', 'opus'], cwd: '/' } } }
        : { result: { keep: true } };
    },
  });
  const result = await handleHook(
    'claude',
    {
      hook_event_name: 'SessionStart',
      session_id: 'sess-2',
      transcript_path: '/tmp/herdr-durable-missing.jsonl',
    },
    options,
  );
  assert.deepEqual(result.argv, ['claude', '--model', 'opus', '--session-id', 'sess-2']);
  assert.deepEqual(
    options.calls.map(call => call.method),
    ['terminal.get', 'terminal.keep'],
  );
});

test('ignores hooks outside hc, subagents and other events', async () => {
  const base = {
    ancestors: [1],
    facts: null,
    write: () => {
      throw new Error('must not write');
    },
    rpc: async () => ({ result: {} }),
  };
  assert.equal((await handleHook('claude', { session_id: 'x' }, { ...base, env: {} })).skipped, 'not_hc');
  assert.equal(
    (await handleHook('claude', { session_id: 'x', agent_id: 'sub' }, { ...base, env })).skipped,
    'subagent',
  );
  assert.equal(
    (await handleHook('claude', { session_id: 'x', hook_event_name: 'PreToolUse' }, { ...base, env })).skipped,
    'event',
  );
  assert.equal(
    (
      await handleHook(
        'codex',
        {
          session_id: 'child',
          transcript_path: '/tmp/x-01a1e775-d57d-7bb1-b899-4f42050f326f.jsonl',
        },
        { ...base, env: { ...env, CODEX_THREAD_ID: 'parent' } },
      )
    ).skipped,
    'inherited_session',
  );
  assert.equal(
    sessionIdFromHook({ transcript_path: '/x/rollout-2026-a-01a1e775-d57d-7bb1-b899-4f42050f326f.jsonl' }),
    '01a1e775-d57d-7bb1-b899-4f42050f326f',
  );
});

test('prefers the agent launch whose pid is an ancestor and ignores unrelated foreground processes', () => {
  const facts = { foreground: { pid: 9, argv: ['claude'], cwd: '/' } };
  const ignored = findAgentLaunch('claude', {
    ancestors: [10, 11, 1],
    facts,
    readArgv: pid => (pid === 11 ? ['claude', '--model', 'opus'] : null),
  });
  assert.equal(ignored.pid, 11);
  assert.deepEqual(ignored.launch.flags, ['--model', 'opus']);
  const preferred = findAgentLaunch('claude', {
    ancestors: [10, 11, 1],
    facts: { foreground: { pid: 11, argv: ['claude', '--model', 'sonnet'], cwd: '/' } },
    readArgv: () => ['claude', '--model', 'ignored'],
  });
  assert.equal(preferred.pid, 11);
  assert.deepEqual(preferred.launch.flags, ['--model', 'sonnet']);
  assert.ok(ancestorPids(process.pid).includes(process.pid));
});

test('Pi sessions resume by file path and keep their launch flags', async () => {
  const project = temp('pi');
  const sessionFile = path.join(project, 'sessions', '2026_session.jsonl');
  const processArgv = [
    '/usr/bin/node',
    '/home/simple/.pi/agent/install/releases/1.6.0/node_modules/.bin/pi',
    '--provider',
    'magpie',
    '--model',
    'tokenhub/hy4',
    '--thinking',
    'high',
    '--session',
    'old-session',
    '--name',
    'old name',
    'do work',
  ];
  const launch = piLaunchInfo(processArgv);
  assert.deepEqual(launch.flags, ['--provider', 'magpie', '--model', 'tokenhub/hy4', '--thinking', 'high']);
  const capture = {};
  const options = deps(capture, { argv: processArgv });
  const result = await reportPiSession(
    {
      mode: 'tui',
      cwd: project,
      sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => 'session-id' },
    },
    options,
  );
  assert.equal(result.reported, true);
  assert.deepEqual(result.argv, [
    'pi',
    '--provider',
    'magpie',
    '--model',
    'tokenhub/hy4',
    '--thinking',
    'high',
    '--session',
    sessionFile,
  ]);
  const report = decodeFrame(capture.frame);
  assert.equal(report.pid, process.pid);
  assert.deepEqual(report.argv, result.argv);
  assert.equal(result.kept, true);
  const handlers = {};
  piExtension(
    {
      on: (name, handler) => {
        handlers[name] = handler;
      },
    },
    { env, argv: processArgv, rpc: options.rpc, write: options.write, now: 1 },
  );
  assert.ok(handlers.session_start);
  await handlers.session_start({}, { mode: 'print', sessionManager: { getSessionFile: () => sessionFile } });
  await handlers.session_start(
    {},
    { mode: 'tui', cwd: project, sessionManager: { getSessionFile: () => sessionFile } },
  );
  piExtension(
    {
      on: () => {
        throw new Error('must not register');
      },
    },
    { env: {} },
  );
  fs.rmSync(project, { recursive: true, force: true });
});

test('Pi ignores ephemeral sessions without a session file', async () => {
  assert.equal(
    (await reportPiSession({ sessionManager: { getSessionFile: () => undefined } }, { env })).skipped,
    'no_session',
  );
});

test('installs and removes hooks without touching existing Herdr entries', () => {
  const dir = temp('install');
  const testEnv = {
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    CODEX_HOME: path.join(dir, 'codex'),
    PI_CODING_AGENT_DIR: path.join(dir, 'pi'),
  };
  const claudeFile = path.join(testEnv.CLAUDE_CONFIG_DIR, 'settings.json');
  touch(
    claudeFile,
    JSON.stringify(
      {
        hooks: {
          SessionStart: [
            {
              matcher: '^(startup|resume|clear|compact|fork)$',
              hooks: [
                { type: 'command', command: "bash '/home/u/.claude/hooks/herdr-agent-state.sh' session", timeout: 10 },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  const codexFile = path.join(testEnv.CODEX_HOME, 'hooks.json');
  touch(
    codexFile,
    JSON.stringify(
      {
        hooks: {
          SessionStart: [
            {
              hooks: [{ command: "bash '/home/u/.codex/herdr-agent-state.sh' session", timeout: 10, type: 'command' }],
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  const installed = installHooks(testEnv);
  assert.equal(installed.claude.command, hookCommand('claude', testEnv));
  assert.match(installed.claude.command, /^sh -c .*hc-durable\.js' claude$/);
  const claude = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  assert.equal(claude.hooks.SessionStart.length, 2);
  assert.equal(claude.hooks.Stop.length, 1);
  assert.match(claude.hooks.SessionStart[0].hooks[0].command, /herdr-agent-state\.sh/);
  assert.match(claude.hooks.SessionStart[1].hooks[0].command, /hc-durable\.js' claude$/);
  assert.equal(claude.hooks.Stop[0].hooks[0].type, 'command');
  const codex = JSON.parse(fs.readFileSync(codexFile, 'utf8'));
  assert.equal(codex.hooks.SessionStart.length, 2);
  assert.equal(codex.hooks.Stop.length, 1);
  assert.match(codex.hooks.SessionStart[0].hooks[0].command, /herdr-agent-state\.sh/);
  assert.match(installed.pi.file, /hc-durable\.js$/);
  assert.match(fs.readFileSync(installed.pi.file, 'utf8'), /hc-pi\.js/);
  const skipped = spawnSync('sh', ['-c', installed.claude.command], {
    input: '',
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(skipped.status, 0);
  installHooks(testEnv);
  const claudeAgain = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  assert.equal(claudeAgain.hooks.SessionStart.length, 2);
  assert.equal(claudeAgain.hooks.Stop.length, 1);
  uninstallHooks(testEnv);
  const claudeAfter = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  assert.equal(claudeAfter.hooks.SessionStart.length, 1);
  assert.equal(claudeAfter.hooks.Stop, undefined);
  assert.match(claudeAfter.hooks.SessionStart[0].hooks[0].command, /herdr-agent-state\.sh/);
  const codexAfter = JSON.parse(fs.readFileSync(codexFile, 'utf8'));
  assert.equal(codexAfter.hooks.SessionStart.length, 1);
  assert.equal(codexAfter.hooks.Stop, undefined);
  assert.equal(fs.existsSync(installed.pi.file), false);
  const legacy = path.join(testEnv.PI_CODING_AGENT_DIR, 'extensions', 'herdr-durable-hc.js');
  touch(legacy, 'export { default } from "file:///x/hc-pi.js";\n');
  installHooks(testEnv);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(installed.pi.file), true);
  uninstallHooks(testEnv);
  const foreign = path.join(testEnv.PI_CODING_AGENT_DIR, 'extensions', 'hc-durable.js');
  touch(foreign, 'export default function () {}\n');
  assert.equal(uninstallHooks(testEnv).pi.removed, false);
  assert.equal(fs.existsSync(foreign), true);
  fs.rmSync(dir, { recursive: true, force: true });
});
