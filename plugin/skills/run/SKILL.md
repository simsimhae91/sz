---
name: run
description: Use only when the owner asks for sz by name (/sz:run, "sz로 …", "sz 절차로") or asks to continue a work that sz already has open in this folder. Starts or continues one piece of work under a lifecycle, a file that says what is made and what has to be true of it. Never starts because a request is merely related; a question is answered as a question.
---

# Run: one piece of work under a lifecycle

A lifecycle says what is made and what has to be true of it before the work is done. How you make it is yours: the order, the tools, subagents, and how much of the path a request of this size needs. The engine is the command `sz` (on PATH) and one hook. It keeps the one thing a working session cannot keep for itself: whether each thing that blocks completion has been seen true, of the version on disk now, by someone other than the one who made it.

## Which way in

Where the owner named no lifecycle, choose by what they asked for and say which you chose. `sz list` shows each one's first line and whether it has been run to the end.

| What the owner asked for | Lifecycle |
|---|---|
| Fix what exists, reshape its structure, or measure how well it does now | `improve` |
| Tune the visual look, lighting, tone, or atmosphere of what exists against a reference | `look` |
| Judge whether something is worth making | `worth` |
| Put a version that exists where people reach it | `release` |
| Make general software that is not for sale | `code` |
| Make something new to sell | the one of `product`, `game`, `novel`, `world`, `concept-art`, `promo-video`, `marketing`, `document` whose first line fits |

Choose `product`, `game`, or another selling lifecycle for something new to sell, and `code` for general software not for sale. `improve`, `look`, `worth` and `release` start only when the owner asks for that kind of work. A request that holds two of these starts with the one that finishes first; say the other in your report as the next piece of work.

If the work involves writing or changing code or scripts, whichever lifecycle you picked (a web page's markup and styles are code), read `refs/code.md` beside the lifecycles before changing files.

- `sz start <name>` starts a work in the current folder; run it at the project's root, before you change anything, because what the work changes is counted from there. A lifecycle file of the owner's own is started by its path (`sz start <path>.md`).
- A folder that already has `.sz/lifecycle.md` keeps its own copy. `sz start` with no name starts the next piece of work under it.
- A work that was under way before sz was started here has the owner's words in Claude Code's session records, not in the ledger. `sz heard <session .jsonl>…` takes in what they typed in this folder, including what they typed while the session was busy; after that those words are theirs for this work like any other. It leaves out a session a program started, because that program gave the session its requests. Use it once, when an existing work is brought under a lifecycle, and only with the records of sessions that were about this work.
- `sz status` shows everything at any time: what blocks, what was looked at and by whom, the recommended path, and the owner's words for this work exactly as they typed them. A very long message is cut short there and says where its whole text is.
- The format is in `LIFECYCLE.md` beside the lifecycles (`sz list` prints the folder).

## What done means

Done is the engine's word: every blocking line has a pass for the files as they are now. Nothing you say makes a line pass, and there is no command for it.

- A `check` line is a command. `sz gate` runs the blocking ones that have no pass for this version and records the exit code. `sz gate <id>` runs any check you name.
- A `judge` line is looked at by someone who did not make the work. Run `sz judge <id>…` as a standalone command starting with `sz judge` (nothing before it and nothing chained onto it; run in the background, because a run takes several minutes and may take thirty) when the work is finished and every editing subagent has stopped (avoiding `LATE` discards), bundling same-stage `must:` judge lines into one `sz judge <id1> <id2>` call when possible: it runs an independent Codex judge (`gpt-6.2-sol`, default `medium`; `done:` lines default to `low`, `asked` and post-`capped` retries run at `high`, and `--effort <level>` takes any level the model has) in an isolated temporary copy and records its verdict in the ledger. Use `done:` lines only for a single observation when useful, never in a five-fail loop, since they do not block completion. Use the `sz:judge` subagent only for what Codex cannot do: Codex does not run (quota limit), or the line came back `cannot` because it needs an app's own window, the internet, or a tool only this session has. Give it only the line ids and no opinion, and the hook records its verdict. A line you do not name stays open, and a look at something that is not made yet tells nobody anything. While a judge looks, leave the files that line looks at as they are: a verdict is of the version it began on.
- The judge writes down everything it found, each thing weighed by what leaving it would cost: `blocks` (a later stage would make something again, or the person who pays would get something wrong) or `noted`. The line passes when nothing blocks. `sz status` shows the whole list under the line. Mend everything that blocks, and whatever else of the same kind the list points to, before the next look. What is noted goes to the stage that comes next: mending it here changes the work, and the pass is then of an earlier version.
- An `ask` line is the owner's. Put what they need to look at in front of them and ask in plain text. After they type an answer, `sz answer yes|no <id>` attaches their words.
- `asked` is on every work: the judge reads what the owner typed and says, item by item, whether the work shows it, including how they asked for it to be done. It is the last look: name it when you believe everything they entrusted is in the work. While another line waits for you or for the owner, the engine does not count it as yours to do, and you are not held for it when you stop to wait for them.

A pass stays good while the files that line looks at are unchanged, so nothing unchanged is looked at twice. A line marked 이전 버전에서 봄 was seen of an earlier version and has to be seen again.

Stages are a recommended path, not a sequence the engine enforces. Start from what already exists, and take only what the request needs. A stage's `must:` lines begin to block once this work makes or changes that stage's artifact; a stage the work does not touch does not block. What `done:` lines show is reported as observation and never blocks; look at as many as are useful.

## Facts the engine depends on

- Only what the owner types is kept as their words. A choice clicked in a question dialog is not kept, so anything an `ask` line needs, and anything a record will later say the owner decided, is asked in text.
- A yes counts for the version that was on disk when it was typed. If the file changes afterwards, show the new version and ask again.
- `.sz/lifecycle.md` is this project's copy. Stages and `done:` lines may be added freely. Removing, rewording, narrowing or adding a blocking line needs the owner's words (`sz answer yes musts`); until then it blocks.
- `.sz/ledger.jsonl` is written by the engine. Do not edit it.
- `refs:` on a stage names files of facts a model cannot know: the owner's standing choices and which means are available here. Read the ones your stage names before making what the owner will see. They hold nothing about any one work; what the owner said about another work is not a reason in this one.
- A judge line found false of five versions in a row waits for the owner: the engine refuses a judge sent to it by name, and writes nothing that a judge sent afterwards says of it. Show the owner what the last look found, as `sz status` lists it, and ask in plain text whether to keep looking or to let it through as it is. After they type, `sz answer no <id>` has it looked at again and `sz answer yes <id>` lets it through in their words; when ntfy alerts are configured, run `sz wait [<id>…]` in a terminal (outside the command sandbox) to receive a remote `yes`/`no` reply directly into the ledger. What they said before that look does not count as the answer.
- When you try to stop before done, the hook tells you what is left: once for a list, and once more, shortly, when the work has changed under the same list. Do what you can. A line about something you have not made yet is left to make, not something to have judged now. What you cannot do, say to the owner plainly: which lines are open and why. Then stop; that is a stop, not a completion.

## Reporting

Report what the engine shows, in the owner's language: what is done, what was looked at and how, what was observed on the recommended lines, what was skipped, what waits for them.
