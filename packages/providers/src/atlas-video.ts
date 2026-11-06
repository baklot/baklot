import { ElementsUnsupportedError, type GenerationRequest, type Submission } from "../../core/src/ports.ts";
import { AtlasClient, AtlasError, type FetchFn } from "./atlas-client.ts";
import type { HostedMediaDownloader, HostedProviderOperation, PreparedProviderRequest } from "./kie.ts";
import type { ProviderDescriptor } from "./registry.ts";

/** Model-specific contracts: https://www.atlascloud.ai/models/kwaivgi/kling-v3.0-pro/image-to-video/llms.txt
 * and https://www.atlascloud.ai/models/kwaivgi/kling-v3.0-pro/text-to-video/llms.txt */
export const ATLAS_KLING_TEXT = "kwaivgi/kling-v3.0-pro/text-to-video";
export const ATLAS_KLING_IMAGE = "kwaivgi/kling-v3.0-pro/image-to-video";
export const ATLAS_VIDEO_DESCRIPTOR: ProviderDescriptor = {
    id: "atlas-video",
    label: "Atlas Cloud Video Generator",
    capability: "video",
    models: [ATLAS_KLING_TEXT, ATLAS_KLING_IMAGE],
    credential: { envVar: "ATLASCLOUD_API_KEY", required: true },
    modelCapabilities: {
        [ATLAS_KLING_TEXT]: {
            textToVideo: true, imageToVideo: false, startFrameConditioning: false,
            endFrameConditioning: false, elementBinding: false, stockRetrieval: false, lipSync: false,
            durationLimits: { minSeconds: 3, maxSeconds: 15 },
            resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
        },
        [ATLAS_KLING_IMAGE]: {
            textToVideo: false, imageToVideo: true, startFrameConditioning: true,
            endFrameConditioning: true, elementBinding: true, stockRetrieval: false, lipSync: false,
            durationLimits: { minSeconds: 3, maxSeconds: 15 },
            resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
        },
    },
};

export interface AtlasVideoConfig {
    readonly credentialMode?: "local" | "hosted" | "prepare";
    readonly apiKey?: string;
    readonly operation?: HostedProviderOperation;
    readonly baseUrl?: string;
    readonly fetchFn?: FetchFn;
    /** Resolve only account-owned artifacts to provider-readable URLs. */
    readonly resolveAssetUrl?: (digest: string) => Promise<string>;
    readonly downloadMedia?: HostedMediaDownloader;
}

export type AtlasVideoPollResult =
    | { readonly kind: "pending" }
    | { readonly kind: "failed"; readonly reason: string; readonly retryable: boolean }
    | { readonly kind: "ready"; readonly bytes: Uint8Array; readonly mediaType: string; readonly costCents: null };

export class AtlasVideoGenerator {
    readonly id = "atlas-video";
    readonly models = [ATLAS_KLING_TEXT, ATLAS_KLING_IMAGE] as const;
    private readonly baseUrl: string;
    private readonly client: AtlasClient | undefined;
    private readonly operation: HostedProviderOperation | undefined;
    private readonly resolveAssetUrl: AtlasVideoConfig["resolveAssetUrl"];
    private readonly fetchFn: FetchFn;
    private readonly hosted: boolean;
    private readonly downloadMedia: HostedMediaDownloader | undefined;

    constructor(config: AtlasVideoConfig = {}) {
        if (config.credentialMode === "hosted" &&
            (!config.apiKey?.trim() || !config.operation?.accountId || !config.operation.operationId ||
                !Number.isSafeInteger(config.operation.credentialRevision) || config.operation.credentialRevision < 1 || !config.operation.execute)) {
            throw new AtlasError(401, "HOSTED_CONFIG", "Hosted Atlas requires an account key and operation context");
        }
        this.baseUrl = (config.baseUrl ?? "https://api.atlascloud.ai").replace(/\/+$/, "");
        this.fetchFn = config.fetchFn ?? globalThis.fetch;
        this.hosted = config.credentialMode === "hosted";
        this.downloadMedia = config.downloadMedia;
        this.client = config.credentialMode === "prepare" ? undefined : new AtlasClient({
            apiKey: config.apiKey,
            disableKeychain: config.credentialMode === "hosted",
            baseUrl: this.baseUrl,
            fetchFn: this.fetchFn,
        });
        this.operation = config.operation;
        this.resolveAssetUrl = config.resolveAssetUrl;
    }

    maxShotSeconds(model: string): number {
        if (model !== ATLAS_KLING_TEXT && model !== ATLAS_KLING_IMAGE) throw new AtlasError(400, "UNSUPPORTED_MODEL", `Unsupported Atlas video model '${model}'`);
        return 15;
    }

