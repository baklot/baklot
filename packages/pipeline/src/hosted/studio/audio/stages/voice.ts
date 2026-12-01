import { validateRecordingSet, type RecordingSet } from "../../../../../../core/src/studio/documents/recording-set.ts";
import type { StudioReviewSource } from "../../../../../../core/src/studio/review-media.ts";
import { StateValueIntegrityError } from "../../../state-values.ts";
import { readStudioArtifact } from "../../artifact-store.ts";
import type { StudioAddress } from "../../controller-core.ts";
import { dayMonthOf, UNKNOWN_MAKER } from "../../production-stage-support.ts";
import { ledgerRights } from "../../production-rights.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../../review-media.ts";
import { studioRightsCover } from "../../rights-ledger.ts";
import { studioNothingMade, type StudioBlock } from "../../stage-view.ts";
import type { StudioStageModule } from "../../stages/generic.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioConsentHeldLine, studioRecordingConsent } from "../consent.ts";
import { studioAudioPlanOf, studioAudioRecordingsInOrder, studioAudioSpeakersOf } from "../plan.ts";
import { STUDIO_RECORDINGS_CLOSED_LINE, studioRecordingsOpen } from "../recording-gate.ts";
import { STUDIO_RECORDING_MEDIA_TYPES } from "../recordings.ts";
import { readStudioTranscriptionJobs } from "../transcription-work.ts";
import { readStudioTranscripts } from "../transcripts.ts";

const timeOf = (seconds: number): string => {
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
};

function recordingSetOf(content: unknown): RecordingSet {
  const checked = validateRecordingSet(content);
  if (!checked.valid) throw new StateValueIntegrityError("the recording set does not match its document schema");
  const seen = new Set<string>();
  for (const item of checked.value.items) {
    const prefix = `recording/${item.recordingId}/`;
    if (seen.has(item.recordingId) || (item.file !== null &&
      (!item.file.artifactId.startsWith(prefix) || !/^[1-9][0-9]*$/.test(item.file.artifactId.slice(prefix.length))))) {
      throw new StateValueIntegrityError("the recording set names an invalid recording");
    }
    seen.add(item.recordingId);
  }
  return checked.value;
}

