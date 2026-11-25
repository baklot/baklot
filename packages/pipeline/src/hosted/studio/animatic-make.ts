import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import type { StudioRevision } from "../../../../core/src/studio/revision.ts";
import { StateConflict } from "../production-state.ts";
import { studioAnimaticMeasurement, studioAnimaticReviewSource, StudioAnimaticRefused, type StudioAnimaticBuild } from "./animatic.ts";
import { parseStudioAnimaticEvidence, studioAnimaticEvidencePath, type StudioAnimaticEvidenceRecord } from "./animatic-record.ts";
import { readStudioArtifact, writeStudioArtifact } from "./artifact-store.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readEditorialRender } from "./editorial/renders.ts";
import { studioArtifactInputDigest } from "./graph.ts";
import type { StudioMediaRuntime } from "./media-ports.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { requestStudioReviewMedia, type StudioReviewMediaRequestResult } from "./review-media.ts";

/** How long the timeline file may take to reach the store: the same bound a render's own files have. */
const STORE_WINDOW_MS = 10 * 60 * 1000;

export type StudioAnimaticMakeRuntime = StudioRuntime & { readonly media: StudioMediaRuntime };

export interface StudioAnimaticRecordInput {
  /** What was rendered: the timeline file and the plan the renderer ran. */
  readonly build: StudioAnimaticBuild;
  /** The production plan the sources were read from. The animatic is recorded only while it is still the current plan. */
  readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number };
  readonly renderId: string;
  /** The artifacts the animatic was made from, kept on its revision. */
  readonly inputs: readonly ArtifactRef[];
  readonly expectedEpoch?: string | null;
}

export type StudioAnimaticRecorded =
  | { readonly kind: "recorded"; readonly revision: StudioRevision; readonly review: StudioReviewMediaRequestResult }
  /** The plan moved after the sources were read, so what was rendered answers an older plan. Nothing was written. */
  | { readonly kind: "stale" };

/**
 * Records a finished render as the `animatic`: the OTIO timeline into the store, then one transaction writing the revision
 * and the evidence sidecar that carries the measurement. The revision's digest is the timeline file's, so the gate reads
 * the bytes it judges. The review copy is requested once the revision stands; the screening opens when that copy is finished.
 */
export async function recordStudioAnimatic(rt: StudioAnimaticMakeRuntime, address: StudioAddress, input: StudioAnimaticRecordInput): Promise<StudioAnimaticRecorded> {
  const { build } = input;
  const render = await readEditorialRender(rt.db, address, input.renderId);
  if (render === null || render.state !== "finished" || render.outcome === null || render.outcome.status !== "ok") throw new StudioAnimaticRefused("invalid_sources", "the render has not finished");
  if (render.kind !== "cut" || render.planDigest !== studioDigest(build.program)) throw new StudioAnimaticRefused("invalid_sources", "the render is of another plan");
  const outcome = render.outcome;
  const program = outcome.outputs.find((output) => output.name === "program");
  if (program === undefined) throw new StudioAnimaticRefused("invalid_sources", "the render made no program");

  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  if (!state.plan.ok || state.plan.digest !== input.plan.digest) return { kind: "stale" };
  const inputDigest = studioArtifactInputDigest(state, "animatic");
  if (!inputDigest.ok) throw new StudioAnimaticRefused("invalid_sources", `the animatic's inputs are not current: ${inputDigest.reasons.join("; ")}`);

  const current = await readStudioArtifact(rt.db, { ...address, artifactId: "animatic" });
  const base = current?.pointer.revision ?? null;
  const revision = (base ?? 0) + 1;
  const animatic = { artifactId: "animatic", revision, digest: build.timeline.digest };
  const measurement = studioAnimaticMeasurement({ build, outcome, animatic, plan: input.plan });
  const record: StudioAnimaticEvidenceRecord = parseStudioAnimaticEvidence({
    format: "studio-animatic-evidence-v1", planRevision: input.plan.revision, measurement, timeline: build.timeline.text,
    media: Object.fromEntries(Object.entries(build.files).map(([path, file]) => [path, { digest: file.digest, bytes: file.bytes, mediaType: file.mediaType }])),
    render: { renderId: input.renderId, program: { digest: program.digest, bytes: program.bytes, mediaType: program.mediaType } },
  }, build.timeline.digest);

  const stored = await withArtifactScope({ untilMs: Date.now() + STORE_WINDOW_MS }, () =>
    rt.media.store.put({ ...address, unitId: "animatic", operation: input.renderId }, build.timeline.bytes, "application/json"));
  if (stored.digest !== build.timeline.digest) throw new StateConflict("the stored timeline differs from the timeline that was built");

  const written = await writeStudioArtifact(rt.db, {
    ...address, artifactId: "animatic", type: "animatic", baseRevision: base, content: null, digest: build.timeline.digest,
    author: { kind: "system", component: "studio.animatic" }, origin: "transform", summary: "Animatic",
    inputs: [...input.inputs], inputDigest: inputDigest.digest,
  }, {
    ...(rt.clock === undefined ? {} : { clock: rt.clock }),
    ...(input.expectedEpoch === undefined ? {} : { expectedEpoch: input.expectedEpoch }),
    guard: async (tx) => { tx.create(studioAnimaticEvidencePath(address, revision), record); },
  });
  if (written.revision !== revision) throw new StateConflict("the animatic revision moved while it was written");
  const review = await requestStudioReviewMedia(rt, address, studioAnimaticReviewSource(record, { productionId: address.productionId, version: revision }), null, undefined, input.expectedEpoch);
  return { kind: "recorded", revision: written, review };
}
