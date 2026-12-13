# factory-floor's release steps

No captain: the owner merges each PR. A merge to `main` tags `v<version>` when `package.json`'s
version is new (`.github/workflows/test.yml`); a change under `telemetry/` also deploys the
owner's collector where `TELEMETRY_FLY_APP` is set (`.github/workflows/telemetry-deploy.yml`).

## Checks

```sh
npm test
node sync.mjs --target . --check
```

The quick check is the same: there is no build. Run `npx prettier --check` on the files you
changed; there is no lint.

## PR body

- **Version:** the `package.json` bump and why (README "Releasing": a minor may break a project, a
  patch never does), or "no bump" for a change nothing syncs.

## Proof

A change to `telemetry/dashboard.mjs` sends screenshots of the overall and project pages at 402
and 1440 wide, light and dark, with seeded data. Anything else: "no screen changed".
