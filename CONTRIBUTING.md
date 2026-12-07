# Contributing

Thanks for taking a look. Pull requests are welcome.

## Before you open a pull request

1. Follow [Getting started](docs/guide/getting-started.md) until `bun run studio:path` passes.
2. Make your change, with a test that fails without it.
3. Run the checks CI runs:

   ```
   bunx tsc -p tsconfig.json
   bun scripts/ci/public-boundary.ts
   bun packs/starter/release.ts --check
   bun run test
   ```

   If you changed anything the starter's release pins (its checks, controls or techniques), run `bun packs/starter/release.ts` and commit the new `release.json`.

## Keep the repository public

`scripts/ci/public-boundary.ts` fails if the tree tracks a pack other than `packs/starter`, or if code imports from a private root. Keep your own packs in your own repository. Use fictional data in the starter and in tests.

## Workflows

Actions are pinned by full commit SHA with the version in a comment. `scripts/ci/workflows.test.ts` enforces this, along with the allowed triggers and permissions.

## Documentation

The guide lives in `docs/guide/` as Markdown and is the only copy. `bun docs/site/build.ts` renders it, with the landing page in `docs/site/`, into `docs/site/dist`. A push to `main` that touches either deploys the site.

## Licence

By contributing you agree that your contribution is licensed under the repository's [licence](LICENSE).
