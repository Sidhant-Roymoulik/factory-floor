# factory-floor's release steps

## Deploy

A merge to `main` releases as README "Releasing" says, and a change under `telemetry/` deploys the
owner's collector (README "Telemetry").

## Checks

```sh
npm test
node sync.mjs --target . --check
```

The quick check is the same: there is no build or lint.

## PR body

- **Version:** the `package.json` bump and why (README "Releasing": a minor may break a project, a
  patch never does), or "no bump" for a change nothing syncs.

## Proof

A change to `telemetry/dashboard.mjs` sends screenshots of the overall and project pages at 402
and 1440 wide, light and dark, with seeded data. Anything else: "no screen changed".
