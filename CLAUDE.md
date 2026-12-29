# factory-floor

Notes for agents working in this repo. The README is the project's showcase; the reference lives
here.

## What the factory is

The README's "How a change ships" draws the flow. In files: hook engines under a project's
`.claude/hooks`, the `builder` agent, the `review` skill with its `reviewer` and `verifier` agents,
the release queue (`stage-release` and `release-captain`) and the working rules in
`.claude/rules/factory.md`. Each project keeps its own data in `.claude/factory.json`, and `sync.ts`
copies the factory into it.

## Layout

| Path                           | What it is                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `files/`                       | The factory's files, at the paths they take in a project (`files/.claude/...`).                           |
| `hooks.json`                   | The factory's hook wiring for a project's `.claude/settings.json`.                                        |
| `cloud-setup.sh`               | The hook wiring for a cloud environment's setup script ("Cloud sessions").                                |
| `sync.ts`                      | Copies `files/` into a project, merges the hooks and sets `autoCompactWindow`.                            |
| `action.yml`                   | The CI check a project pins: `sync.ts --check` from that release.                                         |
| `*.test.ts`                    | `npm test`: Node's test runner.                                                                           |
| `tsconfig.json`, `.prettierrc` | `npm run typecheck` (strict `tsc`) and `npm run format:check` (Prettier; Markdown wraps at 100).          |
| `telemetry/`                   | Optional collector and dashboard for your own sessions; never synced.                                     |
| `improve/`                     | The weekly loop: failures seen in many sessions, and project rules any project wants, become factory PRs. |

## Running the factory on itself

factory-floor is also a factory project: `sync.ts` copies `files/.claude` into this repo's own
`.claude/`, next to its data (`.claude/factory.json` and `.claude/project/`). Sessions here get the
same hooks, reviewers and `stage-release` as any project; every code path owes the general reviewers
that `.claude/project/owed.json` names for its kind of path. Its release captain (`release-captain`,
on the environment `captain` names) lands each PR; its version-bump check is `## Before landing` in
`.claude/project/skills/release.local.md`.

Edit the factory under `files/`, never the copy under `.claude/`, then run `node sync.ts --target .`
in the same change. The exception is `.claude/agents/scorer.md`, this repo's own agent for the
improvement loop. CI runs `node sync.ts --target . --check`, so a copy left behind fails the PR.

## Releasing

Versions follow semver and stay at `0.x.y`: a minor bump may break a project, a patch never does. A
PR bumps `version` in `package.json`; once it merges and CI passes on `main`, CI tags that commit
`v<version>`. A tag pushed by hand must match `version`, or CI fails. Tags never move. A project
moves to a new tag when it syncs from it.

## Syncing a project

The factory is TypeScript that Node runs as it is, with no build step, so a project needs the Node
version README "Getting started" names. The synced files are `.mts`, so they run as ES modules
whatever the project's `package.json` says. On an older Node the shell guard blocks every command,
and a session-start hook says why. factory-floor type-checks these files, so a project's own lint
and typecheck can leave `.claude/` out. The sync commands, and the Prettier override a project
needs, are in the README's "Getting started".

- **Factory files are copied verbatim and never edited in a project.** `.claude/factory.lock`
  records the hash of each file the last sync wrote. Sync refuses a file the project changed since,
  and a project file sitting where a factory file goes. Move the change into this repo, or into a
  project file.
- **A file dropped from the factory** is removed from the project, unless the project changed it.
- **`settings.json`:** sync owns `hooks` and `autoCompactWindow`. The hooks are this repo's
  `hooks.json`, then the project's own `hooks` from `factory.json`, appended per event. Every other
  key (`permissions`, `model`, …) belongs to the project.
- **`settings.json`, continued:** sync refuses hooks edited there since the last sync, and a first
  sync names any hook it drops.
- **`autoCompactWindow`:** `sync.ts` holds the value and overwrites a project's own. The size saved
  to the owner's account doesn't reach a session another session starts (a captain, the loop), which
  otherwise compacts far later.
- **Sync only writes under `.claude/`,** never through a symlink, and refuses a lock entry outside
  it.
- **Sync never touches** `factory.json`, `.claude/project/` or any file it didn't write.

## What the shell guard refuses

`shell-guard.mts` refuses the shipping mistakes sessions make by habit: staging everything, a push
after other work in the same command, opening a PR before `stage-release` has loaded, a commit, push
or `review-report.mts report` before the latest review pass's note is in the chat, and, where the
project has a captain, adding `ready-to-ship` by hand. These refusals catch mistakes, not deliberate
workarounds: they let through a command whose folder they can't tell. It also asks before a merge or
an API write to the default branch, and before a deploy. Only the captain's exact merge call, run
from `ship/<N>`, skips that, whatever the tier: the captain has read the user's quoted yes by then.

It doesn't judge where a `git push` goes. The project refuses a push to its default branch itself:
with a GitHub ruleset that requires a PR, as here, or, where the plan has none, a pre-push hook.

