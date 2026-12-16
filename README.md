# factory-floor

An agent-run software factory for Claude Code: gated, reviewed, one-deploy-per-PR shipping across
repos.

The factory is a set of files under a project's `.claude/`: hook engines that gate pushes and
deploys, say what a change owes before it ships, and check code when a turn ends; the `review` skill
with its `reviewer` and `verifier` agents, which reviews a change by concern; and the release queue:
`stage-release`, where every session ends with a PR ready to ship, and `release-captain`, the
session that lands those PRs one deploy at a time; a project with no captain has its owner merge
them. Every session also follows the working rules in `.claude/rules/factory.md`. Each project keeps
its own data in `.claude/factory.json`, and `sync.ts` copies the factory into it.

## Layout

| Path                           | What it is                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `files/`                       | The factory's files, at the paths they take in a project (`files/.claude/...`).                           |
| `hooks.json`                   | The factory's hook wiring for a project's `.claude/settings.json`.                                        |
| `sync.ts`                      | Copies `files/` into a project and merges the hooks.                                                      |
| `action.yml`                   | The CI check a project pins: `sync.ts --check` from that release.                                         |
| `*.test.ts`                    | `npm test`: Node's test runner.                                                                           |
| `tsconfig.json`, `.prettierrc` | `npm run typecheck` (strict `tsc`) and `npm run format:check` (Prettier; Markdown wraps at 100).          |
| `telemetry/`                   | Optional collector and dashboard for your own sessions; never synced.                                     |
| `improve/`                     | The weekly loop: failures seen in many sessions, and project rules any project wants, become factory PRs. |

## Syncing a project

The factory is TypeScript that Node runs as it is, with no build step, so a project needs Node 22.18
or later. The synced files are `.mts`, so they run as ES modules whatever the project's
`package.json` says. On an older Node the shell guard blocks every command, and a session-start hook
says why. factory-floor type-checks these files, so a project's own lint and typecheck can leave
`.claude/` out. A project that runs Prettier needs the same `*.md` override as this repo's
`.prettierrc` (`proseWrap: "always"`, `embeddedLanguageFormatting: "off"`), or it rewraps the synced
Markdown and `sync.ts --check` reports drift.

From the project's root, with this repo cloned beside it:

```sh
node ../factory-floor/sync.ts --target .          # copy and merge; exits 2 and writes nothing on a conflict
node ../factory-floor/sync.ts --target . --check  # exits 1 when the project has drifted
```

- **Factory files are copied verbatim and never edited in a project.** `.claude/factory.lock`
  records the hash of each file the last sync wrote. Sync refuses a file the project changed since,
  and a project file sitting where a factory file goes. Move the change into this repo, or into a
  project file.
- **A file dropped from the factory** is removed from the project, unless the project changed it.
- **`settings.json`:** sync owns `hooks`. They are this repo's `hooks.json`, then the project's own
  `hooks` from `factory.json`, appended per event. Every other key (`permissions`, `model`, …)
  belongs to the project.
- **`settings.json`, continued:** sync refuses hooks edited there since the last sync, and a first
  sync names any hook it drops.
- **Sync only writes under `.claude/`,** never through a symlink, and refuses a lock entry outside
  it.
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

The action runs `sync.ts --check` from the pinned release. A private factory-floor needs Settings →
Actions → General → Access to allow the owner's repositories, and no wider.

## Releasing

Versions follow semver and stay at `0.x.y`: a minor bump may break a project, a patch never does. A
PR bumps `version` in `package.json`; once it merges and CI passes on `main`, CI tags that commit
`v<version>`. A tag pushed by hand must match `version`, or CI fails. Tags never move. A project
moves to a new tag when it syncs from it.

## A project's side

- `.claude/factory.json`: the project's data. `files/.claude/hooks/config.mts` lists the required
  keys and validates them. The shell guard asks before every command while the file is missing or
  invalid.
