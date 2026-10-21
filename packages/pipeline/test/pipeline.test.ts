import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ORDERED_STATION_SLUGS,
  validatePassLoop,
} from "../src/schema.ts";
import { loadPipeline, loadStation, parseFrontmatter } from "../src/load.ts";
import { requiredGates, stationGatesMap } from "../src/gates.ts";

describe("pipeline loader and schema", () => {
  it("loads the real factories/film pipeline specification successfully", () => {
    const factoryDir = join(import.meta.dir, "../../../factories/film");
    const result = loadPipeline(factoryDir);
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
    expect(requiredGates("intent")).toEqual(["plan"]);
    expect(requiredGates("produce")).toEqual(["technical", "review", "assembly"]);
    expect(requiredGates("deliver")).toEqual(["package"]);

    const map = stationGatesMap();
    expect(map["intent"]).toEqual(["plan"]);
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
});
