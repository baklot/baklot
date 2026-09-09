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
    const result = loadPipeline("factories/film");
    expect(result.ok).toBe(true);

    if (!result.ok) return;

    expect(result.spec.id).toBe("film");
    expect(result.spec.defaultRubricPack).toBe("film");
    expect(result.spec.stations.length).toBe(6);

    // Verify ordering matches methodology invariant
    const slugs = result.spec.stations.map((s) => s.slug);
    expect(slugs).toEqual([
      "frame",
      "specify",
      "shape",
      "build",
      "prove",
      "harden",
    ]);

    // Verify locked artifacts
    expect(result.spec.stations[0]!.lockedArtifact).toBe("brief.md");
    expect(result.spec.stations[1]!.lockedArtifact).toBe("script_and_canon.md");
    expect(result.spec.stations[2]!.lockedArtifact).toBe("shot_list.json");
    expect(result.spec.stations[3]!.lockedArtifact).toBe("cut_manifest.json");
    expect(result.spec.stations[4]!.lockedArtifact).toBe("verdict_ledger.json");
    expect(result.spec.stations[5]!.lockedArtifact).toBe("delivery_manifest.json");

    // Verify scale guidance is populated
    expect(result.spec.scaleGuidance.spot).toContain("Shot");
    expect(result.spec.scaleGuidance.episode).toContain("Scene");
    expect(result.spec.scaleGuidance.feature).toContain("Sequence");
  });

  it("derives required gates from station frontmatter", () => {
    expect(requiredGates("frame")).toEqual([]);
    expect(requiredGates("specify")).toEqual([]);
    expect(requiredGates("shape")).toEqual([]);
    expect(requiredGates("build")).toEqual(["assembly"]);
    expect(requiredGates("prove")).toEqual(["technical", "review"]);
    expect(requiredGates("harden")).toEqual(["package"]);

    const map = stationGatesMap();
    expect(map["prove"]).toEqual(["technical", "review"]);
    expect(map["build"]).toEqual(["assembly"]);
    expect(map["harden"]).toEqual(["package"]);
    expect(map["frame"]).toEqual([]);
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
name: frame
label: The Brief
description: The Brief defines format: target runtime and scope
kills: making-the-wrong-thing
locked_artifact: brief.md
workers: [framer, challenger, distiller]
---
# Body
`
      );

      const result = loadStation(tempDir, "frame");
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
name: frame
label: The Brief
description: Valid description
kills: making-the-wrong-thing
workers: [framer, challenger, distiller]
---
# Body
`
      );

      const result = loadStation(tempDir, "frame");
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
name: frame
label: The Brief
description: Valid description
kills: making-the-wrong-thing
locked_artifact: brief.md
workers: [framer, challenger]
---
# Body
`
      );

      const result = loadStation(tempDir, "frame");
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
      mkdirSync(join(tempFactory, "stations", "frame"), { recursive: true });
      writeFileSync(
        join(tempFactory, "stations", "frame", "STATION.md"),
        `---
name: frame
label: The Brief
description: Valid description
kills: making-the-wrong-thing
locked_artifact: brief.md
workers: [framer, challenger, distiller]
---
# Body
`
      );
      // Omit specify, shape, build, prove, harden

      const result = loadPipeline(tempFactory);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const missingSpecify = result.problems.find((p) => p.file.includes("specify"));
        expect(missingSpecify).toBeDefined();
        expect(missingSpecify!.field).toBe("stations");
        expect(missingSpecify!.reason).toContain("does not exist for station 'specify'");
      }
    } finally {
      rmSync(tempFactory, { recursive: true, force: true });
    }
  });
});
