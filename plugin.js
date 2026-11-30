#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERPRETERS = new Set(['node', 'bun', 'deno', 'sh', 'bash', 'zsh', 'dash', 'env', 'python', 'python3']);

const tryOrNull = fn => { try { return fn(); } catch { return null; } };
const homeDir = (variable, name, sub) => path.join(process.env[variable] || path.join(os.homedir(), name), sub);

const AGENTS = {
  claude: {
    value: [
      '--agent', '--agents', '--append-system-prompt', '--append-system-prompt-file', '--autocompact',
      '--debug-file', '--effort', '--environment', '--fallback-model', '--input-format', '--json-schema',
      '--max-budget-usd', '--model', '-n', '--name', '--output-format', '--permission-mode',
      '--permission-prompts', '--plugin-dir', '--plugin-url', '--remote-control-session-name-prefix',
      '--session-id', '--setting-sources', '--settings', '--system-prompt', '--system-prompt-file',
      '--system-prompt-snapshot',
    ],
    optional: [
      '-d', '--debug', '-r', '--resume', '--cloud', '--from-pr', '--remote-control', '--teleport',
      '-w', '--worktree', '--prompt-suggestions',
    ],
    variadic: [
      '--add-dir', '--allowedTools', '--allowed-tools', '--betas', '--disallowedTools',
      '--disallowed-tools', '--file', '--mcp-config', '--tools',
    ],
    drop: [
      '-c', '--continue', '-r', '--resume', '--session-id', '--fork-session', '--from-pr', '--teleport',
      '--cloud', '--environment', '-w', '--worktree', '--tmux', '--file',
    ],
    blockers: ['-p', '--print', '--bg', '--background', '--desktop', '-h', '--help', '-v', '--version'],
    interactive: () => true,
    resume: (flags, id) => ['claude', ...flags, '--resume', id],
    restart: (flags, id) => ['claude', ...flags, '--session-id', id],
    launchSession: args => optionValue(args, ['--resume', '-r', '--session-id']),
    sessionExists: id => {
      const root = homeDir('CLAUDE_CONFIG_DIR', '.claude', 'projects');
      return tryOrNull(() => fs.readdirSync(root).some(project => fs.existsSync(path.join(root, project, id + '.jsonl'))));
    },
  },
  codex: {
    value: [
      '-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env', '-m', '--model',
      '--local-provider', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '--add-dir',
      '-a', '--ask-for-approval',
    ],
    optional: [],
    variadic: ['-i', '--image'],
    drop: ['-i', '--image', '--worktree', '--last', '--all', '--include-non-interactive'],
    blockers: ['-h', '--help', '-V', '--version'],
    interactive: first => first === undefined || first === 'resume' || first === 'fork' || !CODEX_SUBCOMMANDS.has(first),
    resume: (flags, id) => ['codex', ...flags, 'resume', id],
    restart: flags => ['codex', ...flags],
    launchSession: (args, positionals) => (positionals[0] === 'resume' && UUID.test(positionals[1] || '') ? positionals[1] : null),
    sessionExists: id => tryOrNull(() => fs.readdirSync(homeDir('CODEX_HOME', '.codex', 'sessions'), { recursive: true })
      .some(file => String(file).endsWith('-' + id + '.jsonl'))),
  },
};

const CODEX_SUBCOMMANDS = new Set([
  'agents', 'exec', 'e', 'review', 'login', 'logout', 'mcp', 'plugin', 'app-server', 'remote-control', 'app',
  'completion', 'update', 'doctor', 'sandbox', 'debug', 'apply', 'a', 'queue', 'archive', 'delete',
  'migrate-rollouts', 'migrate-nfs-db', 'unarchive', 'cloud', 'exec-server', 'features', 'help',
]);

for (const spec of Object.values(AGENTS)) {
  spec.arity = new Map(['value', 'optional', 'variadic'].flatMap(kind => spec[kind].map(option => [option, kind])));
}

