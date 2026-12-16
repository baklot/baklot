<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/identity/assets/wordmark.svg">
    <img src="packages/identity/assets/wordmark-ink.svg" alt="Baklot" width="300">
  </picture>
</p>

<img src="docs/site/images/og.jpg" alt="A soundstage door stands half open on a studio lot at night, warm light from the set spilling across wet asphalt." width="1200">

[![Net CI time saved in this repository over the last 30 days](https://metrics.stoop.build/b/d3ch2ckxtwznfr6gzkxahuvbdk.svg)](https://metrics.stoop.build/r/d3ch2ckxtwznfr6gzkxahuvbdk)

### Plan, make and deliver media, with a gate at every station.

Baklot is a production engine. A production moves from intent to a cut to a delivered package, and each station holds until its gates are answered by an instrument you wrote or a person you named. Everything particular to your studio, from its pipelines to the providers it may call, lives in a pack, so one engine can run a different studio without changing its source.

[Getting started](docs/guide/getting-started.md) · [Stations and gates](docs/guide/stations-and-gates.md) · [Packs](docs/guide/packs.md) · [The catalog](docs/guide/catalog.md)

## Run the starter

You need [Bun](https://bun.sh) 1.3 or newer and Playwright's Chromium shell.

```sh
bunx playwright install --only-shell chromium
bun install
bun run pack:link packs/starter
bun run studio:path
```

`studio:path` builds the studio, links a temporary copy of the starter pack with a fictional catalog that local fakes answer, and drives the real studio in a headless browser. It signs in with an emailed code, enrolls a passkey, sets spending limits, asks for a change to the script, accepts it, runs the plan instrument, and reloads against a second server. Vendor calls go to the local fakes, so no money moves, and a passing run reports `0 non-loopback requests`. Its last lines include:

```
STUDIO PATH plan instruments: plan revision 2: basic-plan-schema passed
STUDIO PATH screens: 13 section 7 passed on 11 screens at 5 viewports
STUDIO PATH reload: durable after a new browser context and a second server instance
STUDIO PATH network: 0 non-loopback requests
STUDIO PATH OK
```

## Stations and gates

Every production runs the same three stations in order. Each one turns its inputs into one locked artifact and hands it to the next. Inside a station, every unit of work goes through make, challenge and resolve: one worker makes it, a second argues with it, and the last settles what the station keeps.

The pack names the gates. These are the starter's, for a film:

| Station | Locks | Starter gates |
|---|---|---|
| `intent` | `intent` | plan, board, greenlight, animatic, screening |
| `produce` | `cut` | technical, review, assembly |
| `deliver` | `package` | package |

A gate that could not run is recorded as unjudged, never as a pass or a failure. A missing tool or an unreachable reviewer leaves the work held without spending a retry, and a gate with no recorded outcome blocks.

| Outcome | Meaning | Effect |
|---|---|---|
| `pass` | judged and satisfied | the unit may advance |
| `fail` | judged and found wanting | spends a retry |
| `env_blocked` | the gate could not run | the unit holds; no retry is spent |

## The pack seam

The engine runs one pack. `bun run pack:link packs/<id>` validates the pack's manifest, release and evidence graph without running its code, then writes `packages/pipeline/src/hosted/studio/pack-link.ts`, the one file the engine imports the pack through. With nothing linked, the studio refuses to start.

`packs/starter` is the worked example, complete and fictional:

| Path | What it holds |
|---|---|
| `pack.json` | id, engine API version, the files the deployed image carries, the instruments it declares |
| `index.ts` | the code the engine calls: instruments, techniques, hooks, inspection, render, review, provider data |
| `content/` | the film and audio pipelines, the evidence graph, eleven techniques, agent roles, charters and tasks, and the starter brief, "Harbor at dawn" |
| `controls/` | inputs each document instrument must pass and must refuse |
| `catalog/` | the providers and models the studio may call (empty in the starter), and the lock over them |
| `release.json` | digests of the evidence graph and of every instrument, control and technique the gate trusts; `bun packs/starter/release.ts --check` fails when they drift |

[Packs](docs/guide/packs.md) walks through each part and how to write your own.

## Repository layout

| Path | What it holds |
|---|---|
| `apps/studio` | the studio: server, web client, container image, and the proofs (`proof/path.ts`) |
| `packages/core` | domain types, document validators, the ledger and store drivers |
| `packages/pipeline` | pipelines and stations, gates, the hosted studio and the pack seam |
| `packages/bridge` | manifests, gate outcomes, and the inspection, render and assembly workers |
| `packages/assembly` | timeline assembly and rendering |
| `packages/providers` | adapters for hosted model providers |
| `packages/cli` | command-line transports and credentials for the studio |
| `packages/identity` | the Baklot identity: styles, typefaces, marks and images |
| `packs/starter` | the starter pack |
| `contracts/` | JSON schemas, each with valid and invalid examples |
| `scripts/` | pack linking, catalog locking, test runners and CI checks |
| `docs/guide/` | the guide, in Markdown |
| `docs/site/` | the GitHub Pages site, built from `docs/guide` by `docs/site/build.ts` |

## Checks

```
bunx tsc -p tsconfig.json
bun scripts/ci/public-boundary.ts
bun packs/starter/release.ts --check
BACKLOT_TEST_STARTER=1 bun scripts/run-deterministic-tests.ts \
  packages/pipeline/test/studio/pack-seam.test.ts packs/starter/test
bun run test
```

The full suite, `bun run test`, needs the native media tools listed in `.github/actions/linux-native-setup/action.yml` and `.github/actions/macos-native-setup/action.yml`.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md), not in a public issue.

## License

Baklot is licensed under the [Functional Source License 1.1 with an Apache 2.0 future grant](LICENSE) (FSL-1.1-ALv2). Two years after each release, that release is also available under the Apache License 2.0. See [NOTICE](NOTICE) for third-party notices. The typefaces in `packages/identity/assets/fonts` are under the SIL Open Font License.
