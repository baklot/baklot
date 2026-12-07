import { expect, test } from "bun:test";
import type { StudioMeasurePort } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { testDeps } from "./support.ts";

test("server runtime keeps the configured catalog and measure port", () => {
 const catalog = loadProviderCatalog().entries;
 const measure: StudioMeasurePort = { async measure() { return { checks: [] }; } };
 const deps = { ...testDeps(), catalog, measure };
 const runtime = studioRuntimeOf(deps);
 expect(runtime.catalog).toBe(catalog);
 expect(runtime.measure).toBe(measure);
});
