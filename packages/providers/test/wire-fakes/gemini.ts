/** Synthetic in-process transport. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createWireFake, type FakeRequest, type RecordedRequest, type RecordingFile, type WireFake, type WireRoute } from "./kit.ts";
import { geminiUserMessage, isRecord, type TextAnswer } from "./text-scenarios.ts";
import { defaultTextAnswer } from "./agent-scenarios.ts";
export const GEMINI_HOST = "generativelanguage.googleapis.com";
export const GEMINI_KEY_HEADER = "x-goog-api-key";
export const GEMINI_FAKE_API_KEY = "gemini-fake-key";
export const GEMINI_OUTPUT_CAP = 4096;
export const GEMINI_FAKE_THOUGHTS_TOKENS = 24;
export const GEMINI_RECORDINGS_PATH = fileURLToPath(new URL("./gemini.recordings.json", import.meta.url));
const RESPONSE_ID = "fake-gemini-response";
const BYTES_PER_TOKEN = 4;
const REDACTED = "<redacted>";
export interface GeminiGeneration {
    readonly route: "gemini.generate-content";
    readonly body: unknown;
}
export interface GeminiWireFake extends WireFake {
    readonly generations: readonly GeminiGeneration[];
    readonly files: readonly string[];
}
export interface GeminiWireFakeOptions {
    readonly apiKey?: string;
    readonly answer?: TextAnswer;
    readonly thoughtsTokens?: number;
    readonly answerText?: string;
}
interface Problem {
    readonly param: string | null;
    readonly message: string;
}
const recordings = JSON.parse(readFileSync(GEMINI_RECORDINGS_PATH, "utf8")) as RecordingFile;
export function recorded<T = unknown>(id: string): T {
    const found = recordings.values.find((recording) => recording.id === id);
    if (found === undefined)
        throw new Error(`no Gemini recording ${id}`);
    return found.value as T;
}
export function createGeminiWireFake(options: GeminiWireFakeOptions = {}): GeminiWireFake {
    const apiKey = options.apiKey ?? GEMINI_FAKE_API_KEY;
    const answer = options.answer ?? defaultTextAnswer;
    const thoughtsTokens = options.thoughtsTokens ?? GEMINI_FAKE_THOUGHTS_TOKENS;
    const generations: GeminiGeneration[] = [];
    const files = new Map<string, {
        readonly mediaType: string;
        readonly bytes: number;
    }>();
    const uploads = new Map<string, {
        readonly mediaType: string;
        readonly bytes: number;
    }>();
    let serial = 0;
    const routes: WireRoute[] = [
        {
            id: "gemini.models",
            method: "GET", host: GEMINI_HOST, path: "/v1beta/models",
            handle(request) {
                const refusal = refusedBefore(request, apiKey);
                if (refusal !== undefined)
                    return refusal;
                return json({ models: [] });
            },
        },
        {
            id: "gemini.files.start",
            method: "POST", host: GEMINI_HOST, path: "/upload/v1beta/files",
            handle(request) {
                const refusal = refusedBefore(request, apiKey);
                if (refusal !== undefined)
                    return refusal;
                const size = Number(request.headers["x-goog-upload-header-content-length"]);
                const mediaType = request.headers["x-goog-upload-header-content-type"];
                if (request.headers["x-goog-upload-protocol"] !== "resumable" || request.headers["x-goog-upload-command"] !== "start" || !Number.isSafeInteger(size) || size < 1 || !mediaType)
                    return invalidRequest([{ param: "upload", message: "invalid upload start." }]);
                const id = `fake-${++serial}`;
                uploads.set(id, { mediaType, bytes: size });
                return new Response(null, { status: 200, headers: { "x-goog-upload-url": `https://${GEMINI_HOST}/upload/v1beta/files/${id}` } });
            },
        },
        {
            id: "gemini.files.upload",
            method: "POST", host: GEMINI_HOST, path: /^\/upload\/v1beta\/files\/fake-\d+$/,
            handle(request) {
                const refusal = refusedBefore(request, apiKey);
                if (refusal !== undefined)
                    return refusal;
                const id = request.url.pathname.split("/").pop()!;
                const upload = uploads.get(id);
                if (!upload || request.headers["x-goog-upload-command"] !== "upload, finalize" || request.headers["x-goog-upload-offset"] !== "0" || request.body?.byteLength !== upload.bytes)
                    return invalidRequest([{ param: "upload", message: "invalid upload body." }]);
                uploads.delete(id);
                const name = `files/${id}`;
                files.set(name, upload);
                return json({ file: { name, uri: `https://${GEMINI_HOST}/v1beta/${name}`, mimeType: upload.mediaType, state: "ACTIVE" } });
            },
        },
        {
            id: "gemini.files.get",
            method: "GET", host: GEMINI_HOST, path: /^\/v1beta\/files\/fake-\d+$/,
            handle(request) {
                const refusal = refusedBefore(request, apiKey);
                if (refusal !== undefined)
                    return refusal;
                const name = request.url.pathname.slice("/v1beta/".length);
                const file = files.get(name);
                return file ? json({ name, uri: `https://${GEMINI_HOST}/v1beta/${name}`, mimeType: file.mediaType, state: "ACTIVE" }) : json(errorBody("file not found"), 404);
            },
        },
        {
            id: "gemini.files.delete",
            method: "DELETE", host: GEMINI_HOST, path: /^\/v1beta\/files\/fake-\d+$/,
            handle(request) {
                const refusal = refusedBefore(request, apiKey);
                if (refusal !== undefined)
                    return refusal;
                const name = request.url.pathname.slice("/v1beta/".length);
                return files.delete(name) ? json({}) : json(errorBody("file not found"), 404);
            },
        },
        {
            id: "gemini.generate-content",
            method: "POST",
            host: GEMINI_HOST,
            path: /^\/v1beta\/models\/[^/:]+:generateContent$/,
            handle(request) {
                const refusal = refusedBefore(request, apiKey);
                if (refusal !== undefined)
                    return refusal;
                const body = request.json;
                const problems = generateProblems(body);
                if (isRecord(body) && Array.isArray(body["contents"]) && !validFiles(body["contents"], files))
                    return invalidRequest([{ param: "contents", message: "invalid file data." }]);
                if (problems.length > 0 || !isRecord(body))
                    return invalidRequest(problems);
                generations.push({ route: "gemini.generate-content", body });
                const reply = options.answerText ?? JSON.stringify(answer(geminiUserMessage(body)));
                const promptTokens = syntheticTokens(JSON.stringify(body["contents"]));
                const candidatesTokens = syntheticTokens(reply);
                const details = fakePromptDetails(body["contents"], promptTokens);
                return json({
                    candidates: [{ content: { role: "model", parts: [{ text: reply }] }, finishReason: "STOP", index: 0 }],
                    usageMetadata: {
                        promptTokenCount: promptTokens,
                        cachedContentTokenCount: 0,
                        candidatesTokenCount: candidatesTokens,
                        thoughtsTokenCount: thoughtsTokens,
                        totalTokenCount: promptTokens + candidatesTokens + thoughtsTokens,
                        ...(details.length === 0 ? {} : { promptTokensDetails: details }),
                    },
                    modelVersion: modelOf(request),
                    responseId: RESPONSE_ID,
                });
            },
        },
        {
            id: "gemini.count-tokens",
            method: "POST",
            host: GEMINI_HOST,
            path: /^\/v1beta\/models\/[^/:]+:countTokens$/,
            handle(request) {
                const refusal = refusedBefore(request, apiKey);
                if (refusal !== undefined)
                    return refusal;
                const contents = countedContents(request.json);
                if (contents !== undefined && !validFiles(contents, files))
                    return invalidRequest([{ param: "contents", message: "invalid file data." }]);
                if (contents === undefined)
                    return invalidRequest([{ param: "contents", message: "contents is required." }]);
                return json({ totalTokens: syntheticTokens(JSON.stringify(contents)) });
            },
        },
    ];
    const wire = createWireFake(routes);
    return {
        fetch: wire.fetch,
        get requests(): readonly RecordedRequest[] {
            return wire.requests.map(redactRequest);
        },
        inject: wire.inject,
        get generations() {
            return generations;
        },
        get files() {
            return [...files.keys()];
        },
    };
}
function refusedBefore(request: FakeRequest, apiKey: string): Response | undefined {
    if (request.url.searchParams.has("key"))
        return invalidRequest([{ param: "key", message: "API key must be sent in the x-goog-api-key header, not the query." }]);
    if (request.headers[GEMINI_KEY_HEADER] !== apiKey)
        return json(errorBody("API key not valid. Please pass a valid API key."), 400);
    return undefined;
}
function generateProblems(body: unknown): Problem[] {
    if (!isRecord(body))
        return [{ param: null, message: "The request body must be a JSON object." }];
    const problems: Problem[] = [];
    const contents = body["contents"];
    if (!Array.isArray(contents) || contents.length === 0)
        problems.push({ param: "contents", message: "contents must be a non-empty array." });
    const config = body["generationConfig"];
    if (!isRecord(config)) {
        problems.push({ param: "generationConfig", message: "generationConfig is required." });
        return problems;
    }
    const cap = config["maxOutputTokens"];
    if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > 16384) {
        problems.push({ param: "generationConfig.maxOutputTokens", message: "maxOutputTokens must be an integer from 1 to 16384." });
    }
    if (config["responseMimeType"] !== "application/json")
        problems.push({ param: "generationConfig.responseMimeType", message: "responseMimeType must be application/json." });
    if (!isRecord(config["responseSchema"]))
        problems.push({ param: "generationConfig.responseSchema", message: "responseSchema must be an object." });
    return problems;
}
function validFiles(contents: readonly unknown[], files: ReadonlyMap<string, {
    readonly mediaType: string;
}>): boolean {
    for (const content of contents) {
        if (!isRecord(content) || !Array.isArray(content["parts"]))
            return false;
        for (const part of content["parts"]) {
            if (!isRecord(part))
                return false;
            if (typeof part["text"] === "string")
                continue;
            const inline = part["inline_data"];
            if (isRecord(inline) && typeof inline["mime_type"] === "string" && inline["mime_type"].startsWith("image/") && typeof inline["data"] === "string" && inline["data"].length > 0)
                continue;
            const file = part["file_data"];
            if (!isRecord(file) || typeof file["file_uri"] !== "string" || typeof file["mime_type"] !== "string")
                return false;
            const prefix = `https://${GEMINI_HOST}/v1beta/`;
            if (!file["file_uri"].startsWith(prefix) || files.get(file["file_uri"].slice(prefix.length))?.mediaType !== file["mime_type"])
                return false;
        }
    }
    return true;
}
function fakePromptDetails(value: unknown, total: number): {
    modality: string;
    tokenCount: number;
}[] {
    if (!Array.isArray(value))
        return [];
    const kinds = new Set<string>();
    for (const content of value) {
        if (!isRecord(content) || !Array.isArray(content["parts"]))
            continue;
        for (const part of content["parts"]) {
            if (!isRecord(part))
                continue;
            if (isRecord(part["inline_data"]))
                kinds.add("IMAGE");
            if (isRecord(part["file_data"]) && typeof part["file_data"]["mime_type"] === "string")
                kinds.add(part["file_data"]["mime_type"].startsWith("video/") ? "VIDEO" : "AUDIO");
        }
    }
    if (kinds.size === 0)
        return [];
    const each = Math.floor(total / (kinds.size + 1));
    return [{ modality: "TEXT", tokenCount: total - each * kinds.size }, ...[...kinds].map((modality) => ({ modality, tokenCount: each }))];
}
function countedContents(body: unknown): unknown[] | undefined {
    if (!isRecord(body))
        return undefined;
    const direct = body["contents"];
    if (Array.isArray(direct) && direct.length > 0)
        return direct;
    const request = body["generateContentRequest"];
    if (!isRecord(request))
        return undefined;
    const nested = request["contents"];
    return Array.isArray(nested) && nested.length > 0 ? nested : undefined;
}
function modelOf(request: FakeRequest): string {
    const match = /\/models\/([^/:]+):/.exec(request.url.pathname);
    return match?.[1] ?? "";
}
function redactRequest(recordedRequest: RecordedRequest): RecordedRequest {
    const url = recordedRequest.url.replace(/([?&]key=)[^&]*/, `$1${REDACTED}`);
    return { ...recordedRequest, url };
}
function invalidRequest(problems: readonly Problem[]): Response {
    return json(errorBody(problems.map((problem) => problem.message).join(" ")), 400);
}
function errorBody(message: string): Record<string, unknown> {
    return { error: { code: 400, message, status: "INVALID_ARGUMENT" } };
}
function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function syntheticTokens(text: string): number {
    return Math.max(1, Math.ceil(new TextEncoder().encode(text).byteLength / BYTES_PER_TOKEN));
}
