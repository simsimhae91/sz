#!/usr/bin/env node
// Before a tool of the openai-image server is called: each picture it makes is billed to the owner's OpenAI API
// key. Agents working side by side can make many in one evening. So pictures are made only on a
// subscription they already pay for (codex signed in with ChatGPT, through `sz-image make`), never through an API
// that bills for each one. Inside a project of theirs (one with a .sz folder) the call is refused and the way on
// the subscription is named. Outside one, or when the owner has set SZ_PAID_IMAGES=1, nothing is said. A call
// this hook cannot read is let through: it never blocks on its own errors.
// Exit 2 refuses the call and says why.
import { inProject } from './shell.mjs';

try {
  if (process.env.SZ_PAID_IMAGES === '1') process.exit(0);
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const call = JSON.parse(input);
  const cwd = call?.cwd ?? process.cwd();
  if (typeof cwd !== 'string' || !inProject(cwd)) process.exit(0);
} catch {
  process.exit(0);
}

process.stderr.write(`Not called: this tool bills the owner's OpenAI API key for each image it makes. In this project pictures are made only on the subscription the owner already pays for (codex signed in with ChatGPT), never through an API that bills per image.
Make it on the subscription, started in the background (one picture takes one to three minutes) while you go on working:
  sz-image make --prompt "<what it shows and what it is for>" --out <path>.png [--size WxH] [--edit <img>] [--subject-ref <img>] [--style-ref <img>] [--allow-text] [--transparent]
codex keeps what it makes in ~/.codex, so run it outside the session's command sandbox. If the owner asked for exactly this tool, they set SZ_PAID_IMAGES=1 themselves.
`);
process.exit(2);
