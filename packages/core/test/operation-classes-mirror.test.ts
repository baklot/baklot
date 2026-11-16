import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, OPERATION_CLASSES_DATA_SHA256, OPERATION_CLASS_IDS, owningStation, type OperationClass, type OperationClassDefinition } from "../src/operation-classes.ts";
import type { CatalogEntry } from "../src/provider-catalog-entry.ts";
import { loadProviderCatalog } from "../../pipeline/src/hosted/provider-catalog.ts";
import { readJson, repoPath } from "./contracts/harness.ts";

/** Phase E contract A: the operation class mirror, pinned to contracts/operation-classes.json. */

const DATA = "contracts/operation-classes.json";

type Obj = Record<string, unknown>;

function asObject(value: unknown): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`expected an object, got ${JSON.stringify(value)}`);
  return value as Obj;
}

const EXPECTED_CLASSES: Readonly<Record<OperationClass, OperationClassDefinition>> = {
  "poc-study": { serviceCapabilities: ["image"], spendClass: "sketch", owningStation: { kind: "fixed", station: "proof-of-concept" }, routedByPrice: true, launchProviders: ["fal", "atlasCloud"], job: "Proof-of-concept sketches", sharedLibrary: false, requiredCapabilities: [] },
  "board-study": { serviceCapabilities: ["image"], spendClass: "sketch", owningStation: { kind: "fixed", station: "storyboard" }, routedByPrice: true, launchProviders: ["fal", "atlasCloud"], job: "Storyboard sketches", sharedLibrary: false, requiredCapabilities: [] },
  "shot-still": { serviceCapabilities: ["image"], spendClass: "still", owningStation: { kind: "fixed", station: "sources" }, routedByPrice: true, launchProviders: ["fal", "atlasCloud"], job: "Shot stills", sharedLibrary: true, requiredCapabilities: [] },
  "still-edit": { serviceCapabilities: ["image_edit"], spendClass: "still", owningStation: { kind: "requesting" }, routedByPrice: true, launchProviders: ["fal", "atlasCloud"], job: "Changing a still by a note", sharedLibrary: true, requiredCapabilities: ["imageEdit"] },
  "shot-video": { serviceCapabilities: ["video"], spendClass: "production", owningStation: { kind: "fixed", station: "takes" }, routedByPrice: true, launchProviders: ["kie", "atlasCloud", "oxen"], job: "Shot video from an approved still", sharedLibrary: false, requiredCapabilities: ["startFrame", "imageToVideo"] },
  "shot-edit": { serviceCapabilities: ["video_edit"], spendClass: "production", owningStation: { kind: "requesting" }, routedByPrice: true, launchProviders: ["kie", "atlasCloud"], job: "Changing a shot by a note", sharedLibrary: false, requiredCapabilities: ["videoEdit"] },
  "model-3d": { serviceCapabilities: ["mesh"], spendClass: "still", owningStation: { kind: "requesting" }, routedByPrice: true, launchProviders: ["fal", "atlasCloud"], job: "3D models of products and characters", sharedLibrary: true, requiredCapabilities: ["imageTo3d"] },
  "scratch-narration": { serviceCapabilities: ["speech"], spendClass: "animatic", owningStation: { kind: "fixed", station: "animatic" }, routedByPrice: true, launchProviders: ["elevenLabs", "atlasCloud"], job: "Scratch narration for the animatic", sharedLibrary: true, requiredCapabilities: [] },
  "final-voice": { serviceCapabilities: ["speech"], spendClass: "production", owningStation: { kind: "fixed", station: "voice" }, routedByPrice: true, launchProviders: ["elevenLabs", "atlasCloud"], job: "Final voice", sharedLibrary: false, requiredCapabilities: [] },
  "temp-score": { serviceCapabilities: ["music"], spendClass: "animatic", owningStation: { kind: "fixed", station: "animatic" }, routedByPrice: true, launchProviders: ["kie", "atlasCloud"], job: "Temporary music for the animatic", sharedLibrary: true, requiredCapabilities: [] },
  score: { serviceCapabilities: ["music"], spendClass: "production", owningStation: { kind: "fixed", station: "score" }, routedByPrice: true, launchProviders: ["kie", "atlasCloud"], job: "The score", sharedLibrary: false, requiredCapabilities: [] },
  "sound-effect": { serviceCapabilities: ["sound_effect"], spendClass: "production", owningStation: { kind: "fixed", station: "sound" }, routedByPrice: true, launchProviders: ["elevenLabs"], job: "Sound effects", sharedLibrary: false, requiredCapabilities: [] },
  "lip-sync": { serviceCapabilities: ["lip_sync"], spendClass: "production", owningStation: { kind: "fixed", station: "takes" }, routedByPrice: true, launchProviders: ["kie"], job: "Lip sync", sharedLibrary: false, requiredCapabilities: ["lipSync"] },
  "model-review": { serviceCapabilities: ["review"], spendClass: "analysis", owningStation: { kind: "requesting" }, routedByPrice: true, launchProviders: ["gemini", "openai"], job: "Reviewing the work", sharedLibrary: true, requiredCapabilities: ["structuredOutput"] },
  "gate-instrument": { serviceCapabilities: ["vision", "video_understanding", "speech_recognition"], spendClass: "analysis", owningStation: { kind: "requesting" }, routedByPrice: false, launchProviders: ["gemini", "openai"], job: "Checks that hold a decision", sharedLibrary: false, requiredCapabilities: ["structuredOutput"] },
  "change-interpretation": { serviceCapabilities: ["text"], spendClass: "analysis", owningStation: { kind: "requesting" }, routedByPrice: true, launchProviders: ["gemini", "openai"], job: "Reading change requests", sharedLibrary: true, requiredCapabilities: ["structuredOutput"] },
  "agent-authoring": { serviceCapabilities: ["text"], spendClass: "analysis", owningStation: { kind: "requesting" }, routedByPrice: true, launchProviders: ["gemini", "openai"], job: "Making the work", sharedLibrary: true, requiredCapabilities: ["structuredOutput"] },
};

