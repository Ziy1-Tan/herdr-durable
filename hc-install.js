#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from './core.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MANAGED = /(?:^|[\s'"/])hc-(?:hook|durable)\.js['"]?\s+(claude|codex)(?:\s|$)/;
const PI_EXTENSION = 'hc-durable.js';
const LEGACY_PI_EXTENSION = 'herdr-durable-hc.js';
const HOOK_EVENTS = {
  claude: [
    ['SessionStart', '^(startup|resume|clear|compact|fork)$'],
    ['Stop', null],
  ],
  codex: [
    ['SessionStart', null],
    ['Stop', null],
  ],
};
const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

function hookCommand(agent) {
  const guard = 'if [ -n "$OSC7577_TOKEN" ] && [ -n "$HC_TERMINAL_ID" ]; then exec "$0" "$@"; fi';
  return `sh -c ${shellQuote(guard)} ${shellQuote(process.execPath)} ${shellQuote(path.join(ROOT, 'hc-durable.js'))} ${agent}`;
}

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function removeManaged(settings) {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map(group => ({
        ...group,
        hooks: (group?.hooks || []).filter(hook => !MANAGED.test(String(hook?.command || ''))),
      }))
      .filter(group => group.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
}

function addHook(settings, event, matcher, command) {
  settings.hooks ||= {};
  settings.hooks[event] ||= [];
  const hook = { type: 'command', command, timeout: 10 };
  settings.hooks[event].push(matcher ? { matcher, hooks: [hook] } : { hooks: [hook] });
}

function hookFile(agent, env) {
  const root =
    agent === 'claude'
      ? env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
      : env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(root, agent === 'claude' ? 'settings.json' : 'hooks.json');
}

function jsonHooks(agent, env, remove) {
  const file = hookFile(agent, env);
  if (remove && !fs.existsSync(file)) return { file, removed: false };
  const settings = readJson(file, {});
  removeManaged(settings);
  const command = hookCommand(agent);
  if (!remove) for (const [event, matcher] of HOOK_EVENTS[agent]) addHook(settings, event, matcher, command);
  writeJson(file, settings);
  return remove ? { file, removed: true } : { file, command };
}

function piFile(env, name = PI_EXTENSION) {
  const root = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  return path.join(root, 'extensions', name);
}

function removePi(file) {
  if (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('hc-pi.js')) return false;
  fs.unlinkSync(file);
  return true;
}

function installPi(env) {
  const file = piFile(env);
  const source = pathToFileURL(path.join(ROOT, 'hc-pi.js')).href;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  removePi(piFile(env, LEGACY_PI_EXTENSION));
  fs.writeFileSync(file, `export { default } from ${JSON.stringify(source)};\n`);
  return { file };
}

function uninstallPi(env) {
  const file = piFile(env);
  const legacy = piFile(env, LEGACY_PI_EXTENSION);
  const removed = removePi(file);
  const legacyRemoved = removePi(legacy);
  if (!removed && !legacyRemoved) return { file, removed: false, ...(fs.existsSync(file) ? { skipped: true } : {}) };
  return { file, removed: true, ...(legacyRemoved ? { legacy } : {}) };
}

function installHooks(env = process.env) {
  return { claude: jsonHooks('claude', env, false), codex: jsonHooks('codex', env, false), pi: installPi(env) };
}

function uninstallHooks(env = process.env) {
  return { claude: jsonHooks('claude', env, true), codex: jsonHooks('codex', env, true), pi: uninstallPi(env) };
}

function main(args) {
  const action = args[0] || 'install';
  if ((action !== 'install' && action !== 'uninstall') || args.length > 1)
    throw new Error('usage: node hc-install.js [install|uninstall]');
  console.log(JSON.stringify(action === 'install' ? installHooks() : uninstallHooks(), null, 2));
}

if (isMain(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error('herdr-durable: ' + error.message);
    process.exitCode = 1;
  }
}

export { hookCommand, installHooks, uninstallHooks };
