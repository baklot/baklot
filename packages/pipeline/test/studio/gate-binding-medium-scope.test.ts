import { expect, test } from "bun:test";
import type { StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { CUT_UNIT, studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_STARTER, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { starterEffectiveContent } from "./fixtures/starter-effective.ts";

const owner = { kind: "person" as const, accountId: "binding-owner" };
const productionId = "binding-production";
const policy = studioStarterPolicy(productionId, owner, "2026-11-16T00:00:00.000Z");
const starter: StudioArtifactSnapshot[] = STUDIO_STARTER.documents.map((doc) => {
 const content = starterEffectiveContent(doc.artifactId, doc.content);
 return { artifactId: doc.artifactId, type: doc.type, revision: 1, digest: studioDigest(content), content, inputDigest: null };
});
const snapshot = (artifactId: string, type: StudioArtifactSnapshot["type"], content: unknown): StudioArtifactSnapshot =>
 ({ artifactId, type, revision: 1, digest: studioDigest(content), content: content as never, inputDigest: null });
const stateOf = (medium: "picture" | "audio", extra: readonly StudioArtifactSnapshot[] = []) =>
 buildStudioBindingState({ productionId, artifacts: [...starter, ...extra], policy, release: STUDIO_GATE_RELEASE, medium });
const cutLock = (state: ReturnType<typeof stateOf>) => {
 const bound = studioGateBinding(state, CUT_UNIT, "cut_lock");
 if (!bound.ok) throw new Error(bound.reasons.join("; "));
 return bound.binding;
};

/** The binding of the starter picture production's cut lock on origin/main, before the recording set and audio relations were bound. */
const PICTURE_ON_MAIN = {
 artifactDigest: "sha256:c184edb5ed5e5ddee3aa8e6295ceb3d2a34332764532639d4babfa82f9260ac3",
 inputDigest: "sha256:bec0efd880219d18bfb8416b9bc84cd60432913c303bc4a11ccdb096b8e020d2",
};

test("a picture production's cut-lock binding is the one origin/main computed: audio-only inputs move no picture digest", () => {
 const picture = cutLock(stateOf("picture"));
 expect({ artifactDigest: picture.artifactDigest, inputDigest: picture.inputDigest }).toEqual(PICTURE_ON_MAIN);
});

test("an audio production's cut-lock binding moves with its recording set and with an authored handover", () => {
 const base = cutLock(stateOf("audio"));
 const set = (id: string) => snapshot("recording-set", "recording-set", { schemaVersion: 1, items: [{ recordingId: id }] });
 const relation = (kind: string) => snapshot("audio-relation/a~b", "audio-relation", { schemaVersion: 1, id: "a~b", from: "a", to: "b", kind });
 const withSet = cutLock(stateOf("audio", [set("R01")]));
 const otherSet = cutLock(stateOf("audio", [set("R02")]));
 expect(withSet.inputDigest).not.toBe(base.inputDigest);
 expect(otherSet.inputDigest).not.toBe(withSet.inputDigest);
 const handover = cutLock(stateOf("audio", [relation("j_cut")]));
 const changed = cutLock(stateOf("audio", [relation("l_cut")]));
 expect(handover.inputDigest).not.toBe(base.inputDigest);
 expect(changed.inputDigest).not.toBe(handover.inputDigest);
});
