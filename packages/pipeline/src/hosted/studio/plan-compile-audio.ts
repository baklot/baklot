import { validateProductionPlanAudioV1, type ProductionPlanAudioV1 } from "../../../../core/src/production-plan-audio-v1.ts";
import { recordIdSchema, type ArtifactRef, type ArtifactType } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import type { Brief } from "../../../../core/src/studio/documents/brief.ts";
import type { Cast } from "../../../../core/src/studio/documents/cast.ts";
import type { Constraints } from "../../../../core/src/studio/documents/constraints.ts";
import type { Deliverables } from "../../../../core/src/studio/documents/deliverables.ts";
import type { RecordingPlan } from "../../../../core/src/studio/documents/recording-plan.ts";
import type { Script } from "../../../../core/src/studio/documents/script.ts";
import type { VoiceDirection } from "../../../../core/src/studio/documents/voice-direction.ts";
import { STUDIO_AUDIO_COMPILED_CONTRACT_TYPES, STUDIO_AUDIO_REQUIRED_COMPILE_TYPES, studioDigest, type StudioCompileFailure } from "./contract.ts";
import type { StudioCompileDocument } from "./plan-compile.ts";

export type StudioAudioPlanCompileResult =
  | { readonly ok: true; readonly plan: ProductionPlanAudioV1; readonly digest: string; readonly inputs: ArtifactRef[] }
  | { readonly ok: false; readonly failures: StudioCompileFailure[] };