- `owed.proofWidths` in it lists the widths in pixels a look-tier proof shows each affected screen
  at, such as `[402, 1440]`, or `[1440]` for a project with no phone layout. Before 0.6.0 it was
  `{ "phone": 402, "desktop": 1440 }`; a project on that shape changes it when it syncs 0.6.0.
- `captain.environment` in it names the cloud environment the release captain runs in. A project
  whose owner merges each PR leaves `captain` out: `stage-release` then marks the PR ready for the
  owner instead of queueing it.
- `.claude/project/`: the project's own hook code, such as the shell checks named in `guard.checks`.
- `.claude/project/owed.json`: what a change owes before it ships, by changed path: which reviewers,
  and which changes need the user's go-ahead. Its optional `generated` list names paths no reviewer
  is owed for, such as a copy sync writes.
- `.claude/project/reviewers/`: `<name>.local.md` adds the project's specifics to a factory reviewer
  prompt (`common.local.md` to all of them, `verifier.local.md` to the verifier), and `<name>.md`
  with no factory prompt is a reviewer only the project has.
- `.claude/project/skills/release.local.md`: the project's release steps, which `stage-release` and
  `release-captain` run by section name: `## Deploy`, `## Specs`, `## PR body`, `## Checks`,
  `## Proof`, `## Before landing`, `## Confirm prod` and `## Roll back`. A section the project lacks
  is skipped.
- `review`, `stage-release` and `release-captain` end with a `!` command that runs
  `files/.claude/hooks/local.mts` as the skill loads, which inlines these files into the skill. The
  review skill pastes each reviewer's file into its task.
- `.claude/factory.lock`: committed, written by sync.
- The engines' tests: mostly in the project for now, run against its own `factory.json` and rules.
  `self.test.ts` here covers what factory-floor's own config relies on.

## Telemetry (optional)

`telemetry/` is a small app you deploy for yourself: it receives Claude Code's OpenTelemetry
(metrics, events, traces), syncs your repos' pull requests from GitHub, and serves a dashboard
behind GitHub sign-in, dark only. Its pages: Overview (what waits on you, the headline numbers,
where lead time went, where sessions fail, recent runs); Waiting on you (open PRs labeled
ready-to-ship or sent back); Self-improvement (failure sessions by blueprint stage, the loop's PRs,
found by their `Factory fix:` title, and repeated failures); Metrics (cost per merged PR, lead time
by stage and tier, send-backs, cost by skill and by who did the work); and Runs (each merged PR,
newest or costliest first, with a timeline). Every page takes `?days=` and `?repo=`. It only reads:
actions link to the PR on GitHub. Off until you set it up; nothing in this repo names your
collector. No runtime dependencies: Node 24 with `node:sqlite` (its tests also run on Node 22.18 and
later), one machine, SQLite on a volume.

What it keeps, in every table including the raw payloads: tool inputs only as commands, file paths
and skill or subagent names (file contents and subagent prompts are dropped); no prompt or response
text; no user or org ids. The one exception is `verdicts`: the improvement loop's one-line summary
of each failure it found, in its own words, with a pointer to where it happened. A Bash command can
still carry a secret typed into it, and it is stored as typed. A resent batch is stored once.
Retention is `RETENTION` in `telemetry/db.ts`: raw payloads expire first, rows later, and weekly
sums of every metric stay.

### Setting it up

1. A GitHub OAuth app (Settings → Developer settings → OAuth Apps), callback
   `https://<app>.fly.dev/auth/callback`, and a fine-grained token with read access to the repos'
   pull requests, issues and actions.