/** The new classes require a sourced capable offer; older classes retain their existing unknown-fact rule. */
function classProblems(classes: Readonly<Record<OperationClass, OperationClassDefinition>>, entries: readonly CatalogEntry[]): string[] {
  const problems: string[] = [];
  for (const id of OPERATION_CLASS_IDS) {
    const row = classes[id];
    const expected = EXPECTED_CLASSES[id];
    for (const field of Object.keys(expected) as (keyof OperationClassDefinition)[]) {
      if (JSON.stringify(row[field]) !== JSON.stringify(expected[field])) problems.push(`${id}.${field}`);
    }
    for (const provider of row.launchProviders) {
      const offers = entries.filter((entry) => entry.provider === provider && entry.operationClasses.includes(id));
      const needsSourcedCapability = id === "still-edit" || id === "shot-edit" || id === "model-3d";
      const hasSourcedCapability = offers.some((entry) => row.requiredCapabilities.every((capability) => {
        const fact = entry.capabilities[capability];
        return "value" in fact && fact.value === true && "source" in fact && fact.source !== undefined;
      }));
      if (offers.length === 0 || (needsSourcedCapability && !hasSourcedCapability) || offers.every((entry) => row.requiredCapabilities.some((capability) => {
        const fact = entry.capabilities[capability];
        return "value" in fact && fact.value === false;
      }))) problems.push(`${id}.launchProviders.${provider}`);
    }
  }
  return problems;
}

