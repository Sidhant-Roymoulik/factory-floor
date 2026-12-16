# factory-floor's release steps

## Deploy

A merge to `main` releases as README "Releasing" says, and a change under `telemetry/` deploys the
owner's collector (README "Telemetry").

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

- **Version:** the `package.json` bump and why (README "Releasing": a minor may break a project, a
  patch never does), or "no bump" for a change nothing syncs.

## Proof

A change to `telemetry/dashboard.ts` sends screenshots of every page in `PAGES` at 402 and 1440
wide, with seeded data; the dashboard is dark only. Anything else: "no screen changed".