type Failure = StudioCompileFailure;
const fail = (artifactId: string | undefined, field: string, reason: string): Failure =>
  artifactId === undefined ? { field, reason } : { artifactId, field, reason };
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** Compile the current sound-only documents without reading or writing state. */
export function compileStudioAudioPlan(documents: readonly StudioCompileDocument[]): StudioAudioPlanCompileResult {
  const sorted = [...documents].sort((a, b) => compareText(a.artifactId, b.artifactId));
  const failures: Failure[] = [];
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.artifactId === sorted[index - 1]!.artifactId) failures.push(fail(sorted[index]!.artifactId, "artifactId", "appears more than once in the compile input"));
  }
  if (failures.length) return { ok: false, failures };
  const compiled = sorted.filter((doc) => STUDIO_AUDIO_COMPILED_CONTRACT_TYPES.includes(doc.type));
  for (const type of STUDIO_AUDIO_REQUIRED_COMPILE_TYPES) {
    if (!compiled.some((doc) => doc.type === type)) failures.push(fail(undefined, type, `the compile requires a ${type} document`));
  }
  const singles = new Map<ArtifactType, StudioCompileDocument>();
  for (const doc of compiled) {
    if (singles.has(doc.type)) failures.push(fail(doc.artifactId, "type", `a plan takes one ${doc.type} document`));
    else singles.set(doc.type, doc);
    if (studioDigest(doc.content) !== doc.digest) {
      failures.push(fail(doc.artifactId, "digest", "does not match the document content"));
      continue;
    }
    const validate = studioDocumentValidator(doc.type);
    if (validate === undefined) {
      failures.push(fail(doc.artifactId, "type", `${doc.type} is not a compiled contract type`));
      continue;
    }
    const result = validate(doc.content);
    if (!result.valid) {
      for (const failure of result.failures) {
        // The recording mirror already catches duplicate order. Keep the compile's specified wording.
        const match = doc.type === "recording-plan" && failure.reason === "recording order is duplicated"
          ? /^recordings\[(\d+)\]\.order$/.exec(failure.field) : null;
        const recordings = (doc.content as unknown as RecordingPlan | null)?.recordings;
        const order = match === null ? undefined : recordings?.[Number(match[1])]?.order;
        failures.push(fail(doc.artifactId, failure.field, order === undefined ? failure.reason : `order ${order} is used twice`));
      }
    }
  }
  if (failures.length) return { ok: false, failures };

  // Every value below passed its registered mirror and all required singletons are present.
  const briefDoc = singles.get("brief")!;
  const constraintsDoc = singles.get("constraints")!;
  const castDoc = singles.get("cast")!;
  const canonDoc = singles.get("canon")!;
  const scriptDoc = singles.get("script")!;
  const voiceDoc = singles.get("voice-direction")!;
  const recordingDoc = singles.get("recording-plan")!;
  const brief = briefDoc.content as unknown as Brief;
  const constraints = constraintsDoc.content as unknown as Constraints;
  const cast = castDoc.content as unknown as Cast;
  const script = scriptDoc.content as unknown as Script;
  const voice = voiceDoc.content as unknown as VoiceDirection;
  const recordingPlan = recordingDoc.content as unknown as RecordingPlan;
  const deliverablesDoc = singles.get("deliverables");
  const deliverables = deliverablesDoc?.content as unknown as Deliverables | undefined;

  if (constraints.timebase.kind !== "audio") failures.push(fail(constraintsDoc.artifactId, "timebase.kind", "the audio plan needs a sound timebase: its sample rate places every recording"));
  if (!cast.members.some((member) => member.role === "narrator")) failures.push(fail(castDoc.artifactId, "members", "the listening rough needs a narrator's voice to read the plan"));
  const sceneIds = new Set(script.scenes.map((scene) => scene.id));
  const castById = new Map(cast.members.map((member) => [member.id, member] as const));
  const invalidConsentFields = new Set<string>();
  const scriptById = new Map(script.lines.map((line) => [line.id, line] as const));
  const voiceByLine = new Map(voice.lines.map((line) => [line.lineId, line] as const));
  const assignments = new Map<string, RecordingPlan["recordings"]>();
  recordingPlan.recordings.forEach((recording, index) => {
    if (!sceneIds.has(recording.segmentId)) failures.push(fail(recordingDoc.artifactId, `recordings[${index}].segmentId`, "names no scene of the script"));
    const ordinal = recording.speakerIds.length;
    const recordingField = `recordings[${index}].id`;
    const recordingIdValid = recordIdSchema.safeParse(`consent-${recording.id}-${ordinal}-x`).success;
    if (!recordingIdValid) invalidConsentFields.add(recordingField);
    recording.speakerIds.forEach((id, position) => {
      const member = castById.get(id);
      const field = `recordings[${index}].speakerIds[${position}]`;
      if (member === undefined) failures.push(fail(recordingDoc.artifactId, field, "names no cast member"));
      else if (member.role !== "known_person" || !member.rightsRequired.voice) failures.push(fail(recordingDoc.artifactId, field, "is recorded, so it must be a real person whose voice needs consent"));
      if (member?.role === "known_person") {
        const castField = `cast.members[${cast.members.indexOf(member)}].id`;
        const castIdValid = recordIdSchema.safeParse(`consent-x-${ordinal}-${member.id}`).success;
        if (!castIdValid) invalidConsentFields.add(castField);
        if (recordingIdValid && castIdValid && !recordIdSchema.safeParse(`consent-${recording.id}-${ordinal}-${member.id}`).success) {
          invalidConsentFields.add(recordingField);
          invalidConsentFields.add(castField);
        }
      }
    });
    recording.lineIds.forEach((id, position) => {
      if (!scriptById.has(id)) failures.push(fail(recordingDoc.artifactId, `recordings[${index}].lineIds[${position}]`, "names no line of the script"));
      const found = assignments.get(id) ?? [];
      found.push(recording);
      assignments.set(id, found);
    });
  });
  for (const field of invalidConsentFields) {
    failures.push(fail(field.startsWith("cast.") ? castDoc.artifactId : recordingDoc.artifactId, field,
      "cannot be used in a consent record: use letters, digits, hyphens and underscores, and keep the id short"));
  }
  script.lines.forEach((line, index) => {
    const recorded = assignments.get(line.id) ?? [];
    if (recorded.length === 0) failures.push(fail(scriptDoc.artifactId, `lines[${index}]`, "is in no recording of the recording plan"));
    else if (recorded.length !== 1) failures.push(fail(scriptDoc.artifactId, `lines[${index}]`, `is in ${recorded.length} recordings; a line is in exactly one`));
    if (!voiceByLine.has(line.id)) failures.push(fail(scriptDoc.artifactId, `lines[${index}]`, "has no voice direction"));
  });
  voice.lines.forEach((line, index) => {
    if (!scriptById.has(line.lineId)) failures.push(fail(voiceDoc.artifactId, `lines[${index}].lineId`, "names no script line"));
    for (const recording of assignments.get(line.lineId) ?? []) {
      if (!recording.speakerIds.includes(line.speakerId)) failures.push(fail(voiceDoc.artifactId, `lines[${index}]`, `is spoken by ${line.speakerId}, who is not heard in recording ${recording.id}`));
    }
  });
  for (const [id, output] of Object.entries(deliverables?.outputs ?? {})) {
    if (output.kind !== "sound") failures.push(fail(deliverablesDoc!.artifactId, `outputs.${id}.kind`, "a sound-only production delivers sound only"));
  }
  if (failures.length || constraints.timebase.kind !== "audio") return { ok: false, failures };

  const sampleRate = constraints.timebase.sampleRate;
  const plan = {
    schemaVersion: 1,
    medium: "audio",
    title: brief.title,
    brief: brief.purpose,
    canonVersion: studioDigest(canonDoc.content),
    sampleRate,
    durationEnvelope: { ...constraints.timebase.envelope },
    cast: cast.members.flatMap<ProductionPlanAudioV1["cast"][number]>((member) => {
      if (member.role === "narrator") return [{ id: member.id, name: member.name, role: member.role, voiceId: member.voiceId }];
      if (member.role === "known_person") return [{ id: member.id, name: member.name, role: member.role, personId: member.personId }];
      return [];
    }),
    recordings: [...recordingPlan.recordings].sort((a, b) => a.order - b.order).map((recording) => ({
      id: recording.id, order: recording.order, segmentId: recording.segmentId, where: recording.where,
      speakerIds: [...recording.speakerIds], lineIds: [...recording.lineIds], targetSamples: Math.round(recording.targetSeconds * sampleRate),
    })),
    lines: script.lines.map((line) => ({ id: line.id, recordingId: assignments.get(line.id)![0]!.id, speakerId: voiceByLine.get(line.id)!.speakerId, text: line.text })),
    prohibitions: constraints.prohibitions.map((prohibition) => ({ kind: prohibition.kind, scope: "production", detail: prohibition.detail })),
    contractDocuments: compiled.map((doc) => ({ artifactId: doc.artifactId, digest: doc.digest })),
    deliverables: Object.entries(deliverables?.outputs ?? {}).sort(([a], [b]) => compareText(a, b)).map(([id, output]) => ({ id, output })),
  };
  const validated = validateProductionPlanAudioV1(plan);
  if (!validated.valid || validated.plan === undefined) return { ok: false, failures: validated.failures.map(({ field, reason }) => fail(undefined, field, reason)) };
  const inputs: ArtifactRef[] = compiled.map((doc) => ({ artifactId: doc.artifactId, revision: doc.revision, digest: doc.digest }));
  return { ok: true, plan: validated.plan, digest: studioDigest(validated.plan), inputs };
}
