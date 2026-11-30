import { describe, expect, test } from "bun:test";
import { INSTRUMENT_MODULES, implementationClosure, readRepo } from "../../../scripts/studio/gate-release.ts";
import { OPERATION_CLASS_IDS, OPERATION_CLASSES, type OperationClass } from "../src/operation-classes.ts";
import { assertKindsOfWork, STUDIO_KINDS, STUDIO_KIND_IDS, studioKind, studioKindOf, type StudioKind } from "../src/kinds-of-work.ts";
import { categoryOfClass, PROVIDER_CATEGORIES } from "../src/provider-records.ts";

describe("kinds of work", () => {
  test("twelve kinds, and every class is in exactly one", () => {
    expect(STUDIO_KINDS).toHaveLength(12);
    const seen = STUDIO_KINDS.flatMap((kind) => kind.classes);
    expect([...seen].sort()).toEqual([...OPERATION_CLASS_IDS].sort());
    expect(new Set(seen).size).toBe(OPERATION_CLASS_IDS.length);
    for (const cls of OPERATION_CLASS_IDS) expect(STUDIO_KINDS.filter((kind) => kind.classes.includes(cls))).toHaveLength(1);
  });

  test("the grouping is derived from the classes' service capabilities, not typed twice", () => {
    const derived = new Map<string, OperationClass[]>();
    for (const cls of OPERATION_CLASS_IDS) {
      const key = [...OPERATION_CLASSES[cls].serviceCapabilities].sort().join("+");
      derived.set(key, [...(derived.get(key) ?? []), cls]);
    }
    expect([...derived.values()].map((classes) => [...classes].sort()).sort()).toEqual(STUDIO_KINDS.map((kind) => [...kind.classes].sort()).sort());
    for (const kind of STUDIO_KINDS) {
      for (const cls of kind.classes) expect(categoryOfClass(cls)).toBe(kind.category);
      expect(studioKindOf(kind.classes[0]!).id).toBe(kind.id);
    }
  });

  test("columns follow the category order and the ids are unique", () => {
    const positions = STUDIO_KINDS.map((kind) => PROVIDER_CATEGORIES.findIndex((category) => category.id === kind.category));
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(new Set(STUDIO_KIND_IDS).size).toBe(12);
    expect(studioKind("shots")?.label).toBe("Shots from a still");
    expect(studioKind("nothing")).toBeNull();
  });

  test("negative controls: a class taken out, moved, repeated or merged across capability sets fails", () => {
    const without = (id: string, cls: OperationClass): StudioKind[] => STUDIO_KINDS.map((kind) => kind.id === id ? { ...kind, classes: kind.classes.filter((item) => item !== cls) } : kind);
    expect(() => assertKindsOfWork(without("stills", "shot-still"))).toThrow("is in no kind");
    expect(() => assertKindsOfWork(STUDIO_KINDS.map((kind) => kind.id === "speech" ? { ...kind, classes: [] } : kind))).toThrow("has no class");
    expect(() => assertKindsOfWork(STUDIO_KINDS.map((kind) => kind.id === "stills" ? { ...kind, classes: [...kind.classes, "final-voice" as const] } : kind))).toThrow();
    expect(() => assertKindsOfWork(STUDIO_KINDS.map((kind) => kind.id === "music" ? { ...kind, classes: [...kind.classes, "poc-study" as const] } : kind))).toThrow();
    expect(() => assertKindsOfWork(STUDIO_KINDS.map((kind) => kind.id === "stills" ? { ...kind, classes: ["poc-study", "board-study"] } : kind))).toThrow("is in no kind");
    expect(() => assertKindsOfWork([...STUDIO_KINDS].reverse())).toThrow("not in category order");
    expect(() => assertKindsOfWork([...STUDIO_KINDS, STUDIO_KINDS[0]!])).toThrow("appears twice");
    expect(() => assertKindsOfWork(STUDIO_KINDS.map((kind) => kind.id === "speech" ? { ...kind, category: "music" as const } : kind))).toThrow("wrong category");
    expect(() => assertKindsOfWork(STUDIO_KINDS)).not.toThrow();
  });

  test("no file in any instrument's release closure imports this module, so it moves no pin", () => {
    for (const [id, module] of Object.entries(INSTRUMENT_MODULES)) {
      const closure = Object.keys(implementationClosure(id, module, readRepo));
      expect(closure.filter((file) => file.endsWith("kinds-of-work.ts"))).toEqual([]);
    }
  });
});
