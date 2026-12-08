/** Vendor API: https://docs.kie.ai/. */
import { KIE_VIDEO_DESCRIPTOR } from "../../src/kie.ts";
import { createWireFake, type Fault, type FakeRequest, type FetchHandler, type RecordedRequest, type WireRoute, } from "./kit.ts";
export const KIE_API_HOST = "api.kie.ai";
export const KIE_UPLOAD_HOST = "kieai.redpandaai.co";
export const KIE_UPLOAD_FILE_HOST = "kie-upload.fake.invalid";
export const KIE_OUTPUT_HOST = "tempfile.aiquickdraw.com";
export const KIE_UPLOADED_AT = "2026-11-11T00:00:00.000Z";
const LIP_SYNC_MODEL = "volcengine/video-to-video-lip-sync";
export const KIE_MODELS: readonly string[] = [
    ...KIE_VIDEO_DESCRIPTOR.models, LIP_SYNC_MODEL, "happyhorse/video-edit", "wan/2-7-videoedit",
    "google/gemini-omni-flash-1-2", "ai-music-api/generate",
];
export type KieRouteId = "kie.createTask" | "kie.recordInfo" | "kie.upload" | "kie.output" | "kie.credit";
export type TaskStep = {
    readonly state: "waiting" | "queuing" | "generating" | "success";
} | {
    readonly state: "fail";
    readonly failCode: string;
    readonly failMsg: string;
};
const DEFAULT_STEPS: readonly TaskStep[] = [{ state: "waiting" }, { state: "generating" }, { state: "success" }];
const DEFAULT_OUTPUT_BYTES = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
export interface KieFakeOptions {
    readonly apiKey: string;
    readonly taskIds?: readonly string[];
    readonly steps?: readonly TaskStep[];
    readonly creditsConsumed?: number | null;
    readonly outputBytes?: Uint8Array;
}
export interface KieJob {
    readonly taskId: string;
    readonly model: string;
    readonly input: Readonly<Record<string, unknown>>;
    readonly idempotencyKey: string | null;
}
export interface KieWireFake {
    readonly fetch: FetchHandler;
    readonly requests: readonly RecordedRequest[];
    inject(routeId: KieRouteId, ...faults: Fault[]): void;
    jobs(): readonly KieJob[];
}
export const KIE_SERVED_FIELDS: readonly {
    readonly field: string;
    readonly recording: string | null;
}[] = [
    { field: "createTask.code", recording: null },
    { field: "createTask.msg", recording: null },
    { field: "createTask.data.taskId", recording: "s01.taskId" },
    { field: "recordInfo.code", recording: null },
    { field: "recordInfo.msg", recording: null },
    { field: "recordInfo.data.taskId", recording: "s01.taskId" },
    { field: "recordInfo.data.state", recording: null },
    { field: "recordInfo.data.resultJson", recording: null },
    { field: "recordInfo.data.response.data.audio_url", recording: null },
    { field: "recordInfo.data.failCode", recording: null },
    { field: "recordInfo.data.failMsg", recording: null },
    { field: "recordInfo.data.creditsConsumed", recording: "s01.creditsConsumed" },
    { field: "upload.success", recording: null },
    { field: "upload.code", recording: null },
    { field: "upload.msg", recording: null },
    { field: "upload.data.downloadUrl", recording: null },
    { field: "upload.data.fileName", recording: null },
    { field: "upload.data.filePath", recording: null },
    { field: "upload.data.fileSize", recording: null },
    { field: "upload.data.mimeType", recording: null },
    { field: "upload.data.uploadedAt", recording: null },
    { field: "output.contentType", recording: "s01.rawMediaType" },
    { field: "output.body", recording: null },
    { field: "error.code", recording: null },
    { field: "error.msg", recording: null },
    { field: "credit.code", recording: null },
    { field: "credit.msg", recording: null },
    { field: "credit.data", recording: null },
];
export const KIE_UNPROVEN_NOTES: readonly string[] = [
    "raw request and response bodies: no KIE wire capture is in the repository",
    "the wire prompt of 2026-10-13: the fake sends the adapter's composition of the receipt prompt and negative prompt, not a recorded body",
    "kling-3.0/video start frame: the adapter sends the first frame as input.image_urls[0]; the vendor's first-frame semantics for image_urls are unproven and the fake does not claim them",
    "kling-3.0/video second reference in input.image_urls[1]: sent in order; the vendor's last-frame semantics are unproven",
    "Idempotency-Key semantics: recorded by the fake, never deduplicated",
    "error envelopes beyond the adapter-derived ones: the fake's HTTP 400 validation, HTTP 401 and HTTP 404 bodies",
    "output host tempfile.aiquickdraw.com is documented as resultUrls in doc-market-wan-3-0-video.md line 581 (a Wan 3.0 example, not a recorded response from this fake), and upload file host kie-upload.fake.invalid: no receipt names it",
    "output bytes are fake bytes, not the rooster raw clip (sha256:9fd9e31f10f01d5afa50156b5214fa27e786240547fc5457a578d57604081b41, 17301175 bytes)",
    "the uploaded bytes are a repository stand-in file, not the plate, which is not in the repository",
    "rate limits beyond HTTP 429 and a body code of 429",
    "the legacy music endpoints (local only) are not faked",
    "lip-sync and music task shapes follow the provider documents; no live wire recording exists",
    "legacy video model strings other than kling-3.0/video are adapter strings; no receipt records them as accepted by KIE",
    "the receipt's promptDigest is not the sha256 of the receipt's prompt field, and its preimage is not identified, so it is not recorded as a check",
    "the credit probe GET /api/v1/chat/credit: no receipt records the route or its data; the fake follows the documented numeric data shape",
];
export function kieOutputUrl(taskId: string, audio = false): string {
    return `https://${KIE_OUTPUT_HOST}${outputPath(taskId, audio)}`;
}
function outputPath(taskId: string, audio = false): string {
    return `/outputs/${taskId}.${audio ? "mp3" : "mp4"}`;
}
function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function refuse(status: number, msg: string): Response {
    return json({ code: status, msg }, status);
}
interface InternalJob {
    readonly taskId: string;
    readonly model: string;
    readonly input: Readonly<Record<string, unknown>>;
    readonly idempotencyKey: string | null;
    readonly steps: readonly TaskStep[];
    cursor: number;
}
function nextStep(job: InternalJob): TaskStep {
    const step = job.steps[job.cursor] ?? job.steps[job.steps.length - 1];
    job.cursor += 1;
    if (step === undefined)
        throw new Error("KIE fake task has no steps");
    return step;
}
function recordInfoData(job: InternalJob, step: TaskStep, creditsConsumed: number | null): Record<string, unknown> {
    if (step.state === "fail") {
        return { taskId: job.taskId, state: "fail", failCode: step.failCode, failMsg: step.failMsg };
    }
    if (step.state === "success") {
        const audio = job.model === "ai-music-api/generate";
        return {
            taskId: job.taskId,
            state: "success",
            ...(audio ? { response: { data: [{ audio_url: kieOutputUrl(job.taskId, true) }] } } : { resultJson: JSON.stringify({ resultUrls: [kieOutputUrl(job.taskId)] }) }),
            ...(creditsConsumed === null ? {} : { creditsConsumed }),
        };
    }
    return { taskId: job.taskId, state: step.state };
}
export function createKieWireFake(options: KieFakeOptions): KieWireFake {
    const steps = options.steps ?? DEFAULT_STEPS;
    if (steps.length === 0)
        throw new Error("a KIE fake task needs at least one step");
    const outputBytes = options.outputBytes ?? DEFAULT_OUTPUT_BYTES;
    const creditsConsumed = options.creditsConsumed ?? null;
    const issued = [...(options.taskIds ?? [])];
    const jobs: InternalJob[] = [];
    let sequence = 0;
    const authorized = (request: FakeRequest): boolean => request.headers["authorization"] === `Bearer ${options.apiKey}`;
    const createTask: WireRoute = {
        id: "kie.createTask",
        method: "POST",
        host: KIE_API_HOST,
        path: "/api/v1/jobs/createTask",
        handle(request) {
            if (!authorized(request))
                return refuse(401, "Unauthorized");
            const body: {
                readonly model?: unknown;
                readonly input?: unknown;
            } = typeof request.json === "object" && request.json !== null ? (request.json as {
                model?: unknown;
                input?: unknown;
            }) : {};
            const { model, input } = body;
            if (typeof model !== "string" || typeof input !== "object" || input === null || Array.isArray(input)) {
                return refuse(400, "body must be a JSON object with model and input");
            }
            if (!KIE_MODELS.includes(model))
                return refuse(400, `unsupported model ${model}`);
            const values = input as Record<string, unknown>;
            if ((model === "happyhorse/video-edit" || model === "wan/2-7-videoedit") && (typeof values["prompt"] !== "string" || typeof values["video_url"] !== "string"))
                return refuse(400, "edit input is incomplete");
            if (model === "google/gemini-omni-flash-1-2" && (typeof values["prompt"] !== "string" || !Array.isArray(values["video_list"]) || values["video_list"].length !== 1 || "duration" in values))
                return refuse(400, "edit input is incomplete");
            if (model === LIP_SYNC_MODEL && (typeof values["video_url"] !== "string" || typeof values["audio_url"] !== "string" || !["lite", "basic"].includes(String(values["mode"]))))
                return refuse(400, "lip-sync input is incomplete");
            if (model === "ai-music-api/generate" && (!["V6", "V6_MINI", "V6_WILD"].includes(String(values["model"])) || values["custom_mode"] !== true || typeof values["instrumental"] !== "boolean" || typeof values["title"] !== "string" || typeof values["style"] !== "string" || typeof values["duration"] !== "number"))
                return refuse(400, "music input is incomplete");
            sequence += 1;
            const taskId = issued.shift() ?? `kie-fake-task-${sequence}`;
            jobs.push({
                taskId,
                model,
                input: input as Readonly<Record<string, unknown>>,
                idempotencyKey: request.headers["idempotency-key"] ?? null,
                steps,
                cursor: 0,
            });
            return json({ code: 200, msg: "success", data: { taskId } });
        },
    };
    const recordInfo: WireRoute = {
        id: "kie.recordInfo",
        method: "GET",
        host: KIE_API_HOST,
        path: "/api/v1/jobs/recordInfo",
        handle(request) {
            if (!authorized(request))
                return refuse(401, "Unauthorized");
            const taskId = request.url.searchParams.get("taskId");
            const job = jobs.find((candidate) => candidate.taskId === taskId);
            if (job === undefined)
                return refuse(404, "task not found");
            const step = nextStep(job);
            return json({ code: 200, msg: "success", data: recordInfoData(job, step, creditsConsumed) });
        },
    };
    const upload: WireRoute = {
        id: "kie.upload",
        method: "POST",
        host: KIE_UPLOAD_HOST,
        path: "/api/file-stream-upload",
        handle(request) {
            if (!authorized(request))
                return refuse(401, "Unauthorized");
            const file = request.form?.get("file");
            const uploadPath = request.form?.get("uploadPath");
            if (!(file instanceof File) || typeof uploadPath !== "string")
                return refuse(400, "file and uploadPath are required");
            const fileUrl = `https://${KIE_UPLOAD_FILE_HOST}/${uploadPath}/${file.name}`;
            return json({
                success: true,
                code: 200,
                msg: "success",
                data: {
                    downloadUrl: fileUrl,
                    fileName: file.name,
                    filePath: `${uploadPath}/${file.name}`,
                    fileSize: file.size,
                    mimeType: file.type,
                    uploadedAt: KIE_UPLOADED_AT,
                },
            });
        },
    };
    const output: WireRoute = {
        id: "kie.output",
        method: "GET",
        host: KIE_OUTPUT_HOST,
        path: /^\/outputs\/[^/]+\.(?:mp4|mp3)$/,
        handle(request) {
            const job = jobs.find((candidate) => request.url.pathname === outputPath(candidate.taskId, candidate.model === "ai-music-api/generate"));
            if (job === undefined)
                return refuse(404, "output not found");
            return new Response(new Uint8Array(outputBytes), { status: 200, headers: { "content-type": job.model === "ai-music-api/generate" ? "audio/mpeg" : "video/mp4" } });
        },
    };
    const credit: WireRoute = {
        id: "kie.credit",
        method: "GET",
        host: KIE_API_HOST,
        path: "/api/v1/chat/credit",
        handle(request) {
            if (!authorized(request))
                return refuse(401, "Unauthorized");
            return json({ code: 200, msg: "success", data: 1000 });
        },
    };
    const kit = createWireFake([createTask, recordInfo, upload, output, credit]);
    return {
        get fetch() {
            return kit.fetch;
        },
        get requests() {
            return kit.requests;
        },
        inject: (routeId, ...faults) => kit.inject(routeId, ...faults),
        jobs: () => jobs.map((job) => ({ taskId: job.taskId, model: job.model, input: job.input, idempotencyKey: job.idempotencyKey })),
    };
}
