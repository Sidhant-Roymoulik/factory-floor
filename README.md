# factory-floor

An agent-run software factory for Claude Code: gated, reviewed, one-deploy-per-PR shipping across
repos.

The factory is a set of files under a project's `.claude/`: hook engines that gate pushes and
deploys, say what a change owes before it ships, and check code when a turn ends; the `review`
skill with its `reviewer` and `verifier` agents, which reviews a change by concern; and the release
queue: `stage-release`, where every session ends with a PR labeled ready to ship, and
`release-captain`, the one session that lands those PRs one deploy at a time. Every session also
follows the working rules in `.claude/rules/factory.md`. Each project
keeps its own data in `.claude/factory.json`, and `sync.mjs` copies the factory into it.

## Layout

| Path            | What it is                                                                      |
| --------------- | ------------------------------------------------------------------------------- |
| `files/`        | The factory's files, at the paths they take in a project (`files/.claude/...`). |
| `hooks.json`    | The factory's hook wiring for a project's `.claude/settings.json`.              |
| `sync.mjs`      | Copies `files/` into a project and merges the hooks.                            |
| `action.yml`    | The CI check a project pins: `sync.mjs --check` from that release.              |
| `sync.test.mjs` | `npm test` (Node's test runner, no dependencies).                               |

## Syncing a project

From the project's root, with this repo cloned beside it:

```sh
node ../factory-floor/sync.mjs --target .          # copy and merge; exits 2 and writes nothing on a conflict
node ../factory-floor/sync.mjs --target . --check  # exits 1 when the project has drifted
```

- **Factory files are copied verbatim and never edited in a project.** `.claude/factory.lock`
  records the hash of each file the last sync wrote. Sync refuses a file the project changed
  since, and a project file sitting where a factory file goes. Move the change into this repo,
  or into a project file.
- **A file dropped from the factory** is removed from the project, unless the project changed it.
- **`settings.json`:** sync owns `hooks`. They are this repo's `hooks.json`, then the project's
  own `hooks` from `factory.json`, appended per event. Every other key (`permissions`, `model`, …)
  belongs to the project.
- **`settings.json`, continued:** sync refuses hooks edited there since the last sync, and a first
  sync names any hook it drops.
- **Sync only writes under `.claude/`,** never through a symlink, and refuses a lock entry
  outside it.
- **Sync never touches** `factory.json`, `.claude/project/` or any file it didn't write.

## Checking a project in CI

A project pins a release and runs the check on every pull request, `.md` changes included:

```yaml
on:
  push:
    branches: [main]
  pull_request:
permissions:
  contents: read
jobs:
  factory:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: Sidhant-Roymoulik/factory-floor@v0.1.0
```

The action runs `sync.mjs --check` from the pinned release. A private factory-floor needs
Settings → Actions → General → Access to allow the owner's repositories, and no wider.

## Releasing

Versions follow semver and stay at `0.x.y`: a minor bump may break a project, a patch never does.
A PR bumps `version` in `package.json`; once it merges and CI passes on `main`, CI tags that
commit `v<version>`. A tag pushed by hand must match `version`, or CI fails. Tags never move. A
project moves to a new tag when it syncs from it.

## A project's side

- `.claude/factory.json`: the project's data. `files/.claude/hooks/config.mjs` lists the
  required keys and validates them. The shell guard asks before every command while the file is
  missing or invalid.
- `.claude/project/`: the project's own hook code, such as the shell checks named in
  `guard.checks`.
- `.claude/project/owed.json`: what a change owes before it ships, by changed path: which
  reviewers, and which changes need the user's go-ahead.
- `.claude/project/reviewers/`: `<name>.local.md` adds the project's specifics to a factory
  reviewer prompt (`common.local.md` to all of them, `verifier.local.md` to the verifier), and
  `<name>.md` with no factory prompt is a reviewer only the project has.
- `.claude/project/skills/release.local.md`: the project's release steps, which `stage-release`
  and `release-captain` run by section name: `## Deploy`, `## Specs`, `## PR body`, `## Checks`, `## Proof`,
  `## Before landing`, `## Confirm prod` and `## Roll back`. A section the project lacks is
  skipped.
- `review`, `stage-release` and `release-captain` end with a `!` command that runs
  `files/.claude/hooks/local.mjs` as the skill loads, which inlines these files into the skill.
  The review skill pastes each reviewer's file into its task.
- `.claude/factory.lock`: committed, written by sync.
- The engines' tests: in the project for now, run against its own `factory.json` and rules.

## License

MIT, see `LICENSE`.
