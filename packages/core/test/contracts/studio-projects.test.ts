import { describe, expect, test } from "bun:test";
import {
  STUDIO_PROJECTS_SCHEMA_SHA256, STUDIO_PROJECT_MAX_COUNT, STUDIO_PLACEMENT_MAX_COUNT,
  studioProjectChain, studioProjectClient, studioProjectKindAllows, studioProjectSubtree,
  studioPlacementFormAllowed, validateStudioProjects, type StudioProjectKind, type StudioProjects,
} from "../../src/studio/projects.ts";
import { readJson, validatorFor } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

runMirrorAgreement("contracts/studio/projects.schema.json", zodMirror(validateStudioProjects), STUDIO_PROJECTS_SCHEMA_SHA256);

const fixture = (name: string): StudioProjects => structuredClone(readJson(`contracts/studio/projects/${name}.json`) as StudioProjects);
const schema = () => validatorFor("https://backlot.local/contracts/studio/projects.schema.json");

describe("project hierarchy invariants", () => {
  test("traverses parent first, includes own, isolates roots, and rejects unknown ids", () => {
    const doc = fixture("valid-nested");
    const series = "p_dddddddddddddddddddddddddd";
    const season = "p_eeeeeeeeeeeeeeeeeeeeeeeeee";
    expect(studioProjectChain(doc, season).map((item) => item.projectId)).toEqual([
      "own", "p_aaaaaaaaaaaaaaaaaaaaaaaaaa", "p_bbbbbbbbbbbbbbbbbbbbbbbbbb", "p_cccccccccccccccccccccccccc", series, season,
    ]);
    expect(studioProjectSubtree(doc, series).map((item) => item.projectId)).toEqual([series, season]);
    expect(studioProjectClient(doc, season)).toMatchObject({ projectId: "own", kind: "client", title: "Your own work", createdAt: null, createdBy: null });
    const agency = fixture("valid-agency");
    expect(studioProjectClient(agency, "p_cccccccccccccccccccccccccc").projectId).toBe("p_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(studioProjectSubtree(agency, "own").map((item) => item.projectId)).toEqual(["own"]);
    expect(() => studioProjectChain(doc, "p_zzzzzzzzzzzzzzzzzzzzzzzzzz")).toThrow();
    expect(() => studioProjectSubtree(doc, "p_zzzzzzzzzzzzzzzzzzzzzzzzzz")).toThrow();
  });

  test("permits every non-client kind under every kind, including series and campaign", () => {
    const kinds: StudioProjectKind[] = ["client", "brand", "franchise", "campaign", "series", "season", "other"];
    for (const parent of [null, ...kinds]) {
      for (const child of kinds) expect(studioProjectKindAllows(parent, child)).toBe((parent === null) === (child === "client"));
    }
  });

  test("forms use nearest series or campaign rather than any outer series", () => {
    const doc = fixture("valid-nested");
    const nearest = (projectId: string) => {
      const found = studioProjectChain(doc, projectId).reverse().find((project) => project.kind === "series" || project.kind === "campaign");
      return found?.kind === "series" || found?.kind === "campaign" ? found.kind : null;
    };
    const season = "p_eeeeeeeeeeeeeeeeeeeeeeeeee";
    const campaign = "p_ffffffffffffffffffffffffff";
    expect(nearest(season)).toBe("series");
    expect(studioProjectChain(doc, season).reverse().find((project) => project.kind === "series")?.projectId).toBe("p_dddddddddddddddddddddddddd");
    expect(nearest(campaign)).toBe("campaign");
    expect(studioPlacementFormAllowed("episodic", nearest(season))).toBeNull();
    expect(studioPlacementFormAllowed("podcast", nearest(season))).toBeNull();
    expect(studioPlacementFormAllowed("commercial", nearest(season))).not.toBeNull();
    expect(studioPlacementFormAllowed("commercial", nearest(campaign))).toBeNull();
    expect(studioPlacementFormAllowed("film", nearest(campaign))).not.toBeNull();
    expect(studioPlacementFormAllowed("episodic", nearest(campaign))).not.toBeNull();
    expect(studioPlacementFormAllowed("film", null)).toBeNull();
    expect(studioPlacementFormAllowed("commercial", null)).toBeNull();
    expect(studioPlacementFormAllowed("episodic", null)).not.toBeNull();
    expect(studioPlacementFormAllowed("podcast", null)).not.toBeNull();
  });

  test("depth eight is accepted and depth nine is rejected", () => {
    const doc = fixture("invalid-too-deep");
    expect(validateStudioProjects(doc).valid).toBe(false);
    doc.projects.pop();
    expect(schema()(doc)).toBe(true);
    expect(validateStudioProjects(doc).valid).toBe(true);
  });

  test("custom labels use Unicode character bounds", () => {
    const doc = fixture("valid-nested");
    const group = doc.projects.find((project) => project.kind === "other")!;
    for (const label of ["x", "😀".repeat(40)]) {
      group.label = label;
      expect(schema()(doc)).toBe(true);
      expect(validateStudioProjects(doc).valid).toBe(true);
    }
    for (const label of ["", "  ", "😀".repeat(41)]) {
      group.label = label;
      expect(schema()(doc)).toBe(false);
      expect(validateStudioProjects(doc).valid).toBe(false);
    }
  });

  test("planned episodes are limited to series and between one and 999", () => {
    const doc = fixture("valid-franchise");
    const series = doc.projects.find((project) => project.kind === "series")!;
    for (const count of [1, 999]) {
      series.plannedEpisodes = count;
      expect(schema()(doc)).toBe(true);
      expect(validateStudioProjects(doc).valid).toBe(true);
    }
    for (const count of [0, 1000]) {
      series.plannedEpisodes = count;
      expect(schema()(doc)).toBe(false);
      expect(validateStudioProjects(doc).valid).toBe(false);
    }
    series.plannedEpisodes = null;
    doc.projects[0]!.plannedEpisodes = 1;
    expect(schema()(doc)).toBe(false);
    expect(validateStudioProjects(doc).valid).toBe(false);
  });

  test("sibling uniqueness does not ban the same title in a different branch", () => {
    const doc = fixture("valid-nested");
    const other = doc.projects.find((project) => project.kind === "other")!;
    other.title = "Season one";
    expect(validateStudioProjects(doc).valid).toBe(true);
    other.parentId = "p_dddddddddddddddddddddddddd";
    expect(validateStudioProjects(doc).valid).toBe(false);
  });

  test("project ids are unique, own is reserved, and root titles include the implicit client", () => {
    const doc = fixture("valid-agency");
    doc.projects[1]!.projectId = doc.projects[0]!.projectId;
    expect(validateStudioProjects(doc).valid).toBe(false);
    const duplicateRoot = fixture("valid-agency");
    duplicateRoot.projects[0]!.title = "your OWN work";
    expect(validateStudioProjects(duplicateRoot).valid).toBe(false);
    const invalidId = fixture("valid-agency");
    invalidId.projects[1]!.projectId = "c_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    expect(schema()(invalidId)).toBe(false);
    expect(validateStudioProjects(invalidId).valid).toBe(false);
  });

  test("schema and mirror agree at the project and placement count limits", () => {
    const doc: StudioProjects = { schemaVersion: 1, projects: [], placements: [] };
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    for (let i = 0; i <= STUDIO_PROJECT_MAX_COUNT; i++) {
      const id = `p_${alphabet[Math.floor(i / 32)]}${alphabet[i % 32]}${"a".repeat(24)}`;
      doc.projects.push({ projectId: id, kind: "brand", title: `Group ${i}`, label: null, parentId: "own", plannedEpisodes: null, createdAt: "2026-11-16T12:00:00Z", createdBy: { kind: "person", accountId: "owner" } });
    }
    expect(schema()(doc)).toBe(false);
    expect(validateStudioProjects(doc).valid).toBe(false);
    doc.projects.pop();
    expect(schema()(doc)).toBe(true);
    expect(validateStudioProjects(doc).valid).toBe(true);
    for (let i = 0; i <= STUDIO_PLACEMENT_MAX_COUNT; i++) {
      doc.placements.push({ productionId: `studio-${String(i).padStart(4, "0")}`, projectId: "own", placedAt: "2026-11-16T12:00:00Z", placedBy: { kind: "person", accountId: "owner" } });
    }
    expect(schema()(doc)).toBe(false);
    expect(validateStudioProjects(doc).valid).toBe(false);
    doc.placements.pop();
    expect(schema()(doc)).toBe(true);
    expect(validateStudioProjects(doc).valid).toBe(true);
  });

  test("only a series may be a podcast, and the schema and mirror agree", () => {
    const doc = fixture("valid-franchise");
    doc.projects.find((project) => project.kind === "series")!.podcast = true;
    expect(schema()(doc)).toBe(true);
    expect(validateStudioProjects(doc).valid).toBe(true);
    const other = doc.projects.find((project) => project.kind !== "series")!;
    other.podcast = true;
    expect(schema()(doc)).toBe(false);
    expect(validateStudioProjects(doc).valid).toBe(false);
    delete other.podcast;
    expect(schema()(doc)).toBe(true);
    expect(validateStudioProjects(doc).valid).toBe(true);
  });
});
