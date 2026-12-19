import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AGENTS, launchInfo, readProcArgv, socketRequest, tryOrNull } from './core.js';

const HC_AGENTS = new Set(['claude', 'codex', 'pi']);
const HOOK_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'Stop']);
const base64 = value => Buffer.from(value, 'utf8').toString('base64');
const protocolCommand = text =>
  Boolean(text) && !/\p{Cc}/u.test(text) && (path.isAbsolute(text) || (!text.startsWith('-') && !/[\\/]/.test(text)));

function osc7577Problem(argv, cwd) {
  if (!Array.isArray(argv) || argv.length === 0) return 'empty argv';
  if (argv.length > 64) return 'more than 64 arguments';
  if (argv.some(arg => typeof arg !== 'string' || /\p{Cc}/u.test(arg)))
    return 'an argument contains a control character';
  if (!protocolCommand(argv[0])) return 'argv[0] is not a command';
  if (cwd !== undefined && cwd !== null && (typeof cwd !== 'string' || !path.isAbsolute(cwd) || /\p{Cc}/u.test(cwd)))
    return 'invalid cwd';
  return null;
}

function buildOsc7577({ pid, argv, cwd, token, now = Date.now() }) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof token !== 'string' || !token || osc7577Problem(argv, cwd))
    return null;
  const fields = [`pid=${pid}`, `time=${Math.floor(now / 1000)}`, `argv=${argv.map(base64).join(',')}`];
  if (cwd) fields.push(`cwd=${base64(cwd)}`);
  const body = fields.join(':');
  const mac = crypto.createHash('sha256').update(body).update(':').update(token).digest('hex');
  const full = `${body}:mac=${mac}`;
  return Buffer.byteLength(full) + 9 > 8192 ? null : `\x1b]7577;${full}\x1b\\`;
}

function writeOsc7577(frame, { pid, write } = {}) {
  if (typeof write === 'function') return Boolean(write(frame));
  const targets = ['/dev/tty', ...(Number.isInteger(pid) ? [`/proc/${pid}/fd/1`, `/proc/${pid}/fd/2`] : [])];
  for (const target of targets) {
    try {
      const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_APPEND);
      try {
        fs.writeSync(fd, frame);
        return true;
      } finally {
        tryOrNull(() => fs.closeSync(fd));
      }
    } catch {}
  }
  return false;
}

function rpc(socketPath, method, params, timeoutMs = 1000) {
  return socketRequest(socketPath, { jsonrpc: '2.0', id: 1, method, params }, timeoutMs);
}

async function ensureKeep(env, deps = {}) {
  const call = deps.rpc || rpc;
  const response = await call(env.HC_TERMINAL_SOCKET, 'terminal.keep', { terminal: env.HC_TERMINAL_ID, keep: true });
  return response?.error ? { ok: false, error: response.error } : { ok: true, result: response?.result };
}

function parentPid(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    if (end >= 0) {
      const parent = Number(stat.slice(end + 2).split(' ')[1]);
      if (Number.isInteger(parent) && parent > 0) return parent;
    }
  } catch {}
  if (process.platform !== 'darwin') return null;
  const result = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 });
  const parent = Number(result.stdout.trim());
  return result.status === 0 && Number.isInteger(parent) && parent > 0 ? parent : null;
}

function ancestorPids(startPid) {
  const pids = [];
  for (
    let pid = startPid;
    Number.isInteger(pid) && pid > 1 && !pids.includes(pid) && pids.length < 64;
    pid = parentPid(pid)
  ) {
    pids.push(pid);
  }
  return pids;
}

function findAgentLaunch(agent, { ancestors = [], facts, readArgv = readProcArgv } = {}) {
  const foreground = facts?.foreground;
  if (Number.isInteger(foreground?.pid) && ancestors.includes(foreground.pid) && Array.isArray(foreground.argv)) {
    const launch = launchInfo(agent, foreground.argv);
    if (launch) return { pid: foreground.pid, argv: foreground.argv, launch };
  }
  for (const pid of ancestors) {
    const argv = readArgv(pid);
    const launch = argv && launchInfo(agent, argv);
    if (launch) return { pid, argv, launch };
  }
  return null;
}

