#!/usr/bin/env node
// SessionStart: what can be used here and what stands in its way, put in front of every session, in whichever
// directory the plugin is on. Two pages, shown as they are written: the commands of this plugin
// (lifecycles/refs/tools.md) and what is on this computer ($SZ_TOOLS_FILE, or ~/.studio-zero/tools.md), which every
// project on it shares and no repository holds. A page the session has to open was opened by 9 sessions of 24. The
// agents a session starts are not told a second time: the session hands on what they need, and the page would cost
// each of them 2,500 tokens (docs/runs/2026-12-24-tools-record.md). A resumed session still has it.
// It refuses nothing, and a call it cannot read goes on without it.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHELF = join(dirname(fileURLToPath(import.meta.url)), '..', 'lifecycles');
const OWN = '~/.studio-zero/tools.md';
const HERE = process.env.SZ_TOOLS_FILE ? resolve(process.env.SZ_TOOLS_FILE) : join(homedir(), '.studio-zero', 'tools.md');
const MOST = 9_500; // Claude Code shows 10,000 characters of what a hook adds, and only a file path beyond that

function page(path) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    return error.code === 'ENOENT' ? '' : `${path} 를 읽지 못했다 (${error.code})`;
  }
}

function told() {
  const pages = [page(join(SHELF, 'refs', 'tools.md')), page(HERE)].filter(Boolean).join('\n\n');
  const text = pages.replaceAll(/`refs\/(?=[\w-]+\.md`)/g, () => `\`${SHELF}/refs/`).replaceAll(OWN, () => HERE); // a path may hold a `$`
  if (text.length <= MOST) return text;
  const kept = text.slice(0, text.lastIndexOf('\n', MOST - HERE.length - 20));
  return `${kept}\n… ${text.slice(kept.length + 1).split('\n').length}줄 더: ${HERE}`;
}

try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const call = JSON.parse(input);
  const text = call.hook_event_name === 'SessionStart' ? told() : '';
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
} catch {
  // without this page a session works as it did before
}
