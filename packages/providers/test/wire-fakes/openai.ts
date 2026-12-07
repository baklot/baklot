/** Synthetic in-process transport. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createWireFake, type FakeRequest, type RecordingFile, type WireFake, type WireRoute } from "./kit.ts";
import { isRecord, openAIUserMessage, type TextAnswer } from "./text-scenarios.ts";
import { defaultTextAnswer } from "./agent-scenarios.ts";
export const OPENAI_HOST = "api.openai.com";
export const OPENAI_FAKE_API_KEY = "openai-fake-key";
export const OPENAI_OUTPUT_CAP = 4096;
export const OPENAI_RECORDINGS_PATH = fileURLToPath(new URL("./openai.recordings.json", import.meta.url));
const CREATED_AT = 1790000000;
const BYTES_PER_TOKEN = 4;
export interface OpenAIGeneration {
    readonly route: "openai.responses";
    readonly body: unknown;
}
export interface OpenAIWireFake extends WireFake {
    readonly generations: readonly OpenAIGeneration[];
}
export interface OpenAIWireFakeOptions {
    readonly apiKey?: string;
    readonly answer?: TextAnswer;
}
interface Problem {
    readonly param: string | null;
    readonly message: string;
}
const recordings = JSON.parse(readFileSync(OPENAI_RECORDINGS_PATH, "utf8")) as RecordingFile;
export function recorded<T = unknown>(id: string): T {
    const found = recordings.values.find((recording) => recording.id === id);
    if (found === undefined)
        throw new Error(`no OpenAI recording ${id}`);
    return found.value as T;
}
export function createOpenAIWireFake(options: OpenAIWireFakeOptions = {}): OpenAIWireFake {
    const apiKey = options.apiKey ?? OPENAI_FAKE_API_KEY;
    const answer = options.answer ?? defaultTextAnswer;
    const generations: OpenAIGeneration[] = [];
    const accepted = (request: FakeRequest): boolean => request.headers["authorization"] === `Bearer ${apiKey}`;
    const routes: WireRoute[] = [
        {
            id: "openai.models",
            method: "GET",
            host: OPENAI_HOST,
            path: "/v1/models",
            handle(request) {
                if (!accepted(request))
                    return refusedCredential();
                return json({ object: "list", data: [] });
            },
        },
        {
            id: "openai.responses",
            method: "POST",
            host: OPENAI_HOST,
            path: "/v1/responses",
            handle(request) {
                if (!accepted(request))
                    return refusedCredential();
                const body = request.json;
                const problems = responsesProblems(body);
                if (problems.length > 0 || !isRecord(body))
                    return invalidRequest(problems);
                generations.push({ route: "openai.responses", body });
                const reply = JSON.stringify(answer(openAIUserMessage(body)));
                const inputTokens = syntheticTokens(JSON.stringify(countedBody(body)));
                const outputTokens = syntheticTokens(reply);
                return json(responseEnvelope(body, reply, inputTokens, outputTokens));
            },
        },
        {
            id: "openai.input-tokens",
            method: "POST",
            host: OPENAI_HOST,
            path: "/v1/responses/input_tokens",
            handle(request) {
                if (!accepted(request))
                    return refusedCredential();
                const body = request.json;
                const problems = countProblems(body);
                if (problems.length > 0 || !isRecord(body))
                    return invalidRequest(problems);
                return json({ object: "response.input_tokens", input_tokens: syntheticTokens(JSON.stringify(countedBody(body))) });
            },
        },
    ];
    const wire = createWireFake(routes);
    return {
        fetch: wire.fetch,
        get requests() {
            return wire.requests;
        },
        inject: wire.inject,
        get generations() {
            return generations;
        },
    };
}
function countedBody(body: Record<string, unknown>): Record<string, unknown> {
    return { model: body["model"], instructions: body["instructions"], input: body["input"], text: body["text"] };
}
function responsesProblems(body: unknown): Problem[] {
    if (!isRecord(body))
        return [{ param: null, message: "The request body must be a JSON object." }];
    const problems = countProblems(body);
    if (!isNonEmptyString(body["instructions"]))
        problems.push({ param: "instructions", message: "instructions is required." });
    const format = formatOf(body);
    if (format === undefined || format["type"] !== "json_schema" || format["strict"] !== true || typeof format["name"] !== "string" || !isRecord(format["schema"])) {
        problems.push({ param: "text.format", message: "text.format must be a strict json_schema with a name and a schema." });
    }
    const cap = body["max_output_tokens"];
    if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > 16384) {
        problems.push({ param: "max_output_tokens", message: "max_output_tokens must be an integer from 1 to 16384." });
    }
    if (body["store"] !== false)
        problems.push({ param: "store", message: "store must be false." });
    return problems;
}
function countProblems(body: unknown): Problem[] {
    if (!isRecord(body))
        return [{ param: null, message: "The request body must be a JSON object." }];
    const problems: Problem[] = [];
    if (!isNonEmptyString(body["model"]))
        problems.push({ param: "model", message: "model is required." });
    const input = body["input"];
    const hasInput = typeof input === "string" ? input.length > 0 : Array.isArray(input) && input.length > 0;
    if (!hasInput)
        problems.push({ param: "input", message: "input is required." });
    if (Array.isArray(input))
        for (const message of input) {
            if (!isRecord(message) || message["role"] !== "user" || !Array.isArray(message["content"])) {
                problems.push({ param: "input", message: "invalid user content." });
                continue;
            }
            for (const part of message["content"]) {
                if (!isRecord(part) || !((part["type"] === "input_text" && typeof part["text"] === "string") || (part["type"] === "input_image" && typeof part["image_url"] === "string" && /^data:image\/[a-z0-9.+-]+;base64,/i.test(part["image_url"])))) {
                    problems.push({ param: "input", message: "only text and images are supported." });
                }
            }
        }
    return problems;
}
function formatOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
    const text = body["text"];
    if (!isRecord(text))
        return undefined;
    const format = text["format"];
    return isRecord(format) ? format : undefined;
}
function responseEnvelope(body: Record<string, unknown>, reply: string, inputTokens: number, outputTokens: number): Record<string, unknown> {
    const model = String(body["model"]);
    const digest = digestOf(body);
    return {
        id: `resp_${digest}`,
        object: "response",
        created_at: CREATED_AT,
        status: "completed",
        model: model === recorded<string>("openai.model") ? recorded<string>("openai.snapshot") : model,
        output: [
            {
                type: "message",
                id: `msg_${digest}`,
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: reply, annotations: [] }],
            },
        ],
        usage: {
            input_tokens: inputTokens,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens: outputTokens,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: inputTokens + outputTokens,
        },
        service_tier: "default",
        store: false,
    };
}
function refusedCredential(): Response {
    return json(errorBody("Incorrect API key provided.", "invalid_request_error", null, "invalid_api_key"), 401);
}
function invalidRequest(problems: readonly Problem[]): Response {
    const [first] = problems;
    const message = problems.map((problem) => problem.message).join(" ");
    return json(errorBody(message, "invalid_request_error", first?.param ?? null, null), 400);
}
function errorBody(message: string, type: string, param: string | null, code: string | null): Record<string, unknown> {
    return { error: { message, type, param, code } };
}
function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function syntheticTokens(text: string): number {
    return Math.max(1, Math.ceil(new TextEncoder().encode(text).byteLength / BYTES_PER_TOKEN));
}
function digestOf(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 16);
}
function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}
