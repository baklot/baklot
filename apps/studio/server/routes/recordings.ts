import { localIdSchema } from "../../../../packages/core/src/studio/common.ts";
import { studioAccessOf, StudioAccessRefused } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { addStudioRecording, STUDIO_RECORDING_MAX_BYTES, StudioRecordingRefused, type StudioRecordingRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import { transcribeStudioRecording } from "../../../../packages/pipeline/src/hosted/studio/audio/transcripts.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { browserSessionOf } from "../session.ts";
import { writeBrowserSession } from "./browser-act.ts";

const STATUS: Record<StudioRecordingRefusalCode, number> = { not_found: 404, not_audio: 409, not_started: 409, digest_mismatch: 400, too_large: 413, not_audio_file: 415, consent_missing: 409, consent_withdrawn: 409 };

export function recordingsRoutes(rt: StudioRuntime): StudioRouteModule {
 async function access(ctx: StudioContext) {
  const session = await writeBrowserSession(ctx, (value) => browserSessionOf(value, { members: true }));
  const id = ctx.params.id ?? "", recordingId = ctx.params.recordingId ?? "", hex = ctx.params.hex ?? "";
  if (!id || !localIdSchema.safeParse(recordingId).success || !/^[a-f0-9]{64}$/.test(hex)) throw new HttpError(404, "not_found");
  try {
   const account = await rt.db.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${session.accountId}`);
   if (account?.format !== "studio-account-v1" || typeof account.email !== "string") throw new HttpError(404, "not_found");
   const access = await studioAccessOf(rt.db, { accountId: session.accountId, email: account.email }, id);
   if (access.viewer.kind !== "owner") throw new HttpError(404, "not_found");
   return { address: access.address, person: access.person, recordingId, hex };
  } catch (error) {
   if (error instanceof StudioAccessRefused) throw new HttpError(404, "not_found");
   throw error;
  }
 }
 return [{
  method: "PUT", path: "/api/studio/productions/:id/recordings/:recordingId/files/sha256/:hex",
  bodyLimit: STUDIO_RECORDING_MAX_BYTES, bodyLimitError: "too_large", bearerRefusalStatus: 401,
  authorizeBody: async (ctx) => {
   await access(ctx);
   const length = ctx.headers["content-length"];
   if (typeof length === "string" && /^\d+$/.test(length) && Number(length) > STUDIO_RECORDING_MAX_BYTES) throw new HttpError(413, "too_large");
  },
  handle: async (ctx) => {
   const { address, person, recordingId, hex } = await access(ctx);
   const header = ctx.headers["content-type"];
   const mediaType = typeof header === "string" ? header.split(";", 1)[0]!.trim().toLowerCase() : "";
   try {
    const result = await addStudioRecording(rt, address, { person, recordingId, bytes: ctx.body, mediaType, hex });
    void transcribeStudioRecording(rt, address, recordingId).catch((error: unknown) => {
     console.error("recording transcription failed", error instanceof Error ? error.message : "unknown error");
    });
    ctx.json(200, result);
   } catch (error) {
    if (!(error instanceof StudioRecordingRefused)) throw error;
    ctx.json(STATUS[error.code], { error: error.code, ...(error.line === undefined ? {} : { line: error.line }) });
   }
  },
 }];
}
