# Contributing

Install Bun 1.4.4, the native dependencies in `.github/actions/native-setup`, and stoop as configured by `.github/workflows/ci.yml`. Install dependencies with `bun install --frozen-lockfile`.

CI runs these checks:

```sh
bun scripts/ci/public-boundary.ts
stoop run -- bun test scripts/ci/workflows.test.ts
stoop run -- bunx tsc -p tsconfig.json
stoop run -- bun packs/starter/release.ts --check
BACKLOT_TEST_STARTER=1 stoop run -- bun scripts/run-deterministic-tests.ts packages/pipeline/test/studio/pack-seam.test.ts packs/starter/test
STOOP_FULL=1 stoop run -- bun run studio:build
stoop run --allow-network -- bun run studio:path
```

CI also runs deterministic tests in three Linux shards, excluding files in `scripts/ci/mac-tests.txt`, and runs those files on macOS. See `.github/workflows/ci.yml` for the exact shard and image-build commands and their runner setup.

## Packs

The engine loads content and catalog data through a pack. `packs/starter` is the public example; its `pack.json`, release check, and pack seam tests define the public integration. The catalog guide is in `docs/guide/catalog.md`.

Keep house data out of commits: private catalogs, prices, vendor selections, affiliates, receipts, series names, credentials, and client material belong outside this public repository.
