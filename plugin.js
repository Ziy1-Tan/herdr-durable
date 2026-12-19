#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as core from './core.js';

const {
  agentProcess,
  isMain,
  launchInfo,
  parseLaunchArgs,
  processArgv,
  readProcArgv,
  resumeArgv,
  resumeArgvProblem,
  socketRequest,
  tryOrNull,
} = core;
const AGENTS = { claude: core.AGENTS.claude, codex: core.AGENTS.codex };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function cli(args) {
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

async function api(method, params, args) {
  if (process.env.HERDR_SOCKET_PATH) {
    const response = await socketRequest(
      process.env.HERDR_SOCKET_PATH,
      { id: 'herdr-durable:' + Date.now(), method, params },
      5_000,
    );
    if (typeof response.error !== 'string') {
      if (response.error)
        throw new Error(
          'herdr ' + args.slice(0, 2).join(' ') + ': ' + String(response.error.message || response.error.code).trim(),
        );
      return response.result ?? null;
    }
  }
  return cli(args);
}

async function syncPane(paneId) {
  const pane = (await api('pane.get', { pane_id: paneId }, ['pane', 'get', paneId]))?.pane;
  const agent = pane?.agent;
  if (!Object.hasOwn(AGENTS, agent)) return { pane_id: paneId, skipped: 'unsupported_agent' };
  const info = await api('pane.process_info', { pane_id: paneId }, ['pane', 'process-info', '--pane', paneId]);
  const proc = agentProcess(info?.process_info, agent);
  if (!proc) return { pane_id: paneId, agent, skipped: 'no_process', retry: true };
  const launch = launchInfo(agent, processArgv(proc));
  if (!launch) return { pane_id: paneId, agent, skipped: 'not_interactive' };
  const reported = pane.agent_session;
  const session =
    reported?.source === 'herdr:' + agent && reported.agent === agent && reported.kind === 'id' && reported.value
      ? reported.value
      : launch.session;
  if (!session) return { pane_id: paneId, agent, skipped: 'no_session', retry: true };
  const argv = resumeArgv(agent, launch.flags, session);
  const problem = resumeArgvProblem(argv);
  if (problem) return { pane_id: paneId, agent, skipped: 'invalid_argv', error: problem };
  const seq = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
  await api(
    'pane.report_agent_session',
    {
      pane_id: paneId,
      source: 'plugin:herdr-durable',
      agent,
      seq: Number(seq),
      resume_argv: argv,
    },
    [
      'pane',
      'report-agent-session',
      paneId,
      '--source',
      'plugin:herdr-durable',
      '--agent',
      agent,
      '--seq',
      String(seq),
      '--',
      ...argv,
    ],
  );
  return { pane_id: paneId, agent, reported: argv };
}

async function syncPaneUntilSettled(paneId, waitMs) {
  const deadline = Date.now() + waitMs;
  let delay = 50;
  for (;;) {
    let outcome;
    try {
      outcome = await syncPane(paneId);
    } catch (error) {
      outcome = { pane_id: paneId, error: error.message, retry: true };
    }
    if (!outcome.retry || Date.now() >= deadline) {
      delete outcome.retry;
      return outcome;
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 500);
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

async function syncAll() {
  const panes = (await api('pane.list', {}, ['pane', 'list']))?.panes || [];
  return Promise.all(
    panes.filter(pane => Object.hasOwn(AGENTS, pane.agent)).map(pane => syncPaneUntilSettled(pane.pane_id, 0)),
  );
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

async function main(mode) {
  if (!nativeResumeEnabled()) {
    if (mode === 'check')
      throw new Error('session.resume_agents_on_restore is false; remove it or set it to true (see README)');
    console.error('herdr-durable: session.resume_agents_on_restore is false, so Herdr will not run resume commands');
    return null;
  }
  if (mode === 'check') return null;
  if (mode === 'sync') return syncAll();
  if (mode !== 'event') throw new Error('usage: node plugin.js check|event|sync');
  const event = parseEvent(process.env.HERDR_PLUGIN_EVENT_JSON);
  return event && syncPaneUntilSettled(event.paneId, event.detected ? 20_000 : 0);
}

if (isMain(import.meta.url)) {
  try {
    const result = await main(process.argv[2]);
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
