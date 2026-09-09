# Backlot Bridge for darkrun

Operator guide for running Backlot quality gates inside a darkrun film factory unit.

## Architecture

darkrun creates an isolated git worktree for each unit and merges branches upon completion. Committing video renders would balloon the repository, and darkrun's input witness hashing (`witness.rs`) reads full files.

Backlot solves this by separating manifests from binary storage:
- Manifests are small git-tracked JSON files declaring shot IDs, contracts, and SHA-256 asset digests.
- Binary media resides in Backlot's content-addressed store (`store/sha256/...`) outside git.

## Running Gates

A darkrun worker executes quality gates using the Backlot CLI verbs:

### 1. Technical Gate (ffprobe)

Verifies video duration in frames, dimensions, audio presence, and luma bounds:

```bash
bun run packages/cli/src/verbs/gate.ts technical --manifest <path-to-manifest.json>
```

Or using unit slug resolution:

```bash
bun run packages/cli/src/verbs/gate.ts technical --unit <slug>
```

Exit code 0 indicates all assets passed. Non-zero indicates one or more defects.

### 2. Semantic Review Gate (Twelve Labs Pegasus)

Evaluates narrative and visual contract conformity:

```bash
bun run packages/cli/src/verbs/gate.ts review --manifest <path-to-manifest.json> --pack film
```

Requires `TWELVE_LABS_API_KEY` set in the environment.

## Gate Recording Sequence

When executing a station quality gate during the Manufacture phase, follow this exact sequence:

1. Execute the gate command via your shell.
2. Capture the JSON output line emitted by the command. The output is shaped as:
   ```json
   {"gate":"technical","status":"pass","detail":"Technical check passed..."}
   ```
3. Record the outcome with darkrun using the MCP tool `darkrun_quality_gate_record`:
   ```json
   {
     "slug": "<run-slug>",
     "unit": "<unit-slug>",
     "gate": "technical",
     "status": "<status-from-output>",
     "detail": "<detail-from-output>",
     "nonce": "<station-nonce>"
   }
   ```

## Environmental Classifier Guard

darkrun inspects failure details for network, database, and missing binary signatures. If a signature matches, darkrun automatically reclassifies the failure as `env_blocked` rather than `fail`.

Backlot's bridge automatically sanitizes defect messages to prevent genuine content failures (for example, dialogue mentioning "connection timed out") from being misclassified as environment outages.
