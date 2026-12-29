# factory-floor

**An agent-run software factory for Claude Code.** Sessions build the change; the factory checks it,
reviews it, asks you only when it matters, and ships it one deploy per PR, across every repo you
point it at.

![The telemetry dashboard's Overview page, with demo data](docs/overview.png)

<sub>The optional telemetry dashboard, with demo data: what waits on you, cost and active time per
merged PR, where that time went, and where sessions fail.</sub>

## How a change ships

```mermaid
flowchart LR
  S[Session<br/>builds the change] --> C[Stop check<br/>types, lint, tests]
  C --> R[stage-release<br/>draft PR, what it owes]
  R --> V[Review<br/>a reviewer per concern,<br/>then a verifier]
  V --> G{Your gate<br/>auto, look or go-ahead}
  G --> K[Release captain<br/>rebase, land, deploy, confirm]
  K -. send-back .-> S
  K --> T[(Telemetry)]
  T --> L[Improvement loop<br/>factory PRs]
  L -. better rules .-> S
```

Every session ends with a PR ready to ship. A release captain lands those PRs one at a time, each
with its own deploy, and sends a failure back to the session that wrote it. You're asked only when a
change's tier says so.

## What you get

- **Gates that hold.** The repository refuses a push to `main`, and hook engines guard every shell
  command: a deploy, or a merge by anyone but the release captain, asks.
- **A builder for the long stretches.** The main session plans with you and hands a settled plan, or
  a batch of review fixes, to a `builder` subagent on a cheaper model, which codes, tests, proves
  and commits.
- **Review by concern.** One reviewer per concern (correctness, security, performance, tests,
  conventions, simplification, documentation, and visual from screenshots), picked by the paths a
  change touches. A fresh verifier proves the serious findings by running code.
- **You decide only what's yours.** Each change gets a tier from the paths it touches: _auto_ ships
  on its own, _look_ shows you proof, _go-ahead_ waits for your yes.
- **One deploy per PR.** The `release-captain` session lands the queue oldest first: rebase, rerun
  checks, merge, watch the deploy, confirm prod. A project with no captain has its owner merge.
- **A factory that improves itself.** A weekly loop tags each session's failures, and a failure seen
  in many sessions becomes a factory PR, which it then measures, and reverts if the failure didn't
  drop.
- **One source, many repos.** The factory lives here; `sync.ts` copies it into each project's
  `.claude/`, and a CI check catches drift.
- **No build step, no runtime dependencies.** TypeScript that Node runs as it is.

## Getting started

You need Node 22.18 or later. Clone this repo beside your project, then from the project's root:

```sh
node ../factory-floor/sync.ts --target .          # copy and merge; exits 2 and writes nothing on a conflict
node ../factory-floor/sync.ts --target . --check  # exits 1 when the project has drifted
```

Give the project its data in `.claude/factory.json` (`files/.claude/hooks/config.mts` lists the
keys); until it's valid, the shell guard asks before every command. `CLAUDE.md` covers the rest of a
project's side: what a change owes, reviewer additions and release steps.

A project that runs Prettier needs the same `*.md` override as this repo's `.prettierrc`
(`proseWrap: "always"`, `embeddedLanguageFormatting: "off"`), or it rewraps the synced Markdown and
the check reports drift.

Protect the default branch before you sync, since the shell guard doesn't stop a push to it. Use a
GitHub ruleset that requires a pull request and your checks and has no bypass actors: sessions push
as you, so a bypass for you lets theirs through. On a plan without rulesets, refuse the push in a
git pre-push hook that the project's setup installs in every clone, cloud containers included.
Neither covers a remote that isn't GitHub: if pushing to one deploys, have the pre-push hook refuse
that too.

For cloud sessions, add `cloud-setup.sh` to the environment's setup script, after the line that
installs Node, so a session that starts in the folder above its checkouts still runs each
repository's hooks (`CLAUDE.md`, "Cloud sessions").

### Checking a project in CI

Pin a release and run the check on every pull request, `.md` changes included:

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
      - uses: Sidhant-Roymoulik/factory-floor@v<version> # the release you sync from
```

The action runs `sync.ts --check` from the pinned release. A private factory-floor needs Settings →
Actions → General → Access to allow the owner's repositories, and no wider.

## Telemetry (optional)

`telemetry/` is a small app you deploy for yourself: it receives Claude Code's OpenTelemetry
(metrics, events, traces), syncs your repos' pull requests from GitHub (when a dashboard page or the
improvement loop asks and the last sync is stale), and serves the dashboard above behind GitHub
sign-in, dark only. Its pages: Overview (what waits on you, the headline numbers, where active time
went, where sessions fail, recent runs); Waiting on you (open PRs labeled ready-to-ship or sent
back); Self-improvement (failure sessions by blueprint stage, the loop's fix PRs, found by their
label and `Tag:` line, and repeated failures); Metrics (cost per merged PR, active time by stage and
by tier, send-backs, cost by skill and by who did the work); and Runs (each merged PR, newest or
costliest first, with a timeline). Every page takes `?days=` and `?repo=`. It only reads: actions
link to the PR on GitHub. Off until you set it up; nothing in this repo names your collector. No
runtime dependencies: Node 24 with `node:sqlite` (its tests also run on Node 22.18 and later), one
machine, SQLite on a volume.

What it keeps, in every table including the raw payloads: tool inputs only as commands, file paths
and skill or subagent names (file contents and subagent prompts are dropped); no prompt or response
text; no user or org ids. The one exception is `verdicts`: the improvement loop's one-line summary
of each failure it found, in its own words, with a pointer to where it happened. A Bash command can
still carry a secret typed into it, and it is stored as typed. A resent batch is stored once.
Retention is `RETENTION` in `telemetry/db.ts`: raw payloads expire first, then the detailed rows
(events, metric points, spans), then the improvement loop's scores; PR records and weekly sums of
every metric stay. A page leaves out a figure whose rows have been deleted. Every page shows how
full the volume is, and warns when it is nearly full: `fly volumes extend <id> -a <app> --size <GB>`
adds space.

### Setting it up

1. A GitHub OAuth app (Settings → Developer settings → OAuth Apps), callback
   `https://<app>.fly.dev/auth/callback`, and a fine-grained token with read access to the repos'
   pull requests, issues and actions, and to contents if your factory repo is private (a loop fix is
   dated by a commit there). The token can then read the code of every repo it covers.
2. The Fly app, volume and secrets:

   ```sh
   fly apps create <app>
   fly volumes create telemetry_data -a <app> --region iad --size 2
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
   OTEL_TRACES_SAMPLER=always_on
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

   A cloud session can start with a `TRACEPARENT` marked unsampled, which Claude Code follows by
   sending no spans for its turns. `OTEL_TRACES_SAMPLER=always_on` overrides that, so the Runs
   page's timeline fills in.

5. The `telemetry-query` skill (synced into every project) reads the collector with SQL.

## Contributing

factory-floor runs the factory on itself. `CLAUDE.md` has the layout, the sync rules, releasing and
how to edit the factory and its checks.

## License

MIT, see `LICENSE`.