    async prepareSubmission(model: string, req: GenerationRequest): Promise<PreparedProviderRequest> {
        if (model !== ATLAS_KLING_TEXT && model !== ATLAS_KLING_IMAGE) throw new AtlasError(400, "UNSUPPORTED_MODEL", `Unsupported Atlas video model '${model}'`);
        const seconds = req.frames / req.fps;
        if (!Number.isInteger(seconds) || seconds < 3 || seconds > 15) throw new AtlasError(400, "UNSUPPORTED_DURATION", "Atlas Kling 3 requires an integer duration from 3 to 15 seconds");
        if (req.seed !== null) throw new AtlasError(400, "UNSUPPORTED_SEED", "Atlas Kling 3 does not document a seed parameter");
        if (req.referenceImages.length > 2 || (model === ATLAS_KLING_TEXT && req.referenceImages.length > 0)) {
            throw new AtlasError(400, "UNSUPPORTED_REFERENCES", "Selected Atlas model cannot represent the supplied frame references");
        }
        if (model === ATLAS_KLING_IMAGE && req.referenceImages.length === 0) throw new AtlasError(400, "MISSING_REFERENCE", "Atlas image-to-video requires a first frame");
        const elements = req.elements ?? [];
        if (elements.length && model !== ATLAS_KLING_IMAGE) throw new ElementsUnsupportedError(this.id);
        if (elements.length > 3) throw new AtlasError(400, "TOO_MANY_ELEMENTS", "Atlas Kling image-to-video accepts at most three elements");
        if ((req.referenceImages.length || elements.length) && !this.resolveAssetUrl) throw new AtlasError(400, "ASSET_RESOLVER_REQUIRED", "Atlas references require an account-scoped asset resolver");
        for (const key of Object.keys(req.settings)) {
            if (key !== "sound" && key !== "aspect_ratio") {
                throw new AtlasError(400, "UNSUPPORTED_SETTING", `Unsupported Atlas Kling setting '${key}'`);
            }
        }
        const requestedAspect = req.settings["aspect_ratio"] ?? (req.width * 9 === req.height * 16 ? "16:9" : req.width * 16 === req.height * 9 ? "9:16" : req.width === req.height ? "1:1" : undefined);
        if ((requestedAspect !== "16:9" && requestedAspect !== "9:16" && requestedAspect !== "1:1") ||
            (requestedAspect === "16:9" && req.width * 9 !== req.height * 16) ||
            (requestedAspect === "9:16" && req.width * 16 !== req.height * 9) ||
            (requestedAspect === "1:1" && req.width !== req.height)) {
            throw new AtlasError(400, "UNSUPPORTED_ASPECT", "Atlas Kling requires a matching 16:9, 9:16, or 1:1 aspect ratio");
        }
        const sound = req.settings["sound"] ?? false;
        if (typeof sound !== "boolean") throw new AtlasError(400, "INVALID_SOUND", "Atlas Kling sound must be boolean");
        let prompt = req.negativePrompt ? `${req.prompt}\nAvoid: ${req.negativePrompt}` : req.prompt;
        const names = new Set<string>();
        for (const [index, element] of elements.entries()) {
            const name = element.name.replace(/^@/, "");
            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const mention = new RegExp(`@${escaped}(?![a-zA-Z0-9_])`, "g");
            if (!name || names.has(name) || !mention.test(req.prompt)) throw new AtlasError(400, "INVALID_ELEMENT_NAME", `Element '${element.name}' must be unique and referenced in the prompt`);
            names.add(name);
            prompt = prompt.replace(mention, `<<<element_${index + 1}>>>`);
            if (!element.video && (element.images.length < 1 || element.images.length > 5)) throw new AtlasError(400, "INVALID_ELEMENT_IMAGES", "Atlas image elements require a frontal image and at most four reference images");
        }
        if (prompt.length > 2500) throw new AtlasError(400, "PROMPT_TOO_LONG", "Atlas Kling prompt exceeds 2500 characters");
        const resolve = async (digest: string): Promise<string> => {
            const result = await this.resolveAssetUrl!(digest);
            let protocol: string;
            try { protocol = new URL(result).protocol; } catch { protocol = ""; }
            if (protocol !== "https:" && protocol !== "http:") throw new AtlasError(400, "INVALID_ASSET_URL", "Resolved artifact must have an HTTP(S) URL");
            return result;
        };
        const frames = await Promise.all(req.referenceImages.map(resolve));
        const bound = await Promise.all(elements.map(async (element) => {
            if (element.video) return {
                element_name: element.name.replace(/^@/, ""), element_description: element.description,
                reference_type: "video_refer", refer_videos: [await resolve(element.video)],
            };
            const images = await Promise.all(element.images.map(resolve));
            return {
                element_name: element.name.replace(/^@/, ""), element_description: element.description,
                reference_type: "image_refer", frontal_image: images[0], refer_images: images.slice(1),
            };
        }));
        const input: Record<string, unknown> = { model, prompt, duration: seconds, sound, multi_shot: false };
        if (model === ATLAS_KLING_TEXT) {
            input["aspect_ratio"] = requestedAspect;
        } else {
            input["image"] = frames[0];
            if (frames[1]) input["end_image"] = frames[1];
            if (bound.length) input["elements"] = bound;
        }
        return Object.freeze({ endpointId: "atlas.video", url: `${this.baseUrl}/api/v1/model/generateVideo`, method: "POST", body: JSON.stringify(input), model, maxCostCents: null });
    }

