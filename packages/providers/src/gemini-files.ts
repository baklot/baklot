import { geminiFilesRequest, type ArmFreeSend, type FetchImpl } from "../../core/src/spend-authority.ts";

/** Gemini Files API: https://ai.google.dev/gemini-api/docs/files and /docs/video-understanding. */
const MAX_POLLS = 60;
const POLL_MS = 2_000;

export interface GeminiFile {
  readonly name: string;
  readonly uri: string;
  readonly mediaType: string;
}

export interface GeminiFileOptions {
  readonly apiKey: string;
  readonly fetchImpl?: FetchImpl;
  /** Rechecks the owning action and credential around each free upload or read. */
  readonly authorize: () => Promise<void>;
  /** Arms a distinct bounded permit for each Files API request. */
  readonly arm: ArmFreeSend;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fileName(value: unknown): value is string {
  return typeof value === "string" && /^files\/[A-Za-z0-9_-]+$/.test(value);
}


/** Deletes only a Files API resource name, never a provider-returned arbitrary URL. */
export async function deleteGeminiFile(name: string, options: GeminiFileOptions): Promise<void> {
  if (!fileName(name)) throw new Error("invalid Gemini file name");
  await options.authorize();
  const response = await geminiFilesRequest({ kind: "delete", name }, options.apiKey, options.arm, options.authorize, options.fetchImpl);
  if (!response.ok && response.status !== 404) throw new Error(`Gemini file deletion failed (${response.status})`);
}

/** Uploads bytes with Google's resumable protocol and waits for the resource to become active. */
export async function uploadGeminiFile(bytes: Uint8Array, mediaType: string, options: GeminiFileOptions): Promise<GeminiFile> {
  if (bytes.byteLength === 0 || !/^(audio|video)\/[a-z0-9.+-]+$/i.test(mediaType)) throw new Error("invalid Gemini file input");
  const start = await geminiFilesRequest({ kind: "start", mediaType, bytes: bytes.byteLength }, options.apiKey, options.arm, options.authorize, options.fetchImpl);
  if (!start.ok) throw new Error(`Gemini file upload start failed (${start.status})`);
  const location = start.headers.get("x-goog-upload-url");
  const finish = await geminiFilesRequest({ kind: "upload", uploadUrl: location ?? "", bytes }, options.apiKey, options.arm, options.authorize, options.fetchImpl);
  if (!finish.ok) throw new Error(`Gemini file upload failed (${finish.status})`);
  const result: unknown = await finish.json();
  const file = record(result) && record(result["file"]) ? result["file"] : null;
  const name = file?.["name"];
  if (!fileName(name)) throw new Error("Gemini returned an invalid file name");
  try {
    const expectedUri = new URL(`/v1beta/${name}`, location!).toString();
    if (file?.["uri"] !== expectedUri || file["mimeType"] !== mediaType) throw new Error("Gemini returned invalid file metadata");
    let state = file["state"];
    for (let attempt = 0; state !== "ACTIVE" && attempt < MAX_POLLS; attempt += 1) {
      if (state === "FAILED") throw new Error("Gemini file processing failed");
      if (attempt > 0) {
        const delay = Promise.withResolvers<void>();
        setTimeout(delay.resolve, POLL_MS);
        await delay.promise;
      }
      const response = await geminiFilesRequest({ kind: "get", name }, options.apiKey, options.arm, options.authorize, options.fetchImpl);
      if (!response.ok) throw new Error(`Gemini file status failed (${response.status})`);
      const current: unknown = await response.json();
      if (!record(current) || current["name"] !== name) throw new Error("Gemini returned invalid file status");
      state = current["state"];
    }
    if (state !== "ACTIVE") throw new Error("Gemini file processing did not complete");
    await options.authorize();
    return { name, uri: expectedUri, mediaType };
  } catch (error) {
    try { await deleteGeminiFile(name, options); } catch {
      try { console.warn(JSON.stringify({ event: "studio_model_file_cleanup_failed", count: 1 })); } catch { /* Preserve the original failure. */ }
    }
    throw error;
  }
}
