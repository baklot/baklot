import { mock } from "bun:test";
import { resolve } from "node:path";
import { createFixturePack } from "../../../apps/studio/proof/fixture-pack/index.ts";
import { fixtureEvidence, fixtureInstruments, fixtureManifest, fixtureRelease, inspectionSkips, providerData, renderData, reviewData } from "../../../apps/studio/proof/fixture-pack/data.ts";
import { pack as starter } from "../../../packs/starter/index.ts";

if (process.env["BACKLOT_TEST_STARTER"] !== "1") {
 const fixture = createFixturePack();
 process.once("exit", fixture.cleanup);
 mock.module(resolve(import.meta.dir, "../../pipeline/src/hosted/studio/pack-link.ts"), () => ({
  packManifest: fixtureManifest,
  packRelease: fixtureRelease(),
  packEvidence: fixtureEvidence,
  packRoot: () => fixture.root,
  packCode: { ...starter, providerData, instruments: { ...starter.instruments, ...fixtureInstruments }, inspectionSkips: { ...starter.inspectionSkips, ...inspectionSkips }, render: { ...starter.render, ...renderData }, review: reviewData },
 }));
}
