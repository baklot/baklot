/** Queue API: https://hub.oxen.ai/api/ai/queue */
import { createHash } from "node:crypto";
import { ElementsUnsupportedError, type GenerationRequest, type Submission } from "../../core/src/ports.ts";
import type { OxenVideoModelFacts } from "../../core/src/oxen-request-shape.ts";
export interface OxenPricedModelFacts extends OxenVideoModelFacts {
    readonly costPerSecond: number;
    readonly costPerSecondByResolution: Readonly<Record<string, number>> | null;
}
import type { HostedMediaDownloader, HostedProviderOperation, PreparedProviderRequest } from "./kie.ts";
import { assertOxenGenerationId, type FetchFn, objectOf, OXEN_API_BASE_URL, OXEN_GENERATION_STATUSES, OXEN_QUEUE_PATH, OXEN_VIDEO_ENDPOINT, OxenClient, OxenError, type OxenGeneration, } from "./oxen-client.ts";
import type { ProviderCapabilitySet, ProviderDescriptor } from "./registry.ts";
function capabilitiesOf(facts: OxenVideoModelFacts): ProviderCapabilitySet {
    return {
        textToVideo: false,
        imageToVideo: true,
        startFrameConditioning: true,
        endFrameConditioning: false,
        elementBinding: false,
        stockRetrieval: false,
        lipSync: false,
        durationLimits: { minSeconds: facts.minSeconds, maxSeconds: facts.maxSeconds },
        ...(facts.resolutions === null ? {} : { resolutionLimits: { supportedResolutions: facts.resolutions } }),
    };
}
export function createOxenVideoDescriptor(facts: readonly OxenPricedModelFacts[]): ProviderDescriptor {
    return {
        id: "oxen-video",
        label: "Oxen.ai Video Generator",
        capability: "video",
        models: facts.map((fact) => fact.id),
        credential: { envVar: "OXEN_API_KEY", required: true },
        capabilities: {
            textToVideo: false,
            imageToVideo: true,
            startFrameConditioning: true,
            endFrameConditioning: false,
            elementBinding: false,
            stockRetrieval: false,
            lipSync: false,
        },
        modelCapabilities: Object.fromEntries(facts.map((fact) => [fact.id, capabilitiesOf(fact)])),
    };
}
export interface OxenVideoConfig {
    readonly facts?: readonly OxenPricedModelFacts[];
    readonly credentialMode?: "local" | "hosted" | "prepare" | undefined;
    readonly apiKey?: string | undefined;
    readonly operation?: HostedProviderOperation | undefined;
    readonly targetRepo?: string | undefined;
    readonly targetNamespace?: string | undefined;
    readonly baseUrl?: string | undefined;
    readonly fetchFn?: FetchFn | undefined;
    readonly resolveAssetUrl?: ((digest: string) => Promise<string>) | undefined;
    readonly downloadMedia?: HostedMediaDownloader | undefined;
}
export interface PreparedOxenRequest extends PreparedProviderRequest {
    readonly endpointId: "oxen.video";
    readonly method: "POST";
    readonly operationFolder: string;
    readonly targetRepo: string;
    readonly durationSeconds: number;
    readonly resolution: string | null;
    readonly maxCostCents: number;
}
export type OxenVideoPollResult = {
    readonly kind: "pending";
} | {
    readonly kind: "failed";
    readonly reason: string;
    readonly retryable: boolean;
} | {
    readonly kind: "ready";
    readonly bytes: Uint8Array;
    readonly mediaType: string;
    readonly costCents: null;
    readonly costSource: "not_reported_by_vendor";
};
export type OxenReconciliation = {
    readonly kind: "none";
} | {
    readonly kind: "adopted";
    readonly providerJobId: string;
};
export function oxenOperationFolder(operationId: string): string {
    if (operationId.trim().length === 0)
        throw new OxenError(400, "OPERATION_ID_REQUIRED", "Oxen submissions need an operation id");
    return `op-${createHash("sha256").update(operationId).digest("hex").slice(0, 32)}`;
}
function factsFor(model: string, models: readonly OxenPricedModelFacts[]): OxenPricedModelFacts {
    const facts = models.find((candidate) => candidate.id === model);
    if (facts === undefined) {
        throw new OxenError(400, "NO_FIRST_FRAME_INPUT", `Oxen model '${model}' has no documented first-frame input in the catalog facts, so it is not offered for image-to-video`);
    }
    return facts;
}
function resolutionFor(facts: OxenVideoModelFacts, requested: unknown, height: number): string | null {
    if (facts.resolutions === null) {
        if (requested !== undefined)
            throw new OxenError(400, "UNSUPPORTED_RESOLUTION", `Oxen model '${facts.id}' documents no resolution parameter`);
        return null;
    }
    const wanted = requested === undefined ? `${height}p` : requested;
    if (typeof wanted !== "string")
        throw new OxenError(400, "UNSUPPORTED_RESOLUTION", "Oxen resolution must be a string");
    const match = facts.resolutions.find((candidate) => candidate.toLowerCase() === wanted.toLowerCase());
    if (match === undefined) {
        throw new OxenError(400, "UNSUPPORTED_RESOLUTION", `Oxen model '${facts.id}' documents resolutions ${facts.resolutions.join(", ")}; '${wanted}' is not one of them`);
    }
    return match;
}
export class OxenVideoGenerator {
    readonly id = "oxen-video";
    readonly models: readonly string[];
    private readonly facts: readonly OxenPricedModelFacts[];
    private readonly client: OxenClient | undefined;
    private readonly hosted: boolean;
    private readonly operation: HostedProviderOperation | undefined;
    private readonly targetRepo: string | undefined;
    private readonly targetNamespace: string | undefined;
    private readonly resolveAssetUrl: OxenVideoConfig["resolveAssetUrl"];
    private readonly downloadMedia: HostedMediaDownloader | undefined;
    private readonly fetchFn: FetchFn;
    private readonly baseUrl: string;
    constructor(config: OxenVideoConfig = {}) {
        this.facts = config.facts ?? [];
        this.models = this.facts.map((fact) => fact.id);
        this.hosted = config.credentialMode === "hosted";
        if (this.hosted && (!config.apiKey?.trim() || !config.operation?.accountId || !config.operation.operationId ||
            !Number.isSafeInteger(config.operation.credentialRevision) || config.operation.credentialRevision < 1 || !config.operation.execute)) {
            throw new OxenError(401, "HOSTED_CONFIG", "Hosted Oxen requires an account key and operation context");
        }
        this.baseUrl = (config.baseUrl ?? OXEN_API_BASE_URL).replace(/\/+$/, "");
        this.fetchFn = config.fetchFn ?? globalThis.fetch;
        this.client = config.credentialMode === "prepare"
            ? undefined
            : new OxenClient({ apiKey: config.apiKey, baseUrl: this.baseUrl, fetchFn: this.fetchFn });
        this.operation = config.operation;
        this.targetRepo = config.targetRepo;
        this.targetNamespace = config.targetNamespace;
        this.resolveAssetUrl = config.resolveAssetUrl;
        this.downloadMedia = config.downloadMedia;
    }
    maxShotSeconds(model: string): number {
        return factsFor(model, this.facts).maxSeconds;
    }
    async prepareSubmission(model: string, req: GenerationRequest, operationId: string): Promise<PreparedOxenRequest> {
        const facts = factsFor(model, this.facts);
        const [frameDigest, ...extraFrames] = req.referenceImages;
        if (frameDigest === undefined) {
            throw new OxenError(400, "MISSING_START_FRAME", "Oxen image-to-video requires an approved start frame; nothing is submitted without one");
        }
        if (extraFrames.length > 0) {
            throw new OxenError(400, "UNSUPPORTED_REFERENCES", "Oxen image-to-video takes one start frame; end frames and extra references are not wired");
        }
        if ((req.elements ?? []).length > 0)
            throw new ElementsUnsupportedError(this.id);
        if (req.negativePrompt !== null)
            throw new OxenError(400, "UNSUPPORTED_NEGATIVE_PROMPT", "Oxen's documented video parameters carry no negative prompt");
        const seconds = req.frames / req.fps;
        if (!Number.isInteger(seconds) || seconds < facts.minSeconds || seconds > facts.maxSeconds) {
            throw new OxenError(400, "UNSUPPORTED_DURATION", `Oxen model '${model}' documents whole-second durations from ${facts.minSeconds} to ${facts.maxSeconds}; ${seconds}s is outside them`);
        }
        for (const key of Object.keys(req.settings)) {
            if (key !== "resolution")
                throw new OxenError(400, "UNSUPPORTED_SETTING", `Unsupported Oxen setting '${key}'`);
        }
        const resolution = resolutionFor(facts, req.settings["resolution"], req.height);
        if (req.seed !== null && !facts.seedParameter)
            throw new OxenError(400, "UNSUPPORTED_SEED", `Oxen model '${model}' documents no seed parameter`);
        if (this.targetRepo === undefined)
            throw new OxenError(400, "OXEN_TARGET_REPO_REQUIRED", "Oxen submissions need a target repository");
        if (this.resolveAssetUrl === undefined) {
            throw new OxenError(400, "ASSET_RESOLVER_REQUIRED", "Oxen start frames are sent as URLs: an account-scoped asset resolver is required");
        }
        const frameUrl = await this.resolveAssetUrl(frameDigest);
        if (!/^https?:\/\//.test(frameUrl))
            throw new OxenError(400, "INVALID_ASSET_URL", "Resolved start frame must have an HTTP(S) URL");
        const perSecond = (resolution === null ? undefined : facts.costPerSecondByResolution?.[resolution]) ?? facts.costPerSecond;
        const input: Record<string, unknown> = {
            model,
            prompt: req.prompt,
            duration: seconds,
            input_image: frameUrl,
            num_generations: 1,
            target_repo: this.targetRepo,
            target_directory: oxenOperationFolder(operationId),
        };
        if (this.targetNamespace !== undefined)
            input["target_namespace"] = this.targetNamespace;
        if (resolution !== null)
            input["resolution"] = resolution;
        if (req.seed !== null)
            input["seed"] = req.seed;
        const prepared: PreparedOxenRequest = {
            endpointId: "oxen.video",
            url: `${this.baseUrl}${OXEN_QUEUE_PATH}`,
            method: "POST",
            body: JSON.stringify(input),
            model,
            maxCostCents: Math.ceil(Number((seconds * perSecond * 100).toFixed(6))),
            operationFolder: oxenOperationFolder(operationId),
            targetRepo: this.targetRepo,
            durationSeconds: seconds,
            resolution,
        };
        return Object.freeze(prepared);
    }
    async submitPrepared(prepared: PreparedOxenRequest): Promise<Submission> {
        this.requireClient("submit");
        if (this.hosted && !this.downloadMedia)
            throw new OxenError(500, "MEDIA_BROKER_REQUIRED", "Hosted Oxen video requires a safe media broker");
        this.preparedBody(prepared);
        const adopted = await this.adoptOperation(prepared.targetRepo, prepared.operationFolder);
        if (adopted !== undefined)
            return adopted;
        return this.enqueuePrepared(prepared);
    }
    async enqueuePrepared(prepared: PreparedOxenRequest): Promise<Submission> {
        const client = this.requireClient("submit");
        if (this.hosted && !this.downloadMedia)
            throw new OxenError(500, "MEDIA_BROKER_REQUIRED", "Hosted Oxen video requires a safe media broker");
        const body = this.preparedBody(prepared);
        const dispatch = async (): Promise<{
            value: Submission;
            acknowledgement: {
                providerJobId: string;
            };
        }> => {
            const result = await client.enqueue(body);
            return {
                value: { providerJobId: result.generationId, maxCents: null },
                acknowledgement: { providerJobId: result.generationId },
            };
        };
        if (this.operation) {
            return this.operation.execute({
                accountId: this.operation.accountId,
                operationId: this.operation.operationId,
                credentialRevision: this.operation.credentialRevision,
                provider: OXEN_VIDEO_ENDPOINT,
                model: prepared.model,
                maxCostCents: prepared.maxCostCents,
                phase: "submit",
            }, dispatch);
        }
        return (await dispatch()).value;
    }
    async submit(model: string, req: GenerationRequest, operationId: string): Promise<Submission> {
        return this.submitPrepared(await this.prepareSubmission(model, req, operationId));
    }
    async findOperationGenerations(targetRepo: string, operationFolder: string, withRead?: <T>(read: () => Promise<T>) => Promise<T>): Promise<readonly OxenGeneration[]> {
        const client = this.requireClient("reconcile");
        const found = new Map<string, OxenGeneration>();
        for (const status of OXEN_GENERATION_STATUSES) {
            const read = () => client.listGenerations({ repo: targetRepo, folder: operationFolder, status, namespace: this.targetNamespace });
            const rows = await (withRead === undefined ? read() : withRead(read));
            for (const row of rows) {
                if (row.targetDirectory !== null && row.targetDirectory !== operationFolder)
                    continue;
                found.set(row.generationId, row);
            }
        }
        return [...found.values()];
    }
    async reconcileOperation(operationId: string): Promise<OxenReconciliation> {
        const targetRepo = this.requireTargetRepo();
        const adopted = await this.adoptOperation(targetRepo, oxenOperationFolder(operationId));
        return adopted === undefined ? { kind: "none" } : { kind: "adopted", providerJobId: adopted.providerJobId };
    }
    async poll(providerJobId: string): Promise<OxenVideoPollResult> {
        const client = this.requireClient("poll");
        const generation = await client.getGeneration(providerJobId);
        if (generation.generationId !== providerJobId)
            throw new OxenError(502, "GENERATION_MISMATCH", "Oxen returned a different generation");
        if (generation.status === "queued" || generation.status === "processing")
            return { kind: "pending" };
        if (generation.status === "failed") {
            return { kind: "failed", reason: generation.errorMessage ?? "Oxen generation failed without an error message", retryable: false };
        }
        if (generation.status === "cancelled")
            return { kind: "failed", reason: "Oxen generation was cancelled", retryable: false };
        const url = generation.resultUrl;
        if (url === null)
            return { kind: "failed", reason: "Oxen generation succeeded without a result_url", retryable: false };
        if (this.hosted) {
            if (!this.downloadMedia)
                throw new OxenError(500, "MEDIA_BROKER_REQUIRED", "Hosted Oxen video requires a safe media broker");
            const media = await this.downloadMedia(url);
            return { kind: "ready", bytes: media.bytes, mediaType: media.mediaType, costCents: null, costSource: "not_reported_by_vendor" };
        }
        const media = await this.fetchFn(url);
        if (!media.ok)
            return { kind: "failed", reason: `Oxen output download failed with HTTP ${media.status}`, retryable: true };
        return {
            kind: "ready",
            bytes: new Uint8Array(await media.arrayBuffer()),
            mediaType: media.headers.get("content-type") ?? "video/mp4",
            costCents: null,
            costSource: "not_reported_by_vendor",
        };
    }
    async cancel(providerJobId: string): Promise<void> {
        await this.requireClient("cancel").cancelGeneration(providerJobId);
    }
    private async adoptOperation(targetRepo: string, operationFolder: string): Promise<Submission | undefined> {
        const found = await this.findOperationGenerations(targetRepo, operationFolder);
        if (found.length > 1) {
            const ids = found.map((generation) => generation.generationId).join(", ");
            throw new OxenError(409, "DUPLICATE_OPERATION_GENERATIONS", `Operation folder ${operationFolder} in ${targetRepo} holds ${found.length} generations (${ids}); neither is resubmitted`);
        }
        const [only] = found;
        return only === undefined ? undefined : { providerJobId: assertOxenGenerationId(only.generationId), maxCents: null };
    }
    private preparedBody(prepared: PreparedOxenRequest): Record<string, unknown> {
        if (prepared.endpointId !== "oxen.video" || prepared.method !== "POST" || prepared.url !== `${this.baseUrl}${OXEN_QUEUE_PATH}`) {
            throw new OxenError(400, "INVALID_TRANSPORT", "Invalid Oxen video transport");
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(prepared.body) as unknown;
        }
        catch {
            throw new OxenError(400, "INVALID_TRANSPORT", "Oxen video request body is not JSON");
        }
        const body = objectOf(parsed);
        if (body?.["model"] !== prepared.model || body["target_directory"] !== prepared.operationFolder || body["target_repo"] !== prepared.targetRepo) {
            throw new OxenError(400, "INVALID_TRANSPORT", "Oxen video request body does not match the prepared operation");
        }
        return body;
    }
    private requireClient(action: string): OxenClient {
        if (this.client === undefined)
            throw new OxenError(401, "PREPARATION_ONLY", `Oxen preparation-only mode cannot ${action}`);
        return this.client;
    }
    private requireTargetRepo(): string {
        if (this.targetRepo === undefined)
            throw new OxenError(400, "OXEN_TARGET_REPO_REQUIRED", "Oxen submissions need a target repository");
        return this.targetRepo;
    }
}