    async submitPrepared(request: PreparedProviderRequest): Promise<Submission> {
        if (!this.client) throw new AtlasError(401, "ATLAS_CREDENTIAL_MISSING", "Atlas preparation-only mode cannot dispatch");
        if (this.hosted && !this.downloadMedia) throw new AtlasError(500, "MEDIA_BROKER_REQUIRED", "Hosted Atlas video requires a safe media broker");
        const prepared = Object.freeze({ ...request });
        if (prepared.endpointId !== "atlas.video" || prepared.method !== "POST" || prepared.url !== `${this.baseUrl}/api/v1/model/generateVideo` ||
            (prepared.model !== ATLAS_KLING_TEXT && prepared.model !== ATLAS_KLING_IMAGE)) {
            throw new AtlasError(400, "INVALID_TRANSPORT", "Invalid Atlas video transport");
        }
        let body: unknown;
        try { body = JSON.parse(prepared.body); }
        catch { throw new AtlasError(400, "INVALID_TRANSPORT", "Atlas video request body is not JSON"); }
        if (!body || typeof body !== "object" || !("model" in body) || body.model !== prepared.model) {
            throw new AtlasError(400, "INVALID_TRANSPORT", "Atlas video request body does not match the selected model");
        }
        const dispatch = async (): Promise<{ value: Submission; acknowledgement: { providerJobId: string } }> => {
            const result = await this.client!.submit(prepared.url, prepared.body, { endpointId: "atlas.video" });
            const providerJobId = result.predictionId;
            if (!/^[A-Za-z0-9_-]+$/.test(providerJobId)) throw new AtlasError(502, "INVALID_PREDICTION_ID", "Atlas returned an invalid prediction ID");
            return { value: { providerJobId, maxCents: null }, acknowledgement: { providerJobId } };
        };
        if (this.operation) return this.operation.execute({
            accountId: this.operation.accountId, operationId: this.operation.operationId,
            credentialRevision: this.operation.credentialRevision, provider: "atlas.video",
            model: prepared.model, maxCostCents: null, phase: "submit",
        }, dispatch);
        return (await dispatch()).value;
    }

    async poll(providerJobId: string): Promise<AtlasVideoPollResult> {
        if (!this.client) throw new AtlasError(401, "ATLAS_CREDENTIAL_MISSING", "Atlas preparation-only mode cannot poll");
        if (!/^[A-Za-z0-9_-]+$/.test(providerJobId)) throw new AtlasError(400, "INVALID_PREDICTION_ID", "Invalid Atlas prediction ID");
        const status = await this.client.poll(providerJobId, { endpointId: "atlas.video" });
        if (status.status === "failed") return { kind: "failed", reason: status.error ?? "Atlas video generation failed", retryable: false };
        if (status.status !== "completed") return { kind: "pending" };
        const url = status.videoUrl;
        if (!url) return { kind: "failed", reason: "Atlas completed without a video URL", retryable: false };
        if (this.hosted) {
            if (!this.downloadMedia) throw new AtlasError(500, "MEDIA_BROKER_REQUIRED", "Hosted Atlas video requires a safe media broker");
            const media = await this.downloadMedia(url);
            return { kind: "ready", bytes: media.bytes, mediaType: media.mediaType, costCents: null };
        }
        const media = await this.fetchFn(url);
        if (!media.ok) return { kind: "failed", reason: `Atlas video download failed with HTTP ${media.status}`, retryable: true };
        const bytes = new Uint8Array(await media.arrayBuffer());
        return { kind: "ready", bytes, mediaType: media.headers.get("content-type") ?? "video/mp4", costCents: null };
    }
}