2. The Fly app, volume and secrets:

   ```sh
   fly apps create <app>
   fly volumes create telemetry_data -a <app> --region iad --size 1
   fly secrets set -a <app> INGEST_TOKEN=<random> SESSION_SECRET=<random> \
     GITHUB_CLIENT_ID=… GITHUB_CLIENT_SECRET=… GITHUB_TOKEN=… ALLOWED_LOGIN=<your login> \
     PUBLIC_ORIGIN=https://<app>.fly.dev TELEMETRY_REPOS=<owner/repo,owner/repo>
   ```

   Repo names match in any case: the collector keys every repo by its lowercase name.

   A PR's deploy time is when the first successful push run on its merge commit whose workflow name
   matches `DEPLOY_WORKFLOW` finished (a regex, default `deploy`, case-insensitive).

3. Deploys: repository variable `TELEMETRY_FLY_APP=<app>` and secret `FLY_API_TOKEN` (a deploy token
   for it) on your copy of this repo; `.github/workflows/telemetry-deploy.yml` deploys `telemetry/`
   on each push to `main` that touches it. A copy without the variable skips it.
4. Each cloud environment your sessions run in: allow the host `<app>.fly.dev`, save the ingest
   token as a network secret for that host (Authorization: Bearer), and set:

   ```sh
   CLAUDE_CODE_ENABLE_TELEMETRY=1
   CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1
   OTEL_METRICS_EXPORTER=otlp
   OTEL_LOGS_EXPORTER=otlp
   OTEL_TRACES_EXPORTER=otlp
   OTEL_EXPORTER_OTLP_PROTOCOL=http/json
   OTEL_EXPORTER_OTLP_ENDPOINT=https://<app>.fly.dev
   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <INGEST_TOKEN>
   OTEL_LOG_TOOL_DETAILS=1
   OTEL_METRICS_INCLUDE_REPOSITORY=true
   FACTORY_TELEMETRY_URL=https://<app>.fly.dev
   ```

   Claude Code's own export skips the agent proxy, so the network secret never reaches it: it needs
   the token in `OTEL_EXPORTER_OTLP_HEADERS`, after a plain space (Claude Code sends `%20` as is,
   and the collector rejects it). That variable is stored in plain text, and the token also runs
   `/query` over all the telemetry, so anyone who can read the environment can read the data: keep
   the environment personal. In a cloud session Claude Code doesn't pass `OTEL_*` variables to the
   commands it runs, so `env` won't list them. A repo's `.claude/settings.json`,
   `~/.claude/settings.json` and a setup script's exports can't turn telemetry on in a cloud
   session, so each environment needs these. Locally, put them in the `env` of
   `~/.claude/settings.json`, with `FACTORY_TELEMETRY_TOKEN=<INGEST_TOKEN>`.

5. The `telemetry-query` skill (synced into every project) reads the collector with SQL.

## Improving the factory

`improve/loop.md` is a weekly loop over every project's finished sessions, run by a scheduled task
that messages one persistent cloud session in factory-floor; it needs the telemetry collector. It
tags each run's failures, counts each tag's distinct sessions across all projects (the collector's
`patterns` view, and the dashboard's Self-improvement page), and opens a factory PR, labeled
`factory-improvement` and citing every case, only for a failure seen in many sessions. It then
measures whether the fix lowered that failure's rate. It also reads every project's `.local.md`
files, opens a factory PR labeled `factory-lift` for a passage any project would want, and once a
project has synced it, a PR in that project removing the passage. `improve/loop.md` holds the steps
and their thresholds.

## Running the factory on itself

factory-floor is also a factory project: `sync.ts` copies `files/.claude` into this repo's own
`.claude/`, next to its data (`.claude/factory.json` and `.claude/project/`). Sessions here get the
same hooks, reviewers and `stage-release` as any project; every code path owes the general reviewers
that `.claude/project/owed.json` names for its kind of path. Its release captain (`release-captain`,
on the environment `captain` names) lands each PR; its version-bump check is `## Before landing` in
`.claude/project/skills/release.local.md`.

Edit the factory under `files/`, never the copy under `.claude/`, then run `node sync.ts --target .`
in the same change. CI runs `node sync.ts --target . --check`, so a copy left behind fails the PR.

## License

MIT, see `LICENSE`.
