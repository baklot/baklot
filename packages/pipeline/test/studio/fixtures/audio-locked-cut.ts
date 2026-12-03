import type { ArtifactRef, ArtifactType } from "../../../../core/src/studio/common.ts";
import type { Transcript } from "../../../../core/src/studio/documents/transcript.ts";
import type { Json } from "../../../src/hosted/production-state.ts";
import { canonicalStateJson, publishJsonValue } from "../../../src/hosted/state-values.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { prepareStudioDecisionConsent } from "../../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../../src/hosted/studio/audio/recordings.ts";
import { studioCommissionPolicy } from "../../../src/hosted/studio/commission.ts";
import { CUT_UNIT, studioHeadPath, studioPolicyPath, studioProductionScope } from "../../../src/hosted/studio/contract.ts";
import { loadStudioBindingState, openStudioCutReview, readStudioLiveReviewBindings, readStudioProductionView } from "../../../src/hosted/studio/controller.ts";
import { readStudioHead } from "../../../src/hosted/studio/controller-core.ts";
import { deriveEditDecision } from "../../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../../src/hosted/studio/editorial/audio-cut.ts";
import { studioArtifactInputDigest, studioGateBinding } from "../../../src/hosted/studio/graph.ts";
import { STUDIO_RUN_FORMAT } from "../../../src/hosted/studio/kind.ts";
import { studioPipelineFor } from "../../../src/hosted/studio/pipelines.ts";
import { prepareStudioDecision, recordStudioDecision } from "../../../src/hosted/studio/review.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./audio-recording.ts";
import { passkeyResponse, testPasskeyVerifier } from "./greenlight-passkey.ts";
import { f1Release } from "./synthetic-production.ts";

export const release = f1Release();
const ref = ({ artifactId, revision, digest }: ArtifactRef): ArtifactRef => ({ artifactId, revision, digest });

/** A real recording, transcript, edit and accepted cut, with only the cut unit seeded in the in-memory run. */
export async function captionWorld() {
  const w = await audioRecordingFixture({ recordingId: "R01" });
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const transcript: Transcript = {
      schemaVersion: 1, recordingId: "R01", recording: file, text: "A recorded answer.", words: [
        { text: "A", startMs: 0, endMs: 300 }, { text: "recorded", startMs: 300, endMs: 800 }, { text: "answer.", startMs: 800, endMs: 1500 },
      ]
    };
    const transcriptId = "transcript/R01/1";
    const transcriptInput = studioArtifactInputDigest(await loadStudioBindingState(w.db, w.address), transcriptId);
    if (!transcriptInput.ok) throw new Error(transcriptInput.reasons.join("; "));
    const storedTranscript = await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [file] },
      ...w.address, artifactId: transcriptId, type: "transcript", baseRevision: null,
      content: transcript, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed fixture recording",
      inputs: [file], inputDigest: transcriptInput.digest
    }, { clock: AUDIO_CLOCK });
    const cut = studioAudioFirstCut([{ recordingId: "R01", order: 1, file, frames: 60 }], new Map(), 30)!;
    const writeDoc = async (artifactId: string, type: ArtifactType, content: Json) => {
      const old = await readStudioArtifact(w.db, { ...w.address, artifactId });
      return writeStudioArtifact(w.db, {
        lineage: { from: "sources", refs: [file] },
        ...w.address, artifactId, type, baseRevision: old?.revision.revision ?? null,
        content, author: w.person, origin: "human_edit", summary: "Caption test edit"
      }, { clock: AUDIO_CLOCK });
    };
    const timeline = await writeDoc("timeline", "timeline", cut.timeline as unknown as Json);
    const sound = await writeDoc("sound-edit", "sound-edit", cut.soundEdit as unknown as Json);
    const decisionState = await loadStudioBindingState(w.db, w.address);
    const decisionInput = studioArtifactInputDigest(decisionState, "edit-decision");
    if (!decisionInput.ok) throw new Error(decisionInput.reasons.join("; "));
    const editDecision = await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [ref(timeline), ref(sound), file] },
      ...w.address, artifactId: "edit-decision", type: "edit-decision", baseRevision: null,
      content: deriveEditDecision(cut.timeline, cut.soundEdit, decisionState) as unknown as Json, author: { kind: "system", component: "studio.edit-decision" },
      origin: "transform", summary: "Derived fixture edit", inputs: [ref(timeline), ref(sound)], inputDigest: decisionInput.digest
    }, { clock: AUDIO_CLOCK });

    // Seed a cut-only run as in evaluation.test.ts, with current instrument evidence; the real review records the human acceptance.
    const policy = studioCommissionPolicy(w.address.productionId, w.person, new Date(AUDIO_CLOCK()).toISOString(), { medium: "audio", release, confirmed: {} });
    await w.db.transaction(async (tx) => tx.set(studioPolicyPath(w.address.accountId, w.address.productionId, 1), policy));
    const state = await loadStudioBindingState(w.db, w.address, release);
    const binding = studioGateBinding(state, CUT_UNIT, "cut_lock", "instrument");
    if (!binding.ok) throw new Error(`cut binding: ${binding.reasons.join("; ")}`);
    const pipeline = studioPipelineFor("audio");
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const run = {
      schemaVersion: 1, id: "caption-fixture", pipelineId: pipeline.id, status: "active", activeStationIndex: 1,
      stations: pipeline.stations.map((station) => ({
        slug: station.slug, status: station.slug === "produce" ? "active" : "pending", lockedAt: null,
        units: station.slug === "produce" ? [{ id: "cut", outputs: [], requiredGates: ["cut_lock"], beats: [], gates: { cut_lock: { status: "pass", detail: "Fixture edit validity" } } }] : []
      })),
      createdAt: at, updatedAt: at
    };
    const evidence = [{
      station: "produce", unitId: "cut", gate: "cut_lock", binding: binding.binding,
      evidenceId: "fixture-cut-validity", instrumentAvailable: true, result: "pass", authority: "instrument", recordedAt: at
    }];
    const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run", JSON.parse(canonicalStateJson({ format: STUDIO_RUN_FORMAT, run, evidence })));
    const head = await readStudioHead(w.db, w.address);
    if (!head) throw new Error("fixture controller head missing");
    await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...head, runRef }));
    const review = await openStudioCutReview(w.db, w.address, {
      release, eligibleReviewersByRole: { owner: [w.person] },
      viewingDigests: [file.digest], workingDocumentsShown: []
    }, { clock: AUDIO_CLOCK });
    const prepared = await prepareStudioDecision(w.db, w.address, { actor: w.person, version: review.version, decision: { value: "approve" } }, { clock: AUDIO_CLOCK });
    const live = await readStudioLiveReviewBindings(w.db, w.address, release, prepared.challengeId);
    const consent = await prepareStudioDecisionConsent(w.rt, w.address, { refs: [ref(editDecision)] });
    await recordStudioDecision(w.db, w.address, { challengeId: prepared.challengeId, actor: w.person, response: passkeyResponse(prepared) },
      { verifier: testPasskeyVerifier, clock: AUDIO_CLOCK, live, consent });
    const lock = (await readStudioProductionView(w.db, w.address, release)).state.qualified?.get("locked")?.get("cut");
    if (!lock || "unavailable" in lock) throw new Error(`fixture cut did not lock: ${JSON.stringify(lock)}`);
    return { ...w, file, transcript, transcriptRef: ref(storedTranscript), cut };
  } catch (error) { await w.close(); throw error; }
}

