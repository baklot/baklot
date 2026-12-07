/** Synthetic Oxen transport. API: https://docs.oxen.ai/ */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createWireFake, type FakeRequest, type WireFake, type WireRoute } from "./kit.ts";
import { loadStudioPack } from "../../../pipeline/src/hosted/studio/pack/load.ts";
export const OXEN_RECORDINGS_PATH = fileURLToPath(new URL("./oxen.recordings.json", import.meta.url));
const API_HOST = "hub.oxen.ai";
const QUEUE_PATH = "/api/ai/queue";
const GENERATION_PATH = /^\/api\/ai\/queue\/[^/]+$/;
const OUTPUT_PATH = /^\/api\/repos\/.+\.mp4$/;
const FAKE_USER = "fake-user";
const DEFAULT_REPO = "playground";
export const OXEN_FAKE_KEY = "fake-oxen-key";
const EPOCH_SECONDS = 1775091431;
const OUTPUT_BYTES = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
export type OxenFakeStatus = "queued" | "processing" | "succeeded" | "failed" | "cancelled";
const FAKE_STATUSES: readonly string[] = ["queued", "processing", "succeeded", "failed", "cancelled"];
const ACTIVE_STATUSES: readonly string[] = ["queued", "processing"];
export interface OxenWireFakeOptions {
    readonly apiKey?: string | undefined;
    readonly facts: Readonly<Record<string, ModelFacts>>;
}
export interface OxenGenerationRecord {
    readonly generationId: string;
    readonly modelName: string;
    readonly status: OxenFakeStatus;
    readonly targetNamespace: string;
    readonly targetRepo: string;
    readonly targetDirectory: string;
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly polls: number;
}
export interface OxenWireFake extends WireFake {
    readonly generations: readonly OxenGenerationRecord[];
    failNextRun(errorMessage: string): void;
}
export interface ModelFacts {
    readonly minimum: number;
    readonly maximum: number;
    readonly resolutions: readonly string[] | null;
    readonly seedParameter: boolean;
}
export function createOxenPackWireFake(options: { readonly apiKey?: string } = {}): OxenWireFake {
    const facts = Object.fromEntries(loadStudioPack().code.providerData.oxen.map((model) => [model.id, {
        minimum: model.minSeconds, maximum: model.maxSeconds, resolutions: model.resolutions, seedParameter: model.seedParameter,
    }]));
    return createOxenWireFake({ ...options, facts });
}
interface GenerationState {
    readonly generationId: string;
    readonly modelName: string;
    readonly targetNamespace: string;
    readonly targetRepo: string;
    readonly targetDirectory: string;
    readonly parameters: Record<string, unknown>;
    readonly scriptedFailure: string | undefined;
    status: OxenFakeStatus;
    polls: number;
    errorMessage: string | null;
    enqueuedAt: number;
    startedAt: number | null;
    completedAt: number | null;
}
export function createOxenWireFake(options: OxenWireFakeOptions): OxenWireFake {
    const apiKey = options.apiKey ?? OXEN_FAKE_KEY;
    const models = new Map(Object.entries(options.facts));
    const generations: GenerationState[] = [];
    const byId = new Map<string, GenerationState>();
    const signatures = new Set<string>();
    let pendingFailure: string | undefined;
    let counter = 0;
    function refuse(request: FakeRequest): Response | undefined {
        if (request.headers["authorization"] === `Bearer ${apiKey}`)
            return undefined;
        return json(401, { error: { type: "unauthenticated" }, status: "error", status_message: "unauthenticated" });
    }
    function nextGenerationId(): string {
        counter += 1;
        const hex = createHash("sha256").update(`oxen-fake-generation-${counter}`).digest("hex");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
    }
    function enqueue(request: FakeRequest): Response {
        const denied = refuse(request);
        if (denied !== undefined)
            return denied;
        const body = objectOf(request.json);
        if (body === undefined)
            throw new Error("oxen fake: enqueue needs a JSON object body");
        const modelName = body["model"];
        if (typeof modelName !== "string" || !models.has(modelName)) {
            return json(404, { error: { message: `Model not found: ${String(modelName)}` } });
        }
        if (body["num_generations"] !== undefined && body["num_generations"] !== 1) {
            throw new Error("oxen fake: this slice enqueues one generation per request");
        }
        const { model: _model, ...parameters } = body;
        const state: GenerationState = {
            generationId: nextGenerationId(),
            modelName,
            targetNamespace: typeof body["target_namespace"] === "string" ? body["target_namespace"] : FAKE_USER,
            targetRepo: typeof body["target_repo"] === "string" ? body["target_repo"] : DEFAULT_REPO,
            targetDirectory: typeof body["target_directory"] === "string" ? body["target_directory"] : "",
            parameters,
            scriptedFailure: pendingFailure,
            status: "queued",
            polls: 0,
            errorMessage: null,
            enqueuedAt: EPOCH_SECONDS + counter,
            startedAt: null,
            completedAt: null,
        };
        pendingFailure = undefined;
        generations.push(state);
        byId.set(state.generationId, state);
        return json(200, { generations: [{ generation_id: state.generationId, status: "queued" }] });
    }
    function runFailure(state: GenerationState): string | undefined {
        if (state.scriptedFailure !== undefined)
            return state.scriptedFailure;
        const facts = models.get(state.modelName);
        if (facts === undefined)
            return `${state.modelName} is not served by this fake`;
        const duration = state.parameters["duration"];
        if (typeof duration === "number" && (duration < facts.minimum || duration > facts.maximum)) {
            return `duration ${duration} is outside ${facts.minimum} to ${facts.maximum} seconds for ${state.modelName}`;
        }
        const resolution = state.parameters["resolution"];
        if (resolution !== undefined) {
            if (facts.resolutions === null)
                return `${state.modelName} takes no resolution parameter`;
            if (!facts.resolutions.some((candidate) => candidate.toLowerCase() === String(resolution).toLowerCase())) {
                return `resolution ${String(resolution)} is not one of ${facts.resolutions.join(", ")}`;
            }
        }
        if (state.parameters["seed"] !== undefined && !facts.seedParameter)
            return `${state.modelName} takes no seed parameter`;
        return undefined;
    }
    function signedUrl(state: GenerationState): string {
        counter += 1;
        const signature = createHash("sha256").update(`oxen-fake-signature-${counter}`).digest("hex").slice(0, 32);
        signatures.add(signature);
        const directory = state.targetDirectory === "" ? "" : `${state.targetDirectory}/`;
        return `https://${API_HOST}/api/repos/${state.targetNamespace}/${state.targetRepo}/files/${directory}${state.generationId}.mp4?sig=${signature}`;
    }
    function generationBody(state: GenerationState): Record<string, unknown> {
        return {
            ...state.parameters,
            generation_id: state.generationId,
            model_name: state.modelName,
            media_type: "video",
            status: state.status,
            result_url: state.status === "succeeded" ? signedUrl(state) : null,
            error_message: state.errorMessage,
            enqueued_at: state.enqueuedAt,
            started_at: state.startedAt,
            completed_at: state.completedAt,
            target_namespace: state.targetNamespace,
            target_repo: state.targetRepo,
            target_directory: state.targetDirectory,
        };
    }
    function getGeneration(request: FakeRequest, generationId: string): Response {
        const denied = refuse(request);
        if (denied !== undefined)
            return denied;
        const state = byId.get(generationId);
        if (state === undefined)
            return notFound();
        state.polls += 1;
        if (state.status === "queued") {
            state.status = "processing";
            state.startedAt = state.enqueuedAt + 1;
        }
        else if (state.status === "processing") {
            state.completedAt = state.enqueuedAt + 2;
            const failure = runFailure(state);
            if (failure === undefined) {
                state.status = "succeeded";
            }
            else {
                state.status = "failed";
                state.errorMessage = failure;
            }
        }
        return json(200, generationBody(state));
    }
    function listGenerations(request: FakeRequest): Response {
        const denied = refuse(request);
        if (denied !== undefined)
            return denied;
        const query = request.url.searchParams;
        const repo = query.get("repo");
        const folder = query.get("folder");
        const namespace = query.get("namespace");
        const status = query.get("status");
        if (status !== null && !FAKE_STATUSES.includes(status)) {
            return json(400, { error: { type: "invalid_params", title: "Invalid parameters supplied, please check your request and try again." }, status: "error", status_message: "invalid_params" });
        }
        const wanted = status === null ? ACTIVE_STATUSES : [status];
        const rows = generations.filter((state) => wanted.includes(state.status) &&
            (repo === null || state.targetRepo === repo) &&
            (folder === null || state.targetDirectory === folder) &&
            (namespace === null || state.targetNamespace === namespace));
        return json(200, { count: rows.length, generations: rows.map(generationBody) });
    }
    function cancelGeneration(request: FakeRequest, generationId: string): Response {
        const denied = refuse(request);
        if (denied !== undefined)
            return denied;
        const state = byId.get(generationId);
        if (state === undefined)
            return notFound();
        if (!ACTIVE_STATUSES.includes(state.status)) {
            throw new Error(`oxen fake: cancel of a ${state.status} generation is not documented`);
        }
        state.status = "cancelled";
        state.completedAt = state.enqueuedAt + 2;
        return json(200, { status: "success", generation_id: generationId });
    }
    function output(request: FakeRequest): Response {
        const signature = request.url.searchParams.get("sig");
        if (signature === null || !signatures.has(signature)) {
            throw new Error(`oxen fake: no issued output ${request.url.href}`);
        }
        return new Response(new Uint8Array(OUTPUT_BYTES), { headers: { "content-type": "video/mp4" } });
    }
    const routes: WireRoute[] = [
        { id: "enqueue", method: "POST", host: API_HOST, path: QUEUE_PATH, handle: enqueue },
        { id: "list", method: "GET", host: API_HOST, path: QUEUE_PATH, handle: listGenerations },
        { id: "get", method: "GET", host: API_HOST, path: GENERATION_PATH, handle: (request) => getGeneration(request, lastSegment(request)) },
        { id: "cancel", method: "DELETE", host: API_HOST, path: GENERATION_PATH, handle: (request) => cancelGeneration(request, lastSegment(request)) },
        { id: "output", method: "GET", host: API_HOST, path: OUTPUT_PATH, handle: output },
    ];
    const wire = createWireFake(routes);
    return {
        fetch: wire.fetch,
        get requests() {
            return wire.requests;
        },
        inject: wire.inject,
        get generations() {
            return generations.map((state) => ({
                generationId: state.generationId,
                modelName: state.modelName,
                status: state.status,
                targetNamespace: state.targetNamespace,
                targetRepo: state.targetRepo,
                targetDirectory: state.targetDirectory,
                parameters: { ...state.parameters },
                polls: state.polls,
            }));
        },
        failNextRun(errorMessage: string) {
            pendingFailure = errorMessage;
        },
    };
}
function lastSegment(request: FakeRequest): string {
    return request.url.pathname.split("/").pop() ?? "";
}
function objectOf(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function notFound(): Response {
    return json(404, {
        error: { type: "resource_not_found", title: "The requested resource could not be found" },
        status: "error",
        status_message: "resource_not_found",
    });
}
