#!/usr/bin/env node
import fs from 'node:fs';

const agent = process.argv[2];
if ((agent === 'claude' || agent === 'codex') && process.env.OSC7577_TOKEN && process.env.HC_TERMINAL_ID) {
  let input = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (raw.trim()) input = JSON.parse(raw);
  } catch {}
  try {
    const { handleHook } = await import('./hc-lib.js');
    const result = await handleHook(agent, input);
    if (process.env.HERDR_DURABLE_DEBUG && result) console.error(JSON.stringify(result));
  } catch (error) {
    if (process.env.HERDR_DURABLE_DEBUG) console.error(error?.stack || String(error));
  }
}