export const stage: StudioStageModule = {
  async reviewSource(rt, address, version, stageId, stat) {
    if (stageId !== "voice") return null;
    const set = await readStudioArtifact(rt.db, { ...address, artifactId: "recording-set", revision: version });
    if (set === null) return null;
    const items = recordingSetOf(set.content).items.filter((item) => item.file !== null);
    if (items.length === 0) return null;
    const snapshot = await captureStudioAudioConsent(rt.db, address);
    if (snapshot.medium !== "audio") return null;
    const files = items.map((item) => item.file!);
    const covered = () => rt.db.transaction(async (tx) => {
      const at = new Date((rt.clock ?? Date.now)()).toISOString();
      return (await studioAudioReviewConsent(tx, address, at, snapshot, { refs: files, digests: files.map((file) => file.digest) })).covered;
    });
    if (!(await covered())) return null;

    const get = stat ?? (rt.media === undefined ? null : (target: StudioAddress, digest: string) => rt.media!.store.stat(target, digest));
    if (get === null) return null;
    const stored = await Promise.all(files.map((file) => get(address, file.digest)));
    if (stored.some((file, index) => file === null || file.digest !== files[index]!.digest || !(STUDIO_RECORDING_MEDIA_TYPES as readonly string[]).includes(file.mediaType))) return null;
    if (!(await covered())) return null;
    const parts = stored.map((file) => ({ digest: file!.digest, mediaType: file!.mediaType as typeof STUDIO_RECORDING_MEDIA_TYPES[number] }));
    const program: StudioReviewSource["programs"][number] = parts.length === 1
      ? { key: "DEFAULT_MEDIA", digest: parts[0]!.digest, mediaType: parts[0]!.mediaType }
      : { key: "DEFAULT_MEDIA", mediaType: "audio/mp4", parts };
    return {
      schemaVersion: 1, productionId: address.productionId, stageId, version, label: `Version ${version}`,
      title: "The recordings", rate: null, frames: null, programs: [program],
      tracks: [{ id: "A1", kind: "Audio", label: "Recordings", items: [{ id: "recordings", label: "Recordings", description: null, start: 0, duration: 1, source: { artifactId: "recording-set", revision: set.revision.revision, digest: set.revision.digest, start: 0, duration: 1 } }] }],
      markers: [], joins: null,
    };
  },
  reviewSourceStateOnly: true,
  async made(ctx) {
    const plan = studioAudioPlanOf(ctx.binding);
    if (plan === null) return studioNothingMade();
    const set = ctx.binding.artifacts.get("recording-set");
    const items = set === undefined ? [] : recordingSetOf(set.content).items;
    const [rights, transcripts, work] = await Promise.all([
      ledgerRights(ctx.rt.db, ctx.address), readStudioTranscripts(ctx.rt.db, ctx.address, ctx.rt.clock), readStudioTranscriptionJobs(ctx.rt.db, ctx.address),
    ]);
    const at = new Date((ctx.rt.clock ?? Date.now)()).toISOString();
    const recordingsOpen = studioRecordingsOpen(ctx.rt.db);
    const recordings = studioAudioRecordingsInOrder(plan);
    const details = await Promise.all(recordings.map(async (recording) => {
      const speakers = studioAudioSpeakersOf(plan, recording);
      const file = items.find((item) => item.recordingId === recording.id)?.file ?? null;
      const ordinal = file === null ? null : file.artifactId.slice(file.artifactId.lastIndexOf("/") + 1);
      const artifact = file === null ? null : await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: file.artifactId, revision: file.revision });
      if (file !== null && (artifact === null || artifact.revision.digest !== file.digest)) {
        throw new StateValueIntegrityError("the recording set names a missing recording");
      }
      const media = file === null || !ctx.rt.media ? null : await ctx.rt.media.store.stat(ctx.address, file.digest);
      const hold = file === null ? null : studioRecordingConsent(rights, recording.id, file, at, plan, recordingsOpen);
      const grants = speakers.map((speaker) => {
        if (speaker.role !== "known_person") return null;
        const use = file === null ? null : rights.find((entry) => entry.kind === "consent" && entry.subject === speaker.personId
          && entry.cites !== null && entry.scope === "cue" && entry.scopeId === recording.id && entry.useId === `consent-${recording.id}-${ordinal}-${speaker.id}`);
        if (file !== null && use === undefined) return null;
        const result = studioRightsCover(rights, { kind: "consent", subject: speaker.personId, at, scope: "cue", scopeId: recording.id,
          ...(use ? { cites: use.cites, terms: use.terms } : { terms: { commercialUse: ctx.binding.policy?.nonCommercial === true ? "prohibited" : "allowed" } }) });
        return result.covered ? result.grant : null;
      });
      const consent = hold !== null && !hold.covered
        ? hold.reason === "recordings_closed" ? "Held"
          : hold.reason === "rights_withdrawn" && hold.withdrawnAt !== null ? `Withdrawn on ${dayMonthOf(hold.withdrawnAt)}` : "Missing"
        : grants.every((grant) => grant !== null)
          ? `On record: ${grants.map((grant) => grant!.terms.commercialUse === "allowed" ? "Commercial use allowed" : "No commercial use").join(", ")}` : file === null ? "Missing" : "On record";
      const transcript = file !== null && transcripts.some((entry) => !("withheld" in entry) && entry.recordingId === recording.id && entry.recording.artifactId === file.artifactId
        && entry.recording.revision === file.revision && entry.recording.digest === file.digest);
      const job = work?.jobs[recording.id];
      const currentJob = file !== null && job?.file.artifactId === file.artifactId && job.file.revision === file.revision && job.file.digest === file.digest ? job : null;
      const words = hold !== null && !hold.covered ? (hold.reason === "recordings_closed" ? studioConsentHeldLine(hold.reason) : "Words withheld.") : transcript ? "Written down"
        : currentJob?.state === "held" && currentJob.reason === "speech_unavailable" ? "The speech tool is unavailable. The words cannot be written down yet."
          : currentJob?.state === "held" ? "The words could not be written down." : "Writing down the words.";
      let withdrawnSpeaker: string | null = null;
      if (hold !== null && !hold.covered && hold.reason === "rights_withdrawn" && hold.withdrawnAt !== null) {
        for (const speaker of speakers) {
          if (speaker.role !== "known_person") continue;
          let use = rights.find((entry) => entry.kind === "consent" && entry.subject === speaker.personId
            && entry.useId === `consent-${recording.id}-${ordinal}-${speaker.id}` && entry.scope === "cue" && entry.scopeId === recording.id);
          const seen = new Set<string>();
          while (use !== undefined && !seen.has(use.useId)) {
            seen.add(use.useId);
            const replacements = rights.filter((entry) => entry.replaces === use!.useId);
            if (replacements.length === 0) break;
            use = replacements.length === 1 ? replacements[0] : undefined;
          }
          const grant = use === undefined ? undefined : rights.find((entry) => entry.useId === use!.cites
            && entry.kind === "consent" && entry.subject === speaker.personId && entry.cites === null);
          if (grant?.status === "withdrawn" && grant.withdrawnAt === hold.withdrawnAt) {
            withdrawnSpeaker = speaker.name;
            break;
          }
        }
      }
      const uploadLine = hold !== null && !hold.covered && hold.reason === "rights_withdrawn" && hold.withdrawnAt !== null
        ? `${ctx.person.accountId === ctx.address.accountId && withdrawnSpeaker !== null ? `${withdrawnSpeaker}'s` : "A guest's"} consent was withdrawn on ${dayMonthOf(hold.withdrawnAt)}. Add their consent again, then add the new recording here.`
        : artifact === null ? "Waiting for the file." : `Version ${ordinal}, added ${dayMonthOf(artifact.revision.createdAt)}.`;
      return {
        held: hold !== null && !hold.covered,
        row: [recording.id, speakers.map((speaker) => speaker.name).join(", "), file === null ? "Not recorded" : media?.durationSeconds == null ? "Not measured" : timeOf(media.durationSeconds), consent, words],
        upload: {
          id: recording.id, label: `${recording.id}: ${speakers.map((speaker) => speaker.name).join(", ")}`,
          line: uploadLine,
          action: recordingsOpen && ctx.person.accountId === ctx.address.accountId ? file === null ? "add" as const : "replace" as const : null,
          path: `/api/studio/productions/${encodeURIComponent(ctx.address.productionId)}/recordings/${encodeURIComponent(recording.id)}/files/sha256/`,
          accept: STUDIO_RECORDING_MEDIA_TYPES,
        },
      };
    }));
    const blocks: StudioBlock[] = [
      ...(recordingsOpen ? [] : [{ type: "read" as const, text: STUDIO_RECORDINGS_CLOSED_LINE }]),
      { type: "table", head: ["Recording", "Who is heard", "Length", "Consent", "Words"], rows: details.map((detail) => detail.row) },
      { type: "uploads", items: details.map((detail) => detail.upload) },
    ];
    if (set === undefined || !items.some((item) => item.file !== null) || details.some((item) => item.held) || !ctx.rt.media) {
      return { kind: "document", madeBy: ctx.madeBy, blocks };
    }
    const count = Math.min(set.revision, 5);
    const versions = Array.from({ length: count }, (_, i) => set.revision - count + i + 1);
    const made = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
      stageId: "voice", madeBy: ctx.madeBy ?? UNKNOWN_MAKER, title: "The recordings", focus: "sound", versions,
    });
    return { ...made, blocks };
  },
};
