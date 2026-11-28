import { describe, expect, test } from "bun:test";
import { STUDIO_SHARED_ASSETS, STUDIO_SHARED_ASSETS_SCHEMA_SHA256, validateSharedAssets } from "../../src/studio/shared-assets.ts";
import { STUDIO_SHARED_FREEZE_SCHEMA_SHA256, validateSharedFreeze } from "../../src/studio/shared-freeze.ts";
import { readJson, validatorFor } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

runMirrorAgreement("contracts/studio/shared-assets.schema.json", zodMirror(validateSharedAssets), STUDIO_SHARED_ASSETS_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/shared-freeze.schema.json", zodMirror(validateSharedFreeze), STUDIO_SHARED_FREEZE_SCHEMA_SHA256);

describe("shared registry and freeze invariants", () => {
  test("the runtime registry equals the authored data and validates", () => {
    expect(readJson("contracts/studio/shared-assets.json")).toEqual(STUDIO_SHARED_ASSETS);
    expect(validateSharedAssets(STUDIO_SHARED_ASSETS).valid).toBe(true);
    expect(STUDIO_SHARED_ASSETS.rights.stages).toContain("people");
  });

  test("each asset type admits only its specified project kinds", () => {
    const all = ["client", "brand", "franchise", "campaign", "series", "season", "other", "production"] as const;
    expect(STUDIO_SHARED_ASSETS.types.cast.layers).toEqual(all);
    expect(STUDIO_SHARED_ASSETS.types.canon.layers).toEqual(all);
    expect(STUDIO_SHARED_ASSETS.types["direction-book"].layers).toEqual(all);
    expect(STUDIO_SHARED_ASSETS.types.references.layers).toEqual(["brand", "franchise", "campaign", "series", "season", "other", "production"]);
    expect(STUDIO_SHARED_ASSETS.types.brand.layers).toEqual(["client", "brand"]);
    expect(STUDIO_SHARED_ASSETS.types.product.layers).toEqual(["client", "brand", "campaign", "production"]);
    expect(STUDIO_SHARED_ASSETS.types.ident.layers).toEqual(["client", "brand", "campaign"]);
  });

  test("rejects unnamed whole assets, duplicate kinds and unlisted kinds", () => {
    const registry = structuredClone(STUDIO_SHARED_ASSETS) as unknown as { kinds: { id: string; label: string }[]; types: Record<string, { name?: string; kind?: string }> };
    delete registry.types.brand!.name;
    expect(validateSharedAssets(registry).valid).toBe(false);
    registry.types.brand!.name = "Brand";
    registry.kinds.push({ ...registry.kinds[0]! });
    expect(validateSharedAssets(registry).valid).toBe(false);
    registry.kinds.pop();
    registry.kinds = registry.kinds.filter((kind) => kind.id !== "brand");
    expect(validateSharedAssets(registry).valid).toBe(false);
  });

  test("schema and mirror reject invalid union rules and unknown stages", () => {
    const schema = validatorFor("https://backlot.local/contracts/studio/shared-assets.schema.json");
    const registry = structuredClone(STUDIO_SHARED_ASSETS) as unknown as { types: Record<string, { key?: string; stages?: string[]; domains?: unknown }> };
    registry.types["direction-book"]!.key = "id";
    expect(schema(registry)).toBe(false);
    expect(validateSharedAssets(registry).valid).toBe(false);
    delete registry.types["direction-book"]!.key;
    registry.types["direction-book"]!.stages!.push("unknown-stage");
    expect(schema(registry)).toBe(false);
    expect(validateSharedAssets(registry).valid).toBe(false);
    registry.types["direction-book"]!.stages!.pop();
    delete registry.types.canon!.domains;
    expect(schema(registry)).toBe(false);
    expect(validateSharedAssets(registry).valid).toBe(false);
  });

  test("rejects an unsorted freeze and an artifact type that disagrees with its id", () => {
    const freeze = structuredClone(readJson("contracts/studio/shared-freeze/valid-release.json")) as { layers: { artifactId: string; type: string }[] };
    freeze.layers.reverse();
    expect(validateSharedFreeze(freeze).valid).toBe(false);
    freeze.layers.reverse();
    freeze.layers[0]!.type = "canon";
    expect(validateSharedFreeze(freeze).valid).toBe(false);
  });
});
