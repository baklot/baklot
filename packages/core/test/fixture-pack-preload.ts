import { mock } from "bun:test";
import { resolve } from "node:path";
import { createFixturePack } from "../../../apps/studio/proof/fixture-pack/index.ts";
import { providerData, renderData, reviewData } from "../../../apps/studio/proof/fixture-pack/data.ts";
import { pack as starter } from "../../../packs/starter/index.ts";
import manifest from "../../../packs/starter/pack.json";
import release from "../../../packs/starter/release.json";
import evidence from "../../../packs/starter/content/evidence.json";

if (process.env["BACKLOT_TEST_STARTER"] !== "1") {
 const fixture = createFixturePack();
 process.once("exit", fixture.cleanup);
 mock.module(resolve(import.meta.dir, "../../pipeline/src/hosted/studio/pack-link.ts"), () => ({
  packManifest: manifest,
  packRelease: release,
  packEvidence: evidence,
  packRoot: () => fixture.root,
  packCode: { ...starter, providerData, render: { ...starter.render, ...renderData }, review: reviewData }, // t2-r2
 }));
}
