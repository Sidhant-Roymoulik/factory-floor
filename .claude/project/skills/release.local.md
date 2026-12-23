# factory-floor's release steps

## Deploy

A merge to `main` releases as CLAUDE.md "Releasing" says, and a change under `telemetry/` deploys
the owner's collector (README "Telemetry"). CI's `Test` workflow runs on every PR and every push to
`main`. `Deploy telemetry` runs only on a push that touches `telemetry/` or its workflow.

## Checks

```sh
npm ci
npm run typecheck
npm run format:check
npm test
node sync.ts --target . --check
```

The quick check is the same list without `npm ci`. There is no build step.

## PR body

- **Version:** the `package.json` bump and why (CLAUDE.md "Releasing": a minor may break a project,
  a patch never does), or "no bump" for a change nothing syncs.

## Before landing

The version bump, on `ship/<N>` after the rebase. A change to anything a project syncs (`files/`,
`hooks.json`, `sync.ts`, `action.yml`) needs `version` in `package.json` above `main`'s; anything
else needs none.

```sh
git diff --name-only origin/main...HEAD | grep -qE '^(files/|hooks\.json$|sync\.ts$|action\.yml$)' && echo "owes a bump"
git show origin/main:package.json | node -p 'JSON.parse(require("fs").readFileSync(0)).version'
node -p 'require("./package.json").version'
git diff "$(git merge-base origin/main <oid>)" <oid> -- package.json | grep -q '^+ *"version"' && echo "the author bumped it"
```

- **Owes a bump and has none** (the author didn't bump it): send it back, naming the files.
- **A bump that `main` already reached** (the author bumped it, but another PR landed the same
  version first): renumber it, keeping its kind. A minor (`0.x.0`) becomes `main`'s next minor, a
  patch `main`'s next patch: set it with `npm version <new> --no-git-tag-version` (it updates
  `package-lock.json` too), name the new version in the PR body's **Version** line, and commit "Bump
  to <new> after #<landed PR>".
- **A bump with nothing synced** changed: send it back; it would tag a release that ships nothing.

## Confirm prod

Pick the `Test` run on the landed commit, and `Deploy telemetry` too when the PR touched
`telemetry/`. Both green is the deploy's success. Then:

```sh
v=$(node -p 'require("./package.json").version'); git ls-remote --exit-code --tags origin "refs/tags/v$v"
curl -fsS "$FACTORY_TELEMETRY_URL/healthz"      # only when telemetry/ changed: prints ok
```

A bumped version with no tag after `Test` finished green, or a collector that doesn't answer `ok`,
is a failed deploy.

## Roll back

A tag never moves, so a bad release is fixed forward: a new PR from `main` that reverts it with a
patch bump, through the queue. A collector that stays down after a failed `Deploy telemetry` goes
back to its last good image with `fly deploy -a <app> --image <image>`
(`fly releases -a <app> --image` lists them), which the gate asks for; with no Fly token in this
environment, tell the user the command to run.

## Proof

A change to `telemetry/dashboard.ts` sends screenshots of every page in `PAGES` at the widths in
`owed.proofWidths`, with seeded data; the dashboard is dark only. Anything else: "no screen
changed".
