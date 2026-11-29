import type { Json, StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import { upgradeStudioCutPolicy } from "../../../src/hosted/studio/production-policy.ts";
import { ADDRESS, FLOW_TAKE_FRAMES, clock } from "./produce-flow.ts";
import { f3Documents, seedF3 } from "./produce-production.ts";

/**
 * Fixture F3 with joins: a generated bridge between SH02 and SH03 (12 frames, and both shots carry 12 frames of handle) and a
 * stitched passage P1 of SH03 and SH04. The plan compiles and the intent gates pass as they do for F3; nothing else is added, so
 * the production is the one a person gets when Transitions asks for a bridge and a passage.
 */
export const BRIDGE_ID = "SH02~SH03";
export const BRIDGE_PROMPT = "A short interstitial conditioned on the last frame of SH02 and the first frame of SH03.";

export function joinsDocuments() {
  const mapped = f3Documents({ generatedTakeFrames: FLOW_TAKE_FRAMES }).map((doc) => {
    const content = doc.content;
    if (doc.type !== "shot-contract" || content === null || typeof content !== "object" || Array.isArray(content)) return doc;
    return ["SH02", "SH03", "SH04"].includes(String(content["id"]))
      ? { ...doc, content: { ...content, handleFrames: 12, measures: { medium: "photoreal", renderStyle: "natural light in a room", forbidText: true, clauses: [], tracks: [] } } as Json } : doc;
  });
  return [
    ...mapped,
    {
      artifactId: `transition/${BRIDGE_ID}`, type: "transition" as const,
      content: { schemaVersion: 1, id: BRIDGE_ID, from: "SH02", to: "SH03", intent: "Carry the light across the change of room.", method: "generated_bridge", frames: 12, audioRelation: "none", prompt: BRIDGE_PROMPT } as Json,
    },
    {
      artifactId: "passage/P1", type: "passage" as const,
      content: {
        schemaVersion: 1, id: "P1", intent: "One unbroken push through the warm room.", segments: ["SH03", "SH04"], construction: "stitched",
        continuity: { subjects: ["the room"], geography: "the same room", lighting: "warm, fading", cameraPath: "a slow push", audioBed: "room tone" },
      } as Json,
    },
  ];
}

/** Seeds the joins production into `db`, upgrades its policy with the join gate records, and returns the release. */
export async function seedJoinsProduction(db: StateDatabase, ownerAccountId?: string, address: StudioAddress = ADDRESS): Promise<StudioGateRelease> {
  const seeded = await seedF3(db, {
    clock, ...(ownerAccountId === undefined ? {} : { ownerAccountId }),
    custom: { address, documents: joinsDocuments(), shotIds: ["SH01", "SH02", "SH03", "SH04"], cueIds: ["l1"], mediaDigest: async () => null },
  });
  await upgradeStudioCutPolicy(db, address, null, clock);
  return seeded.release;
}
