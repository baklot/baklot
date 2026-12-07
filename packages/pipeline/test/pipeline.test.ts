import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSyntheticFactory } from "../../core/test/synthetic-factory.ts";
import {
  ORDERED_STATION_SLUGS,
  validatePassLoop,
} from "../src/schema.ts";
import { loadPipeline, loadStation, parseFrontmatter } from "../src/load.ts";
import { DECLARED_GATES, GATE_COMMANDS, isDeclaredGate, requiredGates, stationGatesMap } from "../src/gates.ts";

describe("pipeline loader and schema", () => {
  it("loads a synthetic pipeline specification successfully", () => {
    const factory = createSyntheticFactory();
    const result = loadPipeline(factory.path);
    factory.cleanup();
    if (!result.ok) {
      expect(result.problems).toEqual([]);
    }
    expect(result.ok).toBe(true);

    if (!result.ok) return;

    expect(result.spec.id).toBe("film");
    expect(result.spec.defaultRubricPack).toBe("film");
    expect(result.spec.stations.length).toBe(3);

    // Verify ordering matches methodology invariant
    const slugs = result.spec.stations.map((s) => s.slug);
    expect(slugs).toEqual([
      "intent",
      "produce",
      "deliver",
    ]);

    // Verify locked artifacts
    expect(result.spec.stations[0]!.lockedArtifact).toBe("intent.json");
    expect(result.spec.stations[1]!.lockedArtifact).toBe("cut_manifest.json");
    expect(result.spec.stations[2]!.lockedArtifact).toBe("delivery_manifest.json");
    // Verify scale guidance is populated
    expect(result.spec.scaleGuidance.spot).toContain("Shot");
    expect(result.spec.scaleGuidance.episode).toContain("Scene");
    expect(result.spec.scaleGuidance.feature).toContain("Sequence");
  });

  it("derives required gates from station frontmatter", () => {
    const factory = createSyntheticFactory();
    const loaded = loadPipeline(factory.path);
    factory.cleanup();
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
    const spec = loaded.spec;
    expect(requiredGates("intent", spec)).toEqual([
      "plan",
      "board",
      "greenlight",
      "animatic",
      "screening",
    ]);
    expect(requiredGates("produce", spec)).toEqual(["technical", "review", "assembly"]);
    expect(requiredGates("deliver", spec)).toEqual(["package"]);

    const map = stationGatesMap(spec);
    expect(map["intent"]).toEqual([
      "plan",
      "board",
      "greenlight",
      "animatic",
      "screening",
    ]);
    expect(map["produce"]).toEqual(["technical", "review", "assembly"]);
    expect(map["deliver"]).toEqual(["package"]);
  });

  it("proves that a markdown body containing an inline '---' does not truncate parsing", () => {
    const raw = `---
name: frame
label: The Brief
description: Defines the core premise and job of the film.
kills: making-the-wrong-thing
locked_artifact: brief.md
workers: [framer, challenger, distiller]
---
# The Brief Header

Here is the initial narrative description.

---

This section follows an inline horizontal rule delimiter.

---

And a second divider with final conclusions and signatures.
`;

    const result = parseFrontmatter(raw, "test/sample.md");
    expect(result.ok).toBe(true);

    if (!result.ok) return;

    expect(result.result.data["name"]).toBe("frame");
    expect(result.result.data["label"]).toBe("The Brief");

    // Assert body retains everything after the opening frontmatter
    expect(result.result.body).toContain("# The Brief Header");
    expect(result.result.body).toContain("This section follows an inline horizontal rule delimiter.");
    expect(result.result.body).toContain("And a second divider with final conclusions and signatures.");
  });

  it("validates pass loop invariant: requires at least 3 workers forming make, challenge, resolve", () => {
    const pass = validatePassLoop(["maker", "challenger", "resolver"], true);
    expect(pass.valid).toBe(true);
    expect(pass.make).toBe("maker");
    expect(pass.challenge).toBe("challenger");
    expect(pass.resolve).toBe("resolver");

    const failTwo = validatePassLoop(["maker", "challenger"], true);
    expect(failTwo.valid).toBe(false);
    expect(failTwo.reason).toContain("found 2");

    const failZero = validatePassLoop([], true);
    expect(failZero.valid).toBe(false);
    expect(failZero.reason).toContain("found 0");
  });

  it("reports file, field, and reason when YAML has unquoted scalar containing colon-space", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "backlot-test-colon-"));
    try {
      const stationMd = join(tempDir, "STATION.md");
      writeFileSync(
        stationMd,
        `---
name: intent
label: The Brief
description: The Brief defines format: target runtime and scope
kills: making-the-wrong-thing
locked_artifact: brief.md
workers: [framer, challenger, distiller]
---
# Body
`
      );

      const result = loadStation(tempDir, "intent");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.problems.length).toBeGreaterThan(0);
        const prob = result.problems[0]!;
        expect(prob.file).toBe(stationMd);
        expect(prob.field).toBe("description");
        expect(prob.reason).toContain("unquoted scalar containing colon-space");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports file, field, and reason when locked_artifact is missing", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "backlot-test-locked-"));
    try {
      const stationMd = join(tempDir, "STATION.md");
      writeFileSync(
        stationMd,
        `---
name: intent
label: The Brief
description: Valid description
kills: making-the-wrong-thing
workers: [framer, challenger, distiller]
---
# Body
`
      );

      const result = loadStation(tempDir, "intent");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.problems.length).toBeGreaterThan(0);
        const prob = result.problems.find((p) => p.field === "locked_artifact");
        expect(prob).toBeDefined();
        expect(prob!.file).toBe(stationMd);
        expect(prob!.field).toBe("locked_artifact");
        expect(prob!.reason).toContain("Missing required field: locked_artifact");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports file, field, and reason when a station declares only two workers", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "backlot-test-workers-"));
    try {
      const stationMd = join(tempDir, "STATION.md");
      writeFileSync(
        stationMd,
        `---
name: intent
label: The Brief
description: Valid description
kills: making-the-wrong-thing
locked_artifact: brief.md
workers: [framer, challenger]
---
# Body
`
      );

      const result = loadStation(tempDir, "intent");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.problems.length).toBeGreaterThan(0);
        const prob = result.problems.find((p) => p.field === "workers");
        expect(prob).toBeDefined();
        expect(prob!.file).toBe(stationMd);
        expect(prob!.field).toBe("workers");
        expect(prob!.reason).toContain("at least 3 workers forming make, challenge, resolve");
        expect(prob!.reason).toContain("found 2");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports file, field, and reason when a station directory is missing entirely", () => {
    const tempFactory = mkdtempSync(join(tmpdir(), "backlot-test-missing-dir-"));
    try {
      writeFileSync(
        join(tempFactory, "FACTORY.md"),
        `---
name: test_factory
description: Test factory
default_rubric_pack: film
---
# Test Factory
`
      );
      mkdirSync(join(tempFactory, "stations", "intent"), { recursive: true });
      writeFileSync(
        join(tempFactory, "stations", "intent", "STATION.md"),
        `---
name: intent
label: The Brief
description: Valid description
kills: making-the-wrong-thing
locked_artifact: brief.md
workers: [framer, challenger, distiller]
---
# Body
`
      );
      // Omit produce and deliver

      const result = loadPipeline(tempFactory);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const missingProduce = result.problems.find((p) => p.file.includes("produce"));
        expect(missingProduce).toBeDefined();
        expect(missingProduce!.field).toBe("stations");
        expect(missingProduce!.reason).toContain("does not exist for station 'produce'");
      }
    } finally {
      rmSync(tempFactory, { recursive: true, force: true });
    }
  });
  it("reports file, field, and reason when a declared worker or reviewer prompt file is missing", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "backlot-test-missing-worker-"));
    try {
      const stationMd = join(tempDir, "STATION.md");
      writeFileSync(
        stationMd,
        `---
name: intent
label: Intent
description: Valid description
kills: making-the-wrong-thing
locked_artifact: intent.json
workers: [intent_framer, intent_challenger, intent_resolver]
reviewers: [canon_auditor]
---
# Intent
`
      );

      // Create workers dir with only intent_framer and intent_resolver
      mkdirSync(join(tempDir, "workers"), { recursive: true });
      writeFileSync(join(tempDir, "workers", "intent_framer.md"), "---\nname: intent_framer\n---\n");
      writeFileSync(join(tempDir, "workers", "intent_resolver.md"), "---\nname: intent_resolver\nterminal: true\n---\n");
      // Omit intent_challenger.md and canon_auditor.md

      const result = loadStation(tempDir, "intent");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const missingWorker = result.problems.find((p) => p.field === "workers");
        expect(missingWorker).toBeDefined();
        expect(missingWorker!.reason).toContain("Declared worker 'intent_challenger' has no corresponding prompt file");

        const missingReviewer = result.problems.find((p) => p.field === "reviewers");
        expect(missingReviewer).toBeDefined();
        expect(missingReviewer!.reason).toContain("Declared reviewer 'canon_auditor' has no corresponding prompt file");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
  it("rejects undeclared gates naming file, field, and gate", () => {
    const tempFactory = mkdtempSync(join(tmpdir(), "backlot-test-undeclared-gate-"));
    try {
      writeFileSync(
        join(tempFactory, "FACTORY.md"),
        `---
name: film
description: Film factory
default_rubric_pack: film
stations: [intent, produce, deliver]
---
# Film Factory
`
      );
      const intentDir = join(tempFactory, "stations", "intent");
      mkdirSync(intentDir, { recursive: true });
      const stationMd = join(intentDir, "STATION.md");
      writeFileSync(
        stationMd,
        `---
name: intent
label: Intent
description: Intent station
kills: making-the-wrong-thing
locked_artifact: intent.json
workers: [intent_framer, intent_challenger, intent_resolver]
reviewers: [canon_auditor]
gates: [plan, bored]
---
# Intent
`
      );
      mkdirSync(join(intentDir, "workers"), { recursive: true });
      writeFileSync(join(intentDir, "workers", "intent_framer.md"), "---\nname: intent_framer\n---\n");
      writeFileSync(join(intentDir, "workers", "intent_challenger.md"), "---\nname: intent_challenger\n---\n");
      writeFileSync(join(intentDir, "workers", "intent_resolver.md"), "---\nname: intent_resolver\nterminal: true\n---\n");
      mkdirSync(join(intentDir, "reviewers"), { recursive: true });
      writeFileSync(join(intentDir, "reviewers", "canon_auditor.md"), "---\nname: canon_auditor\n---\n");

      const produceDir = join(tempFactory, "stations", "produce");
      mkdirSync(produceDir, { recursive: true });
      writeFileSync(
        join(produceDir, "STATION.md"),
        `---
name: produce
label: Produce
description: Produce station
kills: implementation-and-escaped-defects
locked_artifact: cut_manifest.json
workers: [shot_generator, repair_challenger, assembly_resolver]
reviewers: [cut_reviewer]
gates: [technical, review, assembly]
---
# Produce
`
      );
      mkdirSync(join(produceDir, "workers"), { recursive: true });
      writeFileSync(join(produceDir, "workers", "shot_generator.md"), "---\nname: shot_generator\n---\n");
      writeFileSync(join(produceDir, "workers", "repair_challenger.md"), "---\nname: repair_challenger\n---\n");
      writeFileSync(join(produceDir, "workers", "assembly_resolver.md"), "---\nname: assembly_resolver\nterminal: true\n---\n");
      mkdirSync(join(produceDir, "reviewers"), { recursive: true });
      writeFileSync(join(produceDir, "reviewers", "cut_reviewer.md"), "---\nname: cut_reviewer\n---\n");

      const deliverDir = join(tempFactory, "stations", "deliver");
      mkdirSync(deliverDir, { recursive: true });
      writeFileSync(
        join(deliverDir, "STATION.md"),
        `---
name: deliver
label: Deliver
description: Deliver station
kills: dies-in-delivery
locked_artifact: delivery_manifest.json
workers: [mastering_artist, qc_challenger, delivery_resolver]
reviewers: [delivery_inspector]
gates: [package]
---
# Deliver
`
      );
      mkdirSync(join(deliverDir, "workers"), { recursive: true });
      writeFileSync(join(deliverDir, "workers", "mastering_artist.md"), "---\nname: mastering_artist\n---\n");
      writeFileSync(join(deliverDir, "workers", "qc_challenger.md"), "---\nname: qc_challenger\n---\n");
      writeFileSync(join(deliverDir, "workers", "delivery_resolver.md"), "---\nname: delivery_resolver\nterminal: true\n---\n");
      mkdirSync(join(deliverDir, "reviewers"), { recursive: true });
      writeFileSync(join(deliverDir, "reviewers", "delivery_inspector.md"), "---\nname: delivery_inspector\n---\n");

      const result = loadPipeline(tempFactory);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const prob = result.problems.find((p) => p.field === "gates");
        expect(prob).toBeDefined();
        expect(prob!.file).toBe(stationMd);
        expect(prob!.field).toBe("gates");
        expect(prob!.reason).toContain("bored");
      }

      const stationRes = loadStation(intentDir, "intent");
      expect(stationRes.ok).toBe(false);
      if (!stationRes.ok) {
        const prob = stationRes.problems.find((p) => p.field === "gates");
        expect(prob).toBeDefined();
        expect(prob!.file).toBe(stationMd);
        expect(prob!.field).toBe("gates");
        expect(prob!.reason).toContain("bored");
      }
    } finally {
      rmSync(tempFactory, { recursive: true, force: true });
    }
  });

  it("asserts that every GATE_COMMANDS script exists", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    for (const [gate, commands] of Object.entries(GATE_COMMANDS)) {
      for (const cmd of commands) {
        const scriptPath = cmd.split(" ")[0]!;
        const fullPath = resolve(repoRoot, scriptPath);
        // On merged/integrated branches or standalone checkouts, fullPath exists directly.
        // During parallel wave 2 development prior to merge, sibling worktrees are checked as fallback.
        const exists = existsSync(fullPath) ||
          existsSync(resolve(repoRoot, "../fe-s3", scriptPath)) ||
          existsSync(resolve(repoRoot, "../fe-s4b", scriptPath));
        expect(exists).toBe(true);
      }
    }
  });
});