function sessionIdFromHook(input) {
  if (typeof input?.session_id === 'string' && input.session_id.trim()) return input.session_id.trim();
  if (typeof input?.transcript_path !== 'string') return null;
  return input.transcript_path.match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi)?.at(-1) ?? null;
}

function savedFromHook(agent, input, sessionId) {
  if (typeof input?.transcript_path === 'string' && path.isAbsolute(input.transcript_path))
    return fs.existsSync(input.transcript_path);
  return Boolean(AGENTS[agent].sessionExists(sessionId));
}

async function deliver(agent, pid, argv, session, env, deps) {
  const frame = buildOsc7577({ pid, argv, token: env.OSC7577_TOKEN, now: deps.now });
  if (!frame) return { skipped: 'invalid_argv', agent, pid, session, argv };
  const keeping = deps.keep === false ? Promise.resolve(null) : ensureKeep(env, deps);
  const written = writeOsc7577(frame, { pid, write: deps.write });
  const kept = await keeping;
  return { reported: true, agent, pid, session, argv, kept: kept === null ? null : kept.ok, written };
}

async function handleHook(agent, input, deps = {}) {
  const env = deps.env || process.env;
  if (!HC_AGENTS.has(agent)) return { skipped: 'unsupported_agent' };
  if (!env.OSC7577_TOKEN || !env.HC_TERMINAL_ID) return { skipped: 'not_hc' };
  if (typeof input?.hook_event_name === 'string' && input.hook_event_name && !HOOK_EVENTS.has(input.hook_event_name)) {
    return { skipped: 'event' };
  }
  if (input?.agent_id) return { skipped: 'subagent' };
  const sessionId = sessionIdFromHook(input);
  if (!sessionId) return { skipped: 'no_session' };
  if (agent === 'codex' && env.CODEX_THREAD_ID && env.CODEX_THREAD_ID !== sessionId)
    return { skipped: 'inherited_session' };
  const ancestors = deps.ancestors || ancestorPids(deps.pid ?? process.pid);
  let found = findAgentLaunch(agent, { ancestors, facts: deps.facts, readArgv: deps.readArgv });
  if (!found && deps.facts === undefined) {
    const response = await (deps.rpc || rpc)(env.HC_TERMINAL_SOCKET, 'terminal.get', { terminal: env.HC_TERMINAL_ID });
    found = findAgentLaunch(agent, { ancestors, facts: response?.result, readArgv: deps.readArgv });
  }
  if (!found) return { skipped: 'no_process' };
  const spec = AGENTS[agent];
  const saved = savedFromHook(agent, input, sessionId);
  const argv = saved ? spec.resume(found.launch.flags, sessionId) : spec.restart(found.launch.flags, sessionId);
  return deliver(agent, found.pid, argv, sessionId, env, deps);
}

function piLaunchInfo(argv) {
  const direct = launchInfo('pi', argv);
  if (direct) return direct;
  for (let index = 1; index < Math.min(argv.length, 4); index += 1) {
    const candidate = String(argv[index] || '');
    if (!/\.(?:c?js|mjs|ts)$/i.test(candidate) && !/pi-coding-agent/.test(candidate)) continue;
    const retried = launchInfo('pi', ['pi', ...argv.slice(index + 1)]);
    if (retried) return retried;
  }
  return null;
}

async function reportPiSession(ctx = {}, deps = {}) {
  const env = deps.env || process.env;
  if (!env.OSC7577_TOKEN || !env.HC_TERMINAL_ID) return { skipped: 'not_hc' };
  const rawFile = tryOrNull(() => ctx.sessionManager?.getSessionFile?.());
  const sessionFile = typeof rawFile === 'string' && rawFile ? path.resolve(rawFile) : null;
  if (!sessionFile) return { skipped: 'no_session' };
  const launch = piLaunchInfo(deps.argv || readProcArgv(process.pid) || process.argv);
  if (!launch) return { skipped: 'not_interactive' };
  return deliver('pi', process.pid, ['pi', ...launch.flags, '--session', sessionFile], sessionFile, env, deps);
}

export {
  ancestorPids,
  buildOsc7577,
  ensureKeep,
  findAgentLaunch,
  handleHook,
  osc7577Problem,
  parentPid,
  piLaunchInfo,
  reportPiSession,
  rpc,
  sessionIdFromHook,
  writeOsc7577,
};
