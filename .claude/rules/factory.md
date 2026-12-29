# Factory rules

The software factory's working rules, synced from factory-floor. The project's `CLAUDE.md` adds its
own.

## How to work

- **Think first.** State assumptions. If a request has several readings, list them; don't pick
  silently. If a simpler approach exists, say so. If something is unclear, name what. With no one to
  ask (a cloud session), state the assumption and proceed.
- **Keep it simple.** The minimum code that solves the request: no unrequested features, no
  abstraction for one use, no flexibility nobody asked for.
- **Stay surgical.** Every changed line traces to the request. Don't tidy adjacent code or
  formatting. Remove only the orphans your change created; mention other dead code, don't delete it.
- **Aim at a check.** Turn the task into something verifiable (a failing test, then green). For
  multi-step work, state a plan with a check per step, then loop until each passes.

## Handing work to the builder

- Once the plan is settled, give a build that will change four or more source files (`BUILDER_AT` in
  `.claude/hooks/owed.mts`) to a `builder` subagent. Make a smaller edit yourself: the hand-off
  costs more than it saves.
- Run one at a time, in the foreground (`run_in_background: false`), and leave the checkout alone
  until it returns: two writers would commit each other's work, and the stop check would fail on its
  half-built files.
- It sees none of the conversation. Its brief carries the goal and why, the decisions made, the
  files to start from, any skill that applies, the behaviors to prove, and the check to run: for a
  build, the full check under `## Checks` in `.claude/project/skills/release.local.md`; for review
  fixes, the quick check there.
- You keep the plan, the user's choices, judging the proof's screens, and the push. Read its diff
  before you push: its report isn't evidence.

## Finishing a change

- **Prove it:** a change to a set of values (columns, labels, status strings) tests the **full**
  set, enumerated from the data or code.
- **Ship it:** every session ends in `stage-release`. `node .claude/hooks/owed.mts --print` says
  which reviewers and go-aheads the change owes, and its tier: auto, look or go-ahead.
- The user approves at the end of a feature session only when the tier asks; the captain's landing
  never asks again. Only the captain or the owner lands on the default branch. A direct push to it
  is refused, and any other merge, or a deploy, asks in a permission prompt. Never route around
  either.
- **Release it:** the captain's message that a cloud session's PR landed, or the PR's merge where
  the project has no captain, is the user's instruction to archive: call `archive_session` as
  `stage-release`, "After the hand-off", says.

## Working with the user

- State assumptions; ask only when the answer changes the work.
- Design choices are the user's, so draw, don't describe: a screen gets a mockup; a flow, sequence,
  state machine, data path or architecture gets a diagram of boxes and arrows with a few words per
  node. Put it first in the reply, issue or PR description. Where the drawing tool is unavailable,
  such as a cloud session, use a Mermaid block in its default theme. Prose follows only on request.
- "Drop changes" means set them aside recoverably.
- End the final reply with one line: ready to archive, or what is left.
