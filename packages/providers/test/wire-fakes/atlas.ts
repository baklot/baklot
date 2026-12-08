/** Synthetic in-process transport. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { atlasPollRoute } from "../../../core/src/atlas-poll-route.ts";
import { createWireFake, type FakeRequest, type RecordingFile, type WireFake, type WireRoute } from "./kit.ts";
export const ATLAS_RECORDINGS_PATH = fileURLToPath(new URL("./atlas.recordings.json", import.meta.url));
const API_HOST = "api.atlascloud.ai";
const RECORDED_OUTPUT_HOST = "atlas-media.oss-us-west-1.aliyuncs.com";
const OUTPUT_FAKE_HOST = "atlas-output.fake.invalid";
const SCRIPTED_FAILURE = "scripted failure";
const MEDIA_TYPES: Readonly<Record<string, string>> = {
    mp3: "audio/mpeg",
    png: "image/png",
    mp4: "video/mp4",
    glb: "model/gltf-binary",
    zip: "application/zip",
    bin: "application/octet-stream",
};
const encoder = new TextEncoder();
export interface AtlasWireFakeOptions {
    readonly brokenResponse?: "completed_without_outputs" | undefined;
    readonly failingPredictionIds?: readonly string[] | undefined;
    readonly imageBytes?: ((path: string, width: number, height: number) => Uint8Array) | undefined;
    readonly videoPriceDollars?: number | undefined;
    readonly syntheticAudio?: boolean | undefined;
    readonly documentedResponses?: boolean | undefined;
}
export interface AtlasJob {
    readonly predictionId: string;
    readonly kind: "audio" | "image" | "video" | "mesh";
    readonly recorded: boolean;
    readonly polls: number;
}
export interface AtlasWireFake extends WireFake {
    readonly jobs: readonly AtlasJob[];
}
interface QuoteRecord {
    readonly input: unknown;
    readonly price: number;
    readonly originPrice: number;
    readonly discountPct: number | null;
    readonly estimated: boolean;
    readonly estimatedTokens: number | null;
}
interface SpeechCueRecord {
    readonly cueId: string;
    readonly textDigest: string;
    readonly model: string;
    readonly voice: string;
    readonly stability: number;
    readonly textNormalization: string;
    readonly predictionId: string;
    readonly settledCents: number;
}
interface MusicCueRecord {
    readonly id: string;
    readonly model: string;
    readonly requestedSeconds: number;
    readonly predictionId: string;
    readonly outputUrl: string;
    readonly settledCents: number;
}
interface Recorded {
    readonly quotes: ReadonlyMap<string, QuoteRecord>;
    readonly speech: readonly SpeechCueRecord[];
    readonly music: readonly MusicCueRecord[];
    readonly style: string;
    readonly negativeTags: string;
    readonly outputUrls: ReadonlySet<string>;
}
interface JobState {
    readonly predictionId: string;
    readonly kind: "audio" | "image" | "video" | "mesh";
    readonly recorded: boolean;
    polls: number;
    readonly outputs: readonly string[];
    readonly price: number | undefined;
    readonly failure: string | undefined;
}
export function createAtlasWireFake(options: AtlasWireFakeOptions = {}): AtlasWireFake {
    const recorded = loadRecorded();
    const broken = options.brokenResponse === "completed_without_outputs";
    const failing = new Set(options.failingPredictionIds ?? []);
    const jobs: JobState[] = [];
    const byId = new Map<string, JobState>();
    const issued = new Set<string>();
    const imageSizes = new Map<string, {
        width: number;
        height: number;
    }>();
    const jobModels = new Map<string, string>();
    function register(job: JobState, model: unknown): void {
        if (typeof model !== "string")
            throw new Error("atlas fake: missing model");
        jobs.push(job);
        byId.set(job.predictionId, job);
        jobModels.set(job.predictionId, model);
        for (const url of job.outputs)
            issued.add(url);
    }
    function submitted(id: string, model: unknown): Response {
        const route = typeof model === "string" ? atlasPollRoute(model) : null;
        return options.documentedResponses && route?.shape === "flat" ? json(200, { id }) : envelope({ data: { id } });
    }
    function calculate(request: FakeRequest): Response {
        const denied = refuseUnauthenticated(request);
        if (denied !== undefined)
            return denied;
        const key = canonicalJson(request.json);
        const quote = recorded.quotes.get(key);
        if (quote === undefined)
            throw new Error(`atlas fake: no recorded price for calculate input ${key}`);
        const data: Record<string, unknown> = {
            price: quote.price,
            origin_price: quote.originPrice,
            estimated: quote.estimated,
        };
        if (quote.discountPct !== null)
            data["discount"] = String(quote.discountPct);
        if (quote.estimatedTokens !== null)
            data["estimated_tokens"] = quote.estimatedTokens;
        return envelope({ data });
    }
    function submitAudio(request: FakeRequest): Response {
        const denied = refuseUnauthenticated(request);
        if (denied !== undefined)
            return denied;
        const body = recordBody(request);
        const predictionId = `unrecorded-audio-${jobs.length + 1}`;
        const job: JobState = options.syntheticAudio && body && ((body["model"] === "elevenlabs/v3/text-to-speech" && typeof body["text"] === "string" && typeof body["voice"] === "string") ||
            (body["model"] === "suno/chirp-v6" && body["custom"] === true && typeof body["style"] === "string")) ? {
            predictionId, kind: "audio", recorded: false, polls: 0,
            outputs: [`https://${OUTPUT_FAKE_HOST}/audio/${predictionId}.mp3`], price: undefined, failure: undefined,
        } : recordedAudio(body);
        register(job, body?.["model"]);
        return submitted(job.predictionId, body?.["model"]);
    }
    function submitSynthetic(kind: "image" | "video", request: FakeRequest): Response {
        const denied = refuseUnauthenticated(request);
        if (denied !== undefined)
            return denied;
        const body = recordBody(request);
        const model = body?.["model"];
        const mesh = kind === "image" && typeof model === "string" && (model.endsWith("/image-to-3d") || model === "meshy-v7/multi-image-to-3d");
        const jobKind = mesh ? "mesh" : kind;
        const predictionId = `unrecorded-${jobKind}-${jobs.length + 1}`;
        const extension = mesh ? model === "bytedance/seed3d-v2.0/image-to-3d" ? "zip" : "glb" : kind === "image" ? "png" : "mp4";
        const url = `https://${OUTPUT_FAKE_HOST}/${jobKind}/${predictionId}.${extension}`;
        const size = kind === "image" && !mesh ? requestedImageSize(body) : undefined;
        if (size !== undefined)
            imageSizes.set(url, size);
        register({ predictionId, kind: jobKind, recorded: false, polls: 0, outputs: [url], price: kind === "video" ? options.videoPriceDollars : undefined, failure: undefined }, model);
        return submitted(predictionId, model);
    }
    function prediction(request: FakeRequest): Response {
        const denied = refuseUnauthenticated(request);
        if (denied !== undefined)
            return denied;
        const match = /\/api\/v1\/model\/(prediction|result)\/([^/]+)$/.exec(request.url.pathname);
        const id = decodeURIComponent(match?.[2] ?? "");
        const job = byId.get(id);
        if (job === undefined)
            throw new Error(`atlas fake: no prediction ${id}`);
        const model = jobModels.get(id);
        const route = model === undefined ? null : atlasPollRoute(model);
        if (options.documentedResponses && (route === null || match?.[1] !== route.path))
            throw new Error("atlas fake: wrong model result path");
        const answer = (fields: Record<string, unknown>) => options.documentedResponses && route?.shape === "flat" ? json(200, fields) : envelope({ data: fields });
        job.polls += 1;
        if (job.polls === 1)
            return answer({ id, status: "created" });
        if (job.polls === 2)
            return answer({ id, status: "processing" });
        if (job.failure !== undefined)
            return answer({ id, status: "failed", ...(options.documentedResponses ? {} : { error: job.failure }) });
        const data: Record<string, unknown> = { id, status: "completed", [options.documentedResponses ? route?.output ?? "outputs" : "outputs"]: broken ? [] : [...job.outputs] };
        if (!options.documentedResponses && job.price !== undefined)
            data["price"] = job.price;
        return answer(data);
    }
    async function upload(request: FakeRequest): Promise<Response> {
        const denied = refuseUnauthenticated(request);
        if (denied !== undefined)
            return denied;
        const file = request.form?.get("file");
        if (!(file instanceof File))
            throw new Error("atlas fake: uploadMedia expects a multipart file field named file");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const digest = createHash("sha256").update(bytes).digest("hex");
        const url = `https://${OUTPUT_FAKE_HOST}/uploads/${digest}.bin`;
        issued.add(url);
        return envelope({ data: { download_url: url, filename: file.name, size: bytes.byteLength } });
    }
    function balance(request: FakeRequest): Response {
        const denied = refuseUnauthenticated(request);
        if (denied !== undefined)
            return denied;
        return json(200, { available: { value: "0.00" }, cash: { value: "0.00" }, frozen: { value: "0.00" } });
    }
    function recordedOutput(request: FakeRequest): Response {
        if (!recorded.outputUrls.has(request.url.href))
            throw new Error(`atlas fake: no recorded output ${request.url.href}`);
        return media(request.url);
    }
    function syntheticOutput(request: FakeRequest): Response {
        if (!issued.has(request.url.href))
            throw new Error(`atlas fake: no issued output ${request.url.href}`);
        const size = imageSizes.get(request.url.href);
        if (size !== undefined && options.imageBytes) {
            return new Response(new Uint8Array(options.imageBytes(request.url.pathname, size.width, size.height)), { status: 200, headers: { "content-type": "image/png" } });
        }
        return media(request.url);
    }
    function recordBody(request: FakeRequest): Record<string, unknown> | undefined {
        const value: unknown = request.json;
        return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    }
    function recordedAudio(body: Record<string, unknown> | undefined): JobState {
        if (body === undefined)
            throw new Error("atlas fake: audio submission needs a JSON body");
        const text: unknown = body["text"];
        const duration: unknown = body["duration"];
        if (typeof text === "string" && typeof body["voice"] === "string") {
            const textDigest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
            const cue = recorded.speech.find((candidate) => candidate.model === body["model"] &&
                candidate.voice === body["voice"] &&
                candidate.stability === body["stability"] &&
                candidate.textNormalization === body["apply_text_normalization"] &&
                candidate.textDigest === textDigest);
            if (cue !== undefined) {
                return {
                    predictionId: cue.predictionId,
                    kind: "audio",
                    recorded: true,
                    polls: 0,
                    outputs: [`https://${OUTPUT_FAKE_HOST}/speech/${cue.predictionId}.mp3`],
                    price: cue.settledCents / 100,
                    failure: failing.has(cue.predictionId) ? SCRIPTED_FAILURE : undefined,
                };
            }
        }
        else if (typeof duration === "number") {
            const cue = recorded.music.find((candidate) => candidate.model === body["model"] &&
                candidate.requestedSeconds === duration &&
                body["style"] === recorded.style &&
                body["negative_tags"] === recorded.negativeTags &&
                body["custom"] === true &&
                body["instrumental"] === true &&
                body["variety"] === "off");
            if (cue !== undefined) {
                return {
                    predictionId: cue.predictionId,
                    kind: "audio",
                    recorded: true,
                    polls: 0,
                    outputs: [cue.outputUrl],
                    price: cue.settledCents / 100,
                    failure: failing.has(cue.predictionId) ? SCRIPTED_FAILURE : undefined,
                };
            }
        }
        throw new Error(`atlas fake: no recorded audio prediction for ${canonicalJson(body)}`);
    }
    const routes: WireRoute[] = [
        { id: "calculate", method: "POST", host: API_HOST, path: "/api/v1/model/calculate", handle: calculate },
        { id: "generate-image", method: "POST", host: API_HOST, path: "/api/v1/model/generateImage", handle: (request) => submitSynthetic("image", request) },
        { id: "generate-video", method: "POST", host: API_HOST, path: "/api/v1/model/generateVideo", handle: (request) => submitSynthetic("video", request) },
        { id: "generate-audio", method: "POST", host: API_HOST, path: "/api/v1/model/generateAudio", handle: submitAudio },
        { id: "prediction", method: "GET", host: API_HOST, path: /^\/api\/v1\/model\/(?:prediction|result)\/[^/]+$/, handle: prediction },
        { id: "upload-media", method: "POST", host: API_HOST, path: "/api/v1/model/uploadMedia", handle: upload },
        { id: "balance", method: "GET", host: API_HOST, path: "/public/v1/balance", handle: balance },
        { id: "output-recorded", method: "GET", host: RECORDED_OUTPUT_HOST, path: /^\/assetd-history\/.+\.mp3$/, handle: recordedOutput },
        {
            id: "output-fake",
            method: "GET",
            host: OUTPUT_FAKE_HOST,
            path: /^\/(speech|audio|image|video|mesh|uploads)\/[^/]+\.(mp3|png|mp4|glb|zip|bin)$/,
            handle: syntheticOutput,
        },
    ];
    const wire = createWireFake(routes);
    return {
        fetch: wire.fetch,
        get requests() {
            return wire.requests;
        },
        inject: wire.inject,
        get jobs() {
            return jobs;
        },
    };
}
function loadRecorded(): Recorded {
    const file = JSON.parse(readFileSync(ATLAS_RECORDINGS_PATH, "utf8")) as RecordingFile;
    const quotes = new Map<string, QuoteRecord>();
    const speech: SpeechCueRecord[] = [];
    const music: MusicCueRecord[] = [];
    let style: string | undefined;
    let negativeTags: string | undefined;
    for (const recording of file.values) {
        if (recording.id.startsWith("calculate/")) {
            const quote = recording.value as QuoteRecord;
            const key = canonicalJson(quote.input);
            if (quotes.has(key))
                throw new Error(`${ATLAS_RECORDINGS_PATH}: duplicate calculate input ${key}`);
            quotes.set(key, quote);
        }
        else if (recording.id.startsWith("speech/")) {
            speech.push(recording.value as SpeechCueRecord);
        }
        else if (recording.id.startsWith("music/cue-")) {
            music.push(recording.value as MusicCueRecord);
        }
        else if (recording.id === "music/style") {
            style = recording.value as string;
        }
        else if (recording.id === "music/negativeTags") {
            negativeTags = recording.value as string;
        }
    }
    if (style === undefined || negativeTags === undefined) {
        throw new Error(`${ATLAS_RECORDINGS_PATH}: music style and negativeTags are not recorded`);
    }
    return {
        quotes,
        speech,
        music,
        style,
        negativeTags,
        outputUrls: new Set(music.map((cue) => cue.outputUrl)),
    };
}
function refuseUnauthenticated(request: FakeRequest): Response | undefined {
    const authorization: string | undefined = request.headers["authorization"];
    if (authorization !== undefined && /^Bearer\s+\S/.test(authorization))
        return undefined;
    return json(401, { code: 401, message: "missing bearer credential" });
}
function envelope(fields: Record<string, unknown>): Response {
    return json(200, { code: 200, message: "success", ...fields });
}
function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function media(url: URL): Response {
    const extension = url.pathname.slice(url.pathname.lastIndexOf(".") + 1);
    const bytes = extension === "glb"
        ? new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0])
        : extension === "zip"
            ? Uint8Array.from(Buffer.from("UEsDBBQAAAAAAFs2cF1to1VoDAAAAAwAAAAJAAAAbW9kZWwuZ2xiZ2xURgIAAAAMAAAAUEsBAhQDFAAAAAAAWzZwXW2jVWgMAAAADAAAAAkAAAAAAAAAAAAAAIABAAAAAG1vZGVsLmdsYlBLBQYAAAAAAQABADcAAAAzAAAAAAA=", "base64"))
            : encoder.encode(`atlas-fake placeholder ${url.pathname}`);
    return new Response(bytes, { status: 200, headers: { "content-type": MEDIA_TYPES[extension] ?? "application/octet-stream" } });
}
function requestedImageSize(body: Record<string, unknown> | undefined): {
    width: number;
    height: number;
} | undefined {
    if (body === undefined)
        return undefined;
    const size = /^(\d+)\*(\d+)$/.exec(String(body["size"] ?? ""));
    if (size !== null)
        return { width: Number(size[1]), height: Number(size[2]) };
    const ratio = /^(\d+):(\d+)$/.exec(String(body["aspect_ratio"] ?? ""));
    if (ratio !== null && body["resolution"] === "1k") {
        const scale = 1024 / Math.max(Number(ratio[1]), Number(ratio[2]));
        return { width: Math.round(Number(ratio[1]) * scale), height: Math.round(Number(ratio[2]) * scale) };
    }
    return undefined;
}
function canonicalJson(value: unknown): string {
    if (Array.isArray(value))
        return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const members = Object.keys(record)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
        return `{${members.join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}
