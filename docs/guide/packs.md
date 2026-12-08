# Packs

The engine knows how to run a production. A pack tells it what this studio's productions are: the pipelines, the people and agents who work in them, the techniques they may use, the checks that decide each gate, and the providers they may call. The engine runs exactly one pack, linked at build time. `packs/starter` is a complete pack built on fictional data, and the worked example on this page.

## The seam

A pack reaches the engine through one generated file:

```
bun run pack:link packs/<id>
```

This reads the pack's `pack.json`, `release.json` and `content/evidence.json`, checks them, composes the evidence onto the engine's dependency graph, and writes `packages/pipeline/src/hosted/studio/pack-link.ts`. That file re-exports the pack's manifest, release, evidence and code, plus a `packRoot()` that points back at the pack folder. The link step never runs pack code. When the studio starts, `loadStudioPack()` imports the link and validates the real registry; if nothing is linked it refuses to start with `studio pack is not linked; link a pack before starting the studio`.

Linking a different pack means running `pack:link` against a different folder. The engine source does not change.

The studio, inspection, render and assembly images accept the Docker build argument `PACK_DIR`, defaulting to `packs/starter`. Supply a relative path below `packs/` with `--build-arg PACK_DIR=packs/<id>`. Each build links the full pack and runs its `release.ts --check`, then copies only the declared runtime files to the same path in the image. The installed pack is loaded during the build, so missing imports or other required files fail the build. The media-fetch broker does not load a pack.

## What is in a pack

```
packs/starter/
  pack.json          the manifest
  index.ts           exports `pack`, the code the engine calls
  release.json       pinned digests the release gate checks
  release.ts         writes and checks release.json
  checks/            instruments, technique code, hooks, inspection, render, review
  controls/          known-good and known-bad inputs for each document instrument
  content/           pipelines, evidence, techniques, agent roles and tasks, the starter brief
  catalog/           the providers and models the studio may call, and their lock
  test/              the pack's own tests
```

### The manifest

```json
{
  "schemaVersion": 1,
  "id": "starter",
  "version": "0.1.0",
  "engineApi": 1,
  "runtime": ["pack.json", "release.json", "index.ts", "checks/**", "controls/**",
              "catalog/providers.json", "catalog/affiliates.json",
              "catalog/catalog-lock.json", "catalog/catalog/**", "content/**"],
  "instruments": {
    "basic-plan-schema": { "module": "checks/plan-schema.ts" }
  }
}
```

- `id` is lower case words joined by hyphens.
- `engineApi` must equal the engine's pack API version, currently `1`. A pack written for another version is refused.
- `runtime` lists files relative to the pack root. Literal paths and recursive globs are supported; each declaration must match at least one regular file. Absolute paths, `.` or `..` components, symlinks, and special files are rejected. The pack itself must contain no symlinks. File permissions are preserved. Anything not declared stays out of image layers.
- `instruments` declares every instrument the pack ships, by module path inside the pack. A path outside the pack is refused.

### The code

`index.ts` exports one object, `pack`, with these parts:

| Part | What the engine uses it for |
|---|---|
| `instruments` | The checks that decide gates. Each declared instrument needs exactly one registry entry. |
| `techniques` | Code behind the technique descriptors in `content/techniques/`. |
| `hooks` | `planPreflight`, `editValidityJudge` and `joinSoundTiming` (a check with a frame tolerance). |
| `inspection`, `inspectionSkips` | Media measurements and the cases they skip. |
| `decoder` | Extra decoder operations. Names may not collide with the engine's own (`probe`, `frame`, `clip` and the rest). |
| `render` | Render commands. Their scripts must live under `checks/render/` and be pinned in `checks/render/scripts.sha256`. |
| `review` | A review rubric and a semantic gate, either of which may be `null`. |
| `providerData` | Provider records and related facts, validated against the engine's schemas. |

The engine checks every part when the pack loads. A missing hook, a callable that is not a function, or an instrument with no implementation digest stops the load with a named reason.

### Content

`content/` is data the engine reads:

- `pipeline/film.json` and `pipeline/audio.json`: the stations, their workers and gates. See [Stations and gates](stations-and-gates.md).
- `evidence.json`: which instrument or person decides each gate.
- `techniques/*.json`: one descriptor per technique, with its steps, the guarantees it promises and the instrument that checks each one. The engine expects a descriptor for each technique it references (`speak-a-line`, `time-cut-to-narration`, `make-a-loop` and eight more); copy the starter's set and change what you need.
- `agent-roles.json`, `agent-rules.json`, `agent-charters/`, `agent-tasks/`: who the studio's agents are, what each one is for, and the tasks they are given.
- `starter/brief.json`: the brief a new production opens on.

## Instruments and controls

An instrument is a check the pack ships. The starter's one instrument, `basic-plan-schema`, validates a compiled production plan. Abridged from `checks/plan-schema.ts`:

```ts
export const planSchemaInstrument: StudioDocumentInstrumentEntry = {
 name: "Plan schema",
 labels: { valid: "Compiled plan validates" },
 controlsFile: "basic-plan-schema.json",
 input: "plan",                   // what run() reads
 run,                             // decides the gate
 runControl: (input) => checkPlan(input.medium, input.plan),  // answers one control
};
```

It answers `pass` or `fail` with reasons, or `held` when there is no compiled plan to read.

Every document instrument has a controls file in `controls/`: inputs whose answer is known in advance. The starter's has a valid fictional audio plan that must pass, and a plan missing its sample rate that must not pass and must name `sampleRate` in its reasons. Each control records where its input came from.

## The release

`release.json` pins what the gate trusts:

- the digest of the composed evidence graph;
- for each instrument, a digest over its source and everything it imports, and a digest of its controls file;
- for each technique, a digest over its implementation and its imports.

`release.ts` writes it. It refuses to pin controls unless every control gives its expected answer, and unless there is at least one control that must pass and one that must not:

```
bun packs/starter/release.ts            write release.json
bun packs/starter/release.ts --check    exit 1 if release.json differs from what the files produce
```

Change a check, a control or a technique and the release goes stale until you write it again. CI runs `--check`.

## Write your own pack

1. Copy `packs/starter` to a folder of your own and change `id` in `pack.json`. Keep that folder out of this repository's history: `scripts/ci/public-boundary.ts` fails on any tracked pack other than the starter.
2. Replace the fictional content with your own: the brief, the pipelines, the agent tasks.
3. Add instruments under `checks/`, declare them in `pack.json`, register them in `checks/instruments/index.ts`, and give each one a controls file with a passing and a failing example.
4. Name your evidence in `content/evidence.json`.
5. List your providers in the catalog and lock it. See [The catalog](catalog.md).
6. Write the release: `bun packs/<id>/release.ts`, after pointing its paths at your folder.
7. Link it with `bun run pack:link packs/<id>`, then copy the starter's tests, point them at your folder and run them. They load the pack through the same seam the studio uses, including the refusals.

`bun run studio:path` always runs against the starter. It copies `packs/starter` to a temporary folder, adds a fictional catalog that local fakes answer, links that copy for the run, and puts your link back when it ends.