const isOption = token => token.length > 1 && token.startsWith('-');

function parseLaunchArgs(agent, args) {
  const spec = AGENTS[agent];
  const flags = [];
  const positionals = [];
  let blocked = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (!isOption(token)) {
      positionals.push(token);
      continue;
    }
    const equals = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = equals > 0 ? token.slice(0, equals) : token;
    const option = [token];
    const arity = equals < 0 && spec.arity.get(name);
    const next = args[index + 1];
    if (arity === 'value' && next !== undefined) option.push(args[++index]);
    else if (arity === 'optional' && next !== undefined && !isOption(next)) option.push(args[++index]);
    else if (arity === 'variadic') while (index + 1 < args.length && !isOption(args[index + 1])) option.push(args[++index]);
    if (spec.blockers.includes(name)) blocked = true;
    if (!spec.drop.includes(name)) flags.push(...option);
  }
  return { flags, positionals, blocked };
}

function agentArgIndex(argv, agent) {
  if (!Array.isArray(argv)) return -1;
  for (let index = 0; index < argv.length && index < 4; index += 1) {
    const name = path.basename(String(argv[index] || '')).toLowerCase().replace(/\.(exe|cmd|bat|js|mjs|cjs)$/, '');
    if (name === agent) return index;
    if (!INTERPRETERS.has(name) && !(index > 0 && argv[index].startsWith('-'))) return -1;
  }
  return -1;
}

function readProcArgv(pid) {
  if (!Number.isInteger(pid)) return null;
  const argv = tryOrNull(() => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean));
  return argv?.length ? argv : null;
}

const processArgv = process => (Array.isArray(process?.argv) ? process.argv : readProcArgv(process?.pid));

function agentProcess(info, agent) {
  const processes = Array.isArray(info?.foreground_processes) ? info.foreground_processes : [];
  const matches = processes.filter(process => agentArgIndex(processArgv(process), agent) >= 0);
  return matches.find(process => process.pid === info.foreground_process_group_id) || matches[0] || null;
}

function launchInfo(agent, argv) {
  const start = agentArgIndex(argv, agent);
  if (start < 0) return null;
  const args = argv.slice(start + 1);
  const { flags, positionals, blocked } = parseLaunchArgs(agent, args);
  if (blocked || !AGENTS[agent].interactive(positionals[0])) return null;
  return { flags, session: AGENTS[agent].launchSession(args, positionals) };
}

function optionValue(args, names) {
  let value = null;
  args.forEach((arg, index) => {
    for (const name of names) {
      if (arg === name && index + 1 < args.length && !isOption(args[index + 1])) value = args[index + 1];
      else if (arg.startsWith(name + '=')) value = arg.slice(name.length + 1);
    }
  });
  return value;
}

function resumeArgvProblem(argv) {
  if (argv.length > 64) return 'more than 64 arguments';
  if (argv.reduce((total, arg) => total + Buffer.byteLength(arg), 0) > 8192) return 'longer than 8 KiB';
  if (argv.some(arg => arg.includes("'"))) return 'an argument contains an apostrophe';
  if (argv.some(arg => /\p{Cc}/u.test(arg))) return 'an argument contains a control character';
  return null;
}

function resumeArgv(agent, flags, sessionId) {
  const spec = AGENTS[agent];
  return spec.sessionExists(sessionId) === false ? spec.restart(flags, sessionId) : spec.resume(flags, sessionId);
}

