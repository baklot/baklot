# bridge

Two things that sit between a unit's spec and the media it produced: the
**manifest**, and the **gate outcome**.

## Manifests

A unit's declared output is a small JSON manifest, not a video. It names the
shots, their contracts, and every asset by `sha256:` digest with its media type,
duration in frames and dimensions. The bytes live in the content-addressed
store.

Renders are large, binary and regenerable. The manifest is the part worth
keeping in version control: it says what was produced and gives you enough to
verify or rebuild it.

`verifyManifest` re-hashes every referenced asset and returns the **named**
missing or drifted entries. Never a bare boolean: an assembler that learns only
"something is wrong" cannot tell you which shot to regenerate.

## Gate outcomes

Three statuses, and the distinction between the last two is the whole point.

| status | meaning | effect |
|---|---|---|
| `pass` | judged and satisfied the rubric | unit may advance |
| `fail` | judged and found wanting | content defect, spends a retry |
| `env_blocked` | the gate could not run | nothing was judged, unit holds, no retry spent |

`env_blocked` is not a soft fail. A missing `ffprobe`, an unreachable review API
or an absent credential means the artifact is **unjudged**. Collapsing it into
`fail` burns a shot's retry budget on a problem the shot does not have.
Collapsing it into `pass` ships ungated media.

An inconclusive semantic verdict maps to `fail`, not `env_blocked`: the reviewer
answered and the answer was unusable, which is a fact about this artifact.

`gatesSatisfied` treats a declared gate with no recorded outcome as blocking. A
unit whose review never ran must not read as reviewed.

### Status is computed, never parsed

Failure attribution travels as `failedDepartments`, structured data. No consumer
may re-derive a status by reading `detail`.

This is a deliberate correction. An earlier design delegated recording to an
engine that re-classified a failure by scanning its prose for phrases like
"connection refused", so a genuine rejection whose reason happened to contain
one was silently downgraded and stopped blocking the unit. There is a test for
exactly that shape: a `text_integrity` failure whose reason quotes an on-screen
sign reading "connection refused: command not found" must still record as
`fail`.

## CLI

```
backlot gate technical --manifest <path>
backlot gate review    --manifest <path> --pack <film|commercial|episodic>
```

Exit 0 on pass, non-zero otherwise. Both print a machine-readable JSON line and
a human summary.