- **Loaded:** `stage-release`'s load command (`local.mts --loaded`) writes
  `factory-loaded-<skill>-<session>` in the git folder. It runs whether the Skill tool or the user
  loads the skill, and the session id outlives a compaction and a resume. A new container for the
  same session has a new clone, so the skill has to be loaded again.
- **The review's note:** `review-note.mts` looks for it in the messages the main session wrote. A
  subagent's commands go through, since it can't write in the chat.
- **The label:** `.claude/skills/stage-release/hand-off.mts <N>` adds it, once the body, CI and tier
  check out. It has no call that merges or pushes. Anyone can still add the label on GitHub.

## Cloud sessions

A cloud session starts in its repository, and Claude Code reads the project's settings there. It
starts in the folder above instead when it has several repositories, or when the case of the
repository's name in its URL differs from the checkout's folder. No repository's hooks load there.

- **`cloud-setup.sh`** in the environment's setup script writes that folder's
  `.claude/settings.json`, which only a session starting there reads, so no hook runs twice. Its
  result is cached for sessions with other repositories, so it names none. The session's first hook
  records the repositories with a `.claude/factory.lock` and copies `parent.mts` there, so a later
  clone's hooks never run and checking out an older commit doesn't drop the guard.
- **`files/.claude/hooks/parent.mts`** runs each recorded repository's own `settings.json` hooks,
  project hooks included, as if the session had started in that repository. The shell guard keeps
  the session's real folder, and the strictest guard's answer wins. While a recorded repository's
  `settings.json` can't be read, even because its folder moved, every command is blocked: recreate
  the file with the Write tool.
- A change to the events, matchers, timeouts or `onFailure` in `hooks.json` changes `cloud-setup.sh`
  too (`parent.test.ts` checks), and each environment needs the new copy.
- **Not covered:** a project hook on an event or tool that `hooks.json` has no hook for, of a type
  other than `command`, or that runs past `hooks.json`'s timeout for its event; a hook's `if`, which
  is ignored; the other keys of a project's `settings.json` (`permissions`, `autoCompactWindow`); a
  repository added after the session started; a session in which no repository had `parent.mts` at
  the start. A session whose URL has the wrong case also never gets the project's agents, and gets
  its skills and rules only once it reads a file in the repository, so spell a `source_url` as
  GitHub does.

## A project's side

- `.claude/factory.json`: the project's data. `files/.claude/hooks/config.mts` lists the required
  keys and validates them. The shell guard asks before every command while the file is missing or
  invalid.
- `owed.proofWidths` in it lists the widths in pixels a look-tier proof shows each affected screen
  at, such as `[402, 1440]`, or `[1440]` for a project with no phone layout.
- `captain.environment` in it names the cloud environment the release captain runs in. A project
  whose owner merges each PR leaves `captain` out: `stage-release` then marks the PR ready for the
  owner instead of queueing it.
- `.claude/project/`: the project's own hook code, such as the shell checks named in `guard.checks`.
- `.claude/project/owed.json`: what a change owes before it ships, by changed path: which reviewers,
  and which changes need the user's go-ahead. Its optional `generated` list names paths no reviewer
  is owed for, such as a copy sync writes.
- `.claude/project/reviewers/`: `<name>.local.md` adds the project's specifics to a factory reviewer
  prompt (`common.local.md` to all of them, `verifier.local.md` to the verifier), and `<name>.md`
  with no factory prompt is a reviewer only the project has. A `## Ask while building` section in a
  reviewer's files or in `common.local.md` is also shown once to the main session and to each
  `builder`, when the change first owes that reviewer (for `common`, any reviewer): keep it to the
  few checks an author can act on.
- `.claude/project/skills/release.local.md`: the project's release steps, which `stage-release` and
  `release-captain` run by section name (the `builder` agent reads some too): `## Deploy`,
  `## Specs`, `## PR body`, `## Checks`, `## Proof`, `## Before landing`, `## Confirm prod` and
  `## Roll back`. A section the project lacks is skipped.
- `review`, `stage-release` and `release-captain` end with a `!` command that runs
  `files/.claude/hooks/local.mts` as the skill loads, which inlines these files into the skill. The
  review skill pastes each reviewer's file into its task.
- `.claude/factory.lock`: committed, written by sync.
- The engines' tests: mostly in the project for now, run against its own `factory.json` and rules.
  `self.test.ts` here covers what factory-floor's own config relies on.

## The improvement loop

`improve/loop.md` is a weekly loop over every project's finished sessions, run by a scheduled task
that messages one persistent cloud session in factory-floor; it needs the telemetry collector. It
tags each run's failures, counts each tag's distinct sessions across all projects (the collector's
`patterns` view, and the dashboard's Self-improvement page), and opens factory PRs, labeled
`factory-improvement` and each citing every case, only for failures seen in many sessions. It then
measures whether each fix lowered its failure's rate, and opens a PR reverting one that didn't. It
also reads every project's `.local.md` files, opens a factory PR labeled `factory-lift` for a
passage any project would want, and once a project has synced it, a PR in that project removing the
passage. `improve/loop.md` holds the steps and their thresholds.
