import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const words = text => text.split(/\s+/).filter(Boolean);
const INTERPRETERS = new Set(words('node bun deno sh bash zsh dash env python python3'));
const CODEX_SUBCOMMANDS = new Set(
  words(`agents exec e review login logout mcp plugin app-server remote-control app
  completion update doctor sandbox debug apply a queue archive delete migrate-rollouts migrate-nfs-db unarchive cloud exec-server features help`),
);
const PI_SUBCOMMANDS = new Set(words('install remove uninstall update list config auth mcp help'));
const tryOrNull = fn => {
  try {
    return fn();
  } catch {
    return null;
  }
};
const homeDir = (variable, name, sub) => path.join(process.env[variable] || path.join(os.homedir(), name), sub);
const isOption = token => token.length > 1 && token.startsWith('-');
const isMain = moduleUrl =>
  tryOrNull(() => fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(moduleUrl)));

function socketRequest(socketPath, request, timeoutMs = 1000) {
  if (!socketPath) return Promise.resolve({ error: 'no socket' });
  return new Promise(resolve => {
    let socket;
    let settled = false;
    let data = '';
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tryOrNull(() => socket?.destroy());
      resolve(value);
    };
    const timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs);
    const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\${socketPath}` : socketPath;
    try {
      socket = net.createConnection(endpoint);
    } catch (error) {
      finish({ error: error.message });
      return;
    }
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => {
      data += chunk;
      const end = data.indexOf('\n');
      if (end < 0) return;
      try {
        finish(JSON.parse(data.slice(0, end)));
      } catch (error) {
        finish({ error: error.message });
      }
    });
    socket.on('error', error => finish({ error: error.message }));
    socket.on('end', () => finish({ error: 'closed' }));
  });
}

const AGENTS = {
  claude: {
    value: words(`--agent --agents --append-system-prompt --append-system-prompt-file --autocompact
      --debug-file --effort --environment --fallback-model --input-format --json-schema --max-budget-usd
      --model -n --name --output-format --permission-mode --permission-prompts --plugin-dir --plugin-url
      --remote-control-session-name-prefix --session-id --setting-sources --settings --system-prompt
      --system-prompt-file --system-prompt-snapshot`),
    optional: words(
      '-d --debug -r --resume --cloud --from-pr --remote-control --teleport -w --worktree --prompt-suggestions',
    ),
    variadic: words(
      '--add-dir --allowedTools --allowed-tools --betas --disallowedTools --disallowed-tools --file --mcp-config --tools',
    ),
    drop: words(
      '-c --continue -r --resume --session-id --fork-session --from-pr --teleport --cloud --environment -w --worktree --tmux --file',
    ),
    blockers: words('-p --print --bg --background --desktop -h --help -v --version'),
    interactive: () => true,
    resume: (flags, id) => ['claude', ...flags, '--resume', id],
    restart: (flags, id) => ['claude', ...flags, '--session-id', id],
    launchSession: args => optionValue(args, ['--resume', '-r', '--session-id']),
    sessionExists: id =>
      tryOrNull(() => {
        const root = homeDir('CLAUDE_CONFIG_DIR', '.claude', 'projects');
        return fs.readdirSync(root).some(project => fs.existsSync(path.join(root, project, id + '.jsonl')));
      }),
  },
  codex: {
    value: words(`-c --config --enable --disable --remote --remote-auth-token-env -m --model --local-provider
      -p --profile -s --sandbox -C --cd --add-dir -a --ask-for-approval`),
    optional: [],
    variadic: words('-i --image'),
    drop: words('-i --image --worktree --last --all --include-non-interactive'),
    blockers: words('-h --help -V --version'),
    interactive: first =>
      first === undefined || first === 'resume' || first === 'fork' || !CODEX_SUBCOMMANDS.has(first),
    resume: (flags, id) => ['codex', ...flags, 'resume', id],
    restart: flags => ['codex', ...flags],
    launchSession: (args, positionals) =>
      positionals[0] === 'resume' && UUID.test(positionals[1] || '') ? positionals[1] : null,
    sessionExists: id =>
      tryOrNull(() =>
        fs
          .readdirSync(homeDir('CODEX_HOME', '.codex', 'sessions'), { recursive: true })
          .some(file => String(file).endsWith('-' + id + '.jsonl')),
      ),
  },
  pi: {
    value: words(`--provider --model --api-key --system-prompt --append-system-prompt --mode --session --session-id
      --fork --session-dir --name -n --models --tools -t --exclude-tools -xt --thinking --extension -e
      --skill --prompt-template --theme --use-theme --export --tui-mode`),
    optional: words('--list-models'),
    variadic: [],
    drop: words(`-c --continue -r --resume --session --session-id --fork --no-session --session-dir --name -n
      -p --print --mode --export --list-models --help -h --version -v`),
    blockers: words('-p --print --mode --export --list-models --help -h --version -v'),
    interactive: first => first === undefined || !PI_SUBCOMMANDS.has(first),
    resume: (flags, session) => ['pi', ...flags, '--session', session],
    restart: flags => ['pi', ...flags],
    launchSession: args => optionValue(args, ['--session', '--session-id']),
    sessionExists: () => true,
  },
};

for (const spec of Object.values(AGENTS)) {
  spec.arity = new Map(['value', 'optional', 'variadic'].flatMap(kind => spec[kind].map(option => [option, kind])));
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
    else if (arity === 'variadic')
      while (index + 1 < args.length && !isOption(args[index + 1])) option.push(args[++index]);
    if (spec.blockers.includes(name)) blocked = true;
    if (!spec.drop.includes(name)) flags.push(...option);
  }
  return { flags, positionals, blocked };
}

function agentArgIndex(argv, agent) {
  if (!Array.isArray(argv)) return -1;
  for (let index = 0; index < argv.length && index < 4; index += 1) {
    const name = path
      .basename(String(argv[index] || ''))
      .toLowerCase()
      .replace(/\.(exe|cmd|bat|js|mjs|cjs)$/, '');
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

export {
  AGENTS,
  INTERPRETERS,
  UUID,
  agentArgIndex,
  agentProcess,
  homeDir,
  isOption,
  launchInfo,
  optionValue,
  isMain,
  parseLaunchArgs,
  processArgv,
  readProcArgv,
  resumeArgv,
  resumeArgvProblem,
  socketRequest,
  tryOrNull,
};
