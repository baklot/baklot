# Stations and gates

A production in Baklot moves through three stations. Each station turns its inputs into one locked artifact. A station stays held while any gate it names has no policy declared for it, and otherwise its status follows the gates its units have passed. The pack decides what each station is called, who works in it and which gates it holds; the engine decides the order and enforces the gates.

## The three stations

A pack describes its pipelines in `content/pipeline/<id>.json`. The starter ships two, `film` and `audio`, with the same shape:

| Station | Takes | Locks | Exists to stop | Gates in the starter |
|---|---|---|---|---|
| `intent` | nothing | `intent` | `wrong-intent` | plan, board, greenlight, animatic, screening |
| `produce` | `intent` | `cut` | `invalid-output` | technical, review, assembly |
| `deliver` | `cut` | `package` | `invalid-delivery` | package |

The station slugs are fixed by the engine: `intent`, `produce` and `deliver`, in that order. Everything else in the table is the pack's choice. `kills` names the kind of defect the station exists to catch, so a failure can be traced to the station that should have caught it.

## The pass loop

Every station lists at least three workers, and the engine runs them as one loop per unit of work: **make**, then **challenge**, then **resolve**. One worker produces the unit, a second argues with it, and the last settles what the station keeps. The loader refuses a station with fewer than three workers.

## What decides a gate

A gate is decided by evidence. The pack's `content/evidence.json` binds each gate to the thing that judges it: an instrument (code the pack ships) or a person. The starter has one node:

```json
{
  "station": "shot-plan",
  "unitKind": "intent",
  "unit": "intent",
  "gate": "plan",
  "instrument": "basic-plan-schema",
  "authority": "instrument",
  "decides": "required",
  "media": ["document"],
  "inputs": [{ "selector": "production-plan", "edge": "binds" }]
}
```

It says that the `plan` gate on the intent unit is decided by the `basic-plan-schema` instrument reading the production plan, and that its result is required. The engine composes these nodes onto its own dependency graph when the pack is linked; a node that does not fit is refused at link time.

## What a gate can answer

An instrument answers `pass`, `fail` or `held`. `held` means it could not judge: the starter's plan instrument holds when there is no compiled plan to read.

When media is judged, the outcome has the same split, recorded as `pass`, `fail` or `env_blocked`:

| Outcome | Meaning | Effect |
|---|---|---|
| `pass` | judged and satisfied | the unit may advance |
| `fail` | judged and found wanting | a content defect; it spends a retry |
| `env_blocked` | the gate could not run | nothing was judged; the unit holds and no retry is spent |

The difference between the last two matters. A missing tool or an unreachable reviewer leaves the artifact unjudged. Counting that as a failure spends a shot's retries on a problem the shot does not have; counting it as a pass ships media nobody checked. A gate with no recorded outcome blocks, so a unit whose review never ran cannot read as reviewed.

Status is computed from structured data, never parsed from a reason's text.

## Manifests

A unit's output is recorded as a small JSON manifest, not the media itself. It names the shots and every asset by `sha256:` digest with its media type, length in frames and dimensions; the bytes live in a content-addressed store. Verifying a manifest re-hashes every asset and names each one that is missing or has changed, so you know exactly which shot to make again.

## Where this lives

- Pipeline schema: `packages/pipeline/src/hosted/studio/pack/pipeline-spec.ts`
- Pass loop: `packages/pipeline/src/hosted/studio/lock.ts`
- Gate outcomes and manifests: `packages/bridge/src/`
- The starter's pipelines and evidence: `packs/starter/content/`
