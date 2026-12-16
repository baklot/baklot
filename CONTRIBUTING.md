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

CI runs four Linux shards, including real speech recognition with the pinned models. The `images` job runs `document.test.mjs` with Node inside the Linux broker image because the extractor uses `prlimit`. Only the file staging tests in `scripts/ci/mac-tests.txt` need a real macOS filesystem. See `.github/workflows/ci.yml` for the commands.

## Packs

The engine loads content and catalog data through a pack. `packs/starter` is the public example; its `pack.json`, release check, and pack seam tests define the public integration. The catalog guide is in `docs/guide/catalog.md`.

Keep house data out of commits: private catalogs, prices, vendor selections, affiliates, receipts, series names, credentials, and client material belong outside this public repository.