function herdr(args) {
  const result = spawnSync(process.env.HERDR_BIN_PATH || 'herdr', args, {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const response = tryOrNull(() => JSON.parse(result.stdout));
  if (result.status !== 0 || response?.error) {
    const detail = response?.error?.message || result.stderr || result.stdout || result.error?.message || 'failed';
    throw new Error('herdr ' + args.slice(0, 2).join(' ') + ': ' + String(detail).trim());
  }
  return response?.result ?? null;
}

function syncPane(paneId) {
  const pane = herdr(['pane', 'get', paneId])?.pane;
  const agent = pane?.agent;
  if (!Object.hasOwn(AGENTS, agent)) return { pane_id: paneId, skipped: 'unsupported_agent' };
  const proc = agentProcess(herdr(['pane', 'process-info', '--pane', paneId])?.process_info, agent);
  if (!proc) return { pane_id: paneId, agent, skipped: 'no_process', retry: true };
  const launch = launchInfo(agent, processArgv(proc));
  if (!launch) return { pane_id: paneId, agent, skipped: 'not_interactive' };
  const reported = pane.agent_session;
  const session = reported?.source === 'herdr:' + agent && reported.agent === agent && reported.kind === 'id' && reported.value
    ? reported.value
    : launch.session;
  if (!session) return { pane_id: paneId, agent, skipped: 'no_session', retry: true };
  const argv = resumeArgv(agent, launch.flags, session);
  const problem = resumeArgvProblem(argv);
  if (problem) return { pane_id: paneId, agent, skipped: 'invalid_argv', error: problem };
  const seq = String(BigInt(Date.now()) * 1_000_000n + process.hrtime.bigint() % 1_000_000n);
  herdr(['pane', 'report-agent-session', paneId, '--source', 'plugin:herdr-durable', '--agent', agent, '--seq', seq, '--', ...argv]);
  return { pane_id: paneId, agent, reported: argv };
}

function syncPaneUntilSettled(paneId, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let outcome;
    try {
      outcome = syncPane(paneId);
    } catch (error) {
      outcome = { pane_id: paneId, error: error.message, retry: true };
    }
    if (!outcome.retry || Date.now() >= deadline) {
      delete outcome.retry;
      return outcome;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

function parseEvent(raw) {
  const event = tryOrNull(() => JSON.parse(raw || ''));
  const name = String(event?.event || '').replaceAll('.', '_');
  const data = event?.data;
  if (typeof data?.pane_id !== 'string') return null;
  if (name !== 'pane_agent_detected' && name !== 'pane_agent_status_changed') return null;
  if (data.released || (data.agent != null && !Object.hasOwn(AGENTS, data.agent))) return null;
  return { paneId: data.pane_id, detected: name === 'pane_agent_detected' };
}

function syncAll() {
  const panes = herdr(['pane', 'list'])?.panes || [];
  return panes.filter(pane => Object.hasOwn(AGENTS, pane.agent)).map(pane => syncPaneUntilSettled(pane.pane_id, 0));
}

function nativeResumeEnabled() {
  const file = process.env.HERDR_CONFIG_PATH || path.join(os.homedir(), '.config', 'herdr', 'config.toml');
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  let section = '';
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/\s+#.*$/, '');
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) section = header[1].trim();
    const setting = line.match(/^(session\.)?resume_agents_on_restore\s*=\s*(true|false)$/);
    if (setting && (section === 'session' || (section === '' && setting[1]))) return setting[2] === 'true';
  }
  return true;
}

function main(mode) {
  if (!nativeResumeEnabled()) {
    if (mode === 'check') throw new Error('session.resume_agents_on_restore is false; remove it or set it to true (see README)');
    console.error('herdr-durable: session.resume_agents_on_restore is false, so Herdr will not run resume commands');
    return null;
  }
  if (mode === 'check') return null;
  if (mode === 'sync') return syncAll();
  if (mode !== 'event') throw new Error('usage: node plugin.js check|event|sync');
  const event = parseEvent(process.env.HERDR_PLUGIN_EVENT_JSON);
  return event && syncPaneUntilSettled(event.paneId, event.detected ? 20_000 : 0);
}

if (tryOrNull(() => fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)))) {
  try {
    const result = main(process.argv[2]);
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error('herdr-durable: ' + error.message);
    process.exitCode = 1;
  }
}

export {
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
};
