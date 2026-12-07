/** Synthetic in-process transport. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createWireFake, type FakeRequest, type RecordingFile, type WireFake, type WireRoute } from "./kit.ts";
export const ELEVENLABS_HOST = "api.elevenlabs.io";
export const ELEVENLABS_KEY_HEADER = "xi-api-key";
export const ELEVENLABS_FAKE_API_KEY = "xi-fake-key";
export const ELEVENLABS_FAKE_AUDIO_BYTES = 256;
export const ELEVENLABS_RECORDINGS_PATH = fileURLToPath(new URL("./elevenlabs.recordings.json", import.meta.url));
const DEFAULT_EMPTY_AUDIO = false;
export type ElevenLabsRouteId = "elevenlabs.tts" | "elevenlabs.music" | "elevenlabs.sfx" | "elevenlabs.user";
export interface ElevenLabsGeneration {
    readonly route: ElevenLabsRouteId;
    readonly body: unknown;
}
export interface ElevenLabsWireFake extends WireFake {
    readonly generations: readonly ElevenLabsGeneration[];
}
export interface ElevenLabsWireFakeOptions {
    readonly apiKey?: string;
    readonly emptyAudio?: boolean;
}
const recordings = JSON.parse(readFileSync(ELEVENLABS_RECORDINGS_PATH, "utf8")) as RecordingFile;
export function recorded<T = unknown>(id: string): T {
    const found = recordings.values.find((recording) => recording.id === id);
    if (found === undefined)
        throw new Error(`no ElevenLabs recording ${id}`);
    return found.value as T;
}
export function generatedAudio(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(new ArrayBuffer(ELEVENLABS_FAKE_AUDIO_BYTES));
    out.set([0xff, 0xfb, 0x90, 0x64]);
    let state = 0x2545f491;
    for (let index = 4; index < out.length; index += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[index] = state >>> 24;
    }
    return out;
}
interface Problem {
    readonly loc: readonly string[];
    readonly msg: string;
    readonly type: string;
}
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function digestOf(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex");
}
function refusedCredential(): Response {
    return new Response(null, { status: 401 });
}
function unprocessable(_problems: readonly Problem[]): Response {
    return new Response(null, { status: 422 });
}
function missing(field: string): Problem {
    return { loc: ["body", field], msg: "Field required", type: "missing" };
}
function invalid(field: string, msg: string): Problem {
    return { loc: ["body", field], msg, type: "value_error" };
}
function requireString(body: Record<string, unknown>, field: string, problems: Problem[]): void {
    const value = body[field];
    if (typeof value === "string" && value !== "")
        return;
    problems.push(value === undefined ? missing(field) : invalid(field, "must be a non-empty string"));
}
function speechProblems(body: unknown): Problem[] {
    if (!isRecord(body))
        return [invalid("body", "request body must be a JSON object")];
    const problems: Problem[] = [];
    requireString(body, "text", problems);
    if (typeof body["model_id"] !== "string")
        problems.push(missing("model_id"));
    if (body["voice_settings"] !== undefined && !isRecord(body["voice_settings"]))
        problems.push(invalid("voice_settings", "must be an object"));
    return problems;
}
function chunkProblems(chunks: readonly unknown[]): Problem[] {
    const well = chunks.every((chunk) => isRecord(chunk) &&
        typeof chunk["text"] === "string" &&
        Number.isInteger(chunk["duration_ms"]) &&
        Array.isArray(chunk["positive_styles"]) &&
        Array.isArray(chunk["negative_styles"]));
    return well ? [] : [invalid("composition_plan", "each chunk needs text, integer duration_ms and style arrays")];
}
function musicProblems(body: unknown): Problem[] {
    if (!isRecord(body))
        return [invalid("body", "request body must be a JSON object")];
    const problems: Problem[] = [];
    if (typeof body["model_id"] !== "string")
        problems.push(missing("model_id"));
    const plan = body["composition_plan"];
    if (plan !== undefined) {
        for (const field of ["prompt", "music_length_ms", "force_instrumental"]) {
            if (field in body)
                problems.push(invalid(field, "not accepted in composition plan mode"));
        }
        const chunks = isRecord(plan) ? plan["chunks"] : undefined;
        if (!Array.isArray(chunks) || chunks.length === 0)
            problems.push(invalid("composition_plan", "needs a non-empty chunks array"));
        else
            problems.push(...chunkProblems(chunks));
    }
    else {
        if (typeof body["prompt"] !== "string")
            problems.push(missing("prompt"));
        if (typeof body["music_length_ms"] !== "number")
            problems.push(missing("music_length_ms"));
        if (typeof body["force_instrumental"] !== "boolean")
            problems.push(missing("force_instrumental"));
    }
    return problems;
}
function soundProblems(body: unknown): Problem[] {
    if (!isRecord(body))
        return [invalid("body", "request body must be a JSON object")];
    const problems: Problem[] = [];
    requireString(body, "text", problems);
    if (typeof body["model_id"] !== "string")
        problems.push(missing("model_id"));
    if (body["duration_seconds"] !== undefined && typeof body["duration_seconds"] !== "number")
        problems.push(invalid("duration_seconds", "must be a number"));
    if (body["prompt_influence"] !== undefined && typeof body["prompt_influence"] !== "number")
        problems.push(invalid("prompt_influence", "must be a number"));
    if (body["loop"] !== undefined && typeof body["loop"] !== "boolean")
        problems.push(invalid("loop", "must be a boolean"));
    return problems;
}
function audioResponse(emptyAudio: boolean, headers: Record<string, string>): Response {
    return new Response(emptyAudio ? null : generatedAudio(), {
        status: 200,
        headers: { "content-type": "audio/mpeg", ...headers },
    });
}
export function createElevenLabsWireFake(options: ElevenLabsWireFakeOptions = {}): ElevenLabsWireFake {
    const apiKey = options.apiKey ?? ELEVENLABS_FAKE_API_KEY;
    const emptyAudio = options.emptyAudio ?? DEFAULT_EMPTY_AUDIO;
    const generations: ElevenLabsGeneration[] = [];
    const accepted = (request: FakeRequest): boolean => request.headers[ELEVENLABS_KEY_HEADER] === apiKey;
    const routes: WireRoute[] = [
        {
            id: "elevenlabs.tts",
            method: "POST",
            host: ELEVENLABS_HOST,
            path: /^\/v1\/text-to-speech\/[^/]+$/,
            handle(request) {
                if (!accepted(request))
                    return refusedCredential();
                const body = request.json;
                const problems = speechProblems(body);
                if (problems.length > 0 || !isRecord(body))
                    return unprocessable(problems);
                generations.push({ route: "elevenlabs.tts", body });
                return audioResponse(emptyAudio, {
                    "character-cost": String(String(body["text"]).length),
                    "request-id": `req_${digestOf(body).slice(0, 16)}`,
                });
            },
        },
        {
            id: "elevenlabs.music",
            method: "POST",
            host: ELEVENLABS_HOST,
            path: "/v1/music",
            handle(request) {
                if (!accepted(request))
                    return refusedCredential();
                const body = request.json;
                const problems = musicProblems(body);
                if (problems.length > 0 || !isRecord(body))
                    return unprocessable(problems);
                generations.push({ route: "elevenlabs.music", body });
                return audioResponse(emptyAudio, {});
            },
        },
        {
            id: "elevenlabs.sfx",
            method: "POST",
            host: ELEVENLABS_HOST,
            path: "/v1/sound-generation",
            handle(request) {
                if (!accepted(request))
                    return refusedCredential();
                const body = request.json;
                const problems = soundProblems(body);
                if (problems.length > 0 || !isRecord(body))
                    return unprocessable(problems);
                generations.push({ route: "elevenlabs.sfx", body });
                return audioResponse(emptyAudio, {});
            },
        },
        {
            id: "elevenlabs.user",
            method: "GET",
            host: ELEVENLABS_HOST,
            path: "/v1/user/subscription",
            handle(request) {
                if (!accepted(request))
                    return refusedCredential();
                return new Response(null, { status: 200 });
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
