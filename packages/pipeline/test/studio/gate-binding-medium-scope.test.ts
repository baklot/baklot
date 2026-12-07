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
 buildStudioBindingState({ productionId, artifacts: [...starter, ...extra], policy, release: STUDIO_GATE_RELEASE(), medium });
const cutLock = (state: ReturnType<typeof stateOf>) => {
 const bound = studioGateBinding(state, CUT_UNIT, "cut_lock");
 if (!bound.ok) throw new Error(bound.reasons.join("; "));
 return bound.binding;
};

/**
 * The picture cut-lock binding, all six slots. The artifact and input digests are origin/main's, and the rubric and config digests come from the
 * policy record, not the release. The control and implementation digests move with the regenerated release: edit-validity-buildtimeline's
 * document control and the implementation digests of the instruments this gate reads. Any other slot that moves fails this pin.
 */
const PICTURE_CUT_LOCK = {
 artifactDigest: "sha256:c184edb5ed5e5ddee3aa8e6295ceb3d2a34332764532639d4babfa82f9260ac3",
 inputDigest: "sha256:bec0efd880219d18bfb8416b9bc84cd60432913c303bc4a11ccdb096b8e020d2",
 rubricDigest: "sha256:4ebbc8de01c9ec4fa4c1b728f9ccbf33db71de69c3f8fe28a7a68477a4360c75",
 configDigest: "sha256:9c0a04511b868ee2836bce54f68274101b7225a7181a3aecc62a13db50a0fede",
 controlDigest: "sha256:744512816d8d96f1a3c287d6db830e56f1a0a603b0cce01b5f4e9d27c783452a",
 implementationDigest: "sha256:9582bfea314374a5972e0f8df0708671eb3d8d4a765c2c13cf1985365ddcee00",
};

test("a picture production's cut-lock binding pins all six slots: audio-only inputs move no picture digest", () => {
 expect(cutLock(stateOf("picture"))).toEqual(PICTURE_CUT_LOCK);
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