describe("operation classes mirror", () => {
  test("OPERATION_CLASSES deep-equals contracts/operation-classes.json classes", () => {
    expect<unknown>(OPERATION_CLASSES).toStrictEqual(asObject(readJson(DATA)).classes);
  });

  test("OPERATION_CLASS_IDS lists seventeen classes in file order", () => {
    const classes = asObject(asObject(readJson(DATA)).classes);
    expect<string[]>([...OPERATION_CLASS_IDS]).toEqual(Object.keys(classes));
    expect(OPERATION_CLASS_IDS).toEqual([
      "poc-study", "board-study", "shot-still", "still-edit", "shot-video", "shot-edit", "model-3d",
      "scratch-narration", "final-voice", "temp-score", "score", "sound-effect", "lip-sync",
      "model-review", "gate-instrument", "change-interpretation", "agent-authoring",
    ]);
  });

  test("the data sha256 equals OPERATION_CLASSES_DATA_SHA256", () => {
    const digest = createHash("sha256").update(readFileSync(repoPath(DATA))).digest("hex");
    expect(digest).toBe(OPERATION_CLASSES_DATA_SHA256);
  });

  test("shot-video launches on kie, atlasCloud and oxen (correction 10)", () => {
    expect(OPERATION_CLASSES["shot-video"].launchProviders).toEqual(["kie", "atlasCloud", "oxen"]);
  });

  test("change-interpretation is routed by price on gemini and openai, and its open finding is closed (L76)", () => {
    expect(OPERATION_CLASSES["change-interpretation"].routedByPrice).toBe(true);
    expect(OPERATION_CLASSES["change-interpretation"].launchProviders).toEqual(["gemini", "openai"]);
    expect(asObject(readJson(DATA)).findings).toEqual([]);
  });
  test("every class row matches the specification and no listed provider is excluded by sourced facts", () => {
    expect(classProblems(OPERATION_CLASSES, loadProviderCatalog().entries)).toEqual([]);
  });

  test("class controls detect a missing requirement and a provider whose offers all fail it", () => {
    const entries = loadProviderCatalog().entries;
    const missingRequirement = {
      ...OPERATION_CLASSES,
      "shot-video": { ...OPERATION_CLASSES["shot-video"], requiredCapabilities: ["imageToVideo"] },
    } satisfies Readonly<Record<OperationClass, OperationClassDefinition>>;
    expect(classProblems(missingRequirement, entries)).toContain("shot-video.requiredCapabilities");
    const excluded = entries.map((entry): CatalogEntry => entry.provider === "kie" && entry.operationClasses.includes("shot-video")
      ? { ...entry, capabilities: { ...entry.capabilities, startFrame: { value: false, source: { kind: "measurement", observedAt: "2026-11-11" } } } }
      : entry);
    expect(classProblems(OPERATION_CLASSES, excluded)).toContain("shot-video.launchProviders.kie");
  });

  test("each new launch provider needs a sourced capable entry", () => {
    const entries = loadProviderCatalog().entries;
    for (const [id, provider] of [["still-edit", "kie"], ["shot-edit", "fal"], ["model-3d", "kie"]] as const) {
      const added = { ...OPERATION_CLASSES, [id]: { ...OPERATION_CLASSES[id], launchProviders: [...OPERATION_CLASSES[id].launchProviders, provider] } };
      expect(classProblems(added, entries)).toContain(`${id}.launchProviders.${provider}`);
    }
    for (const [id, provider, capability] of [
      ["still-edit", "fal", "imageEdit"],
      ["shot-edit", "kie", "videoEdit"],
      ["model-3d", "atlasCloud", "imageTo3d"],
    ] as const) {
      const withoutEntries = entries.filter((entry) => entry.provider !== provider || !entry.operationClasses.includes(id));
      expect(classProblems(OPERATION_CLASSES, withoutEntries)).toContain(`${id}.launchProviders.${provider}`);
      const withoutSources = entries.map((entry): CatalogEntry => entry.provider === provider && entry.operationClasses.includes(id)
        ? { ...entry, capabilities: { ...entry.capabilities, [capability]: { unknown: true } } }
        : entry);
      expect(classProblems(OPERATION_CLASSES, withoutSources)).toContain(`${id}.launchProviders.${provider}`);
    }
  });


  test("owningStation returns a fixed station and requires one for every requesting class", () => {
    for (const operationClass of OPERATION_CLASS_IDS) {
      const { owningStation: owner } = OPERATION_CLASSES[operationClass];
      if (owner.kind === "fixed") {
        expect(owningStation(operationClass)).toBe(owner.station);
        expect(owningStation(operationClass, "elsewhere")).toBe(owner.station);
      }
    }
    for (const operationClass of ["still-edit", "shot-edit", "model-3d", "model-review", "gate-instrument", "change-interpretation", "agent-authoring"] as const) {
      expect(OPERATION_CLASSES[operationClass].owningStation).toEqual({ kind: "requesting" });
      expect(() => owningStation(operationClass)).toThrow("must be given");
      expect(() => owningStation(operationClass, "  ")).toThrow("must be given");
      expect(owningStation(operationClass, "direction-book")).toBe("direction-book");
    }
  });
});
