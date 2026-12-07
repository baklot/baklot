/** Vendor API: https://fal.ai/docs. */
import { FAL_VIDEO_MODELS } from "../../src/fal-video.ts";
import { createWireFake, type FakeRequest, type WireFake, type WireRoute } from "./kit.ts";
export type FalStatus = "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
export interface FalWireOptions {
    readonly apiKey: string;
    readonly statusScript?: readonly FalStatus[];
    readonly omitVideo?: boolean;
    readonly imageBytes?: (path: string, width: number, height: number) => Uint8Array;
}
export interface FalJob {
    readonly requestId: string;
    readonly model: string;
    readonly input: unknown;
    statusPolls: number;
    cancelled: boolean;
}
export interface FalWireFake extends WireFake {
    readonly jobs: readonly FalJob[];
}
export const FAL_FAILED_REASON = "fal fake: scripted failure";
export const FAL_OUTPUT_HOST = "v3.fal.media";
const DEFAULT_STATUS_SCRIPT: readonly FalStatus[] = ["IN_QUEUE", "IN_PROGRESS", "COMPLETED"];
const IMAGE_PRESETS: Readonly<Record<string, {
    width: number;
    height: number;
}>> = {
    square_hd: { width: 1024, height: 1024 },
    landscape_16_9: { width: 1024, height: 576 },
    portrait_16_9: { width: 576, height: 1024 },
    landscape_4_3: { width: 1024, height: 768 },
};
const STATUS_PATH = /^\/([^/]+\/[^/]+)\/requests\/([^/]+)\/status$/;
const RESULT_PATH = /^\/([^/]+\/[^/]+)\/requests\/([^/]+)$/;
const CANCEL_PATH = /^\/(.+)\/requests\/([^/]+)\/cancel$/;
const IMAGE_PATH = /^\/image\/[^/]+\.png$/;
const VIDEO_PATH = /^\/video\/[^/]+\.mp4$/;
const MESH_PATH = /^\/mesh\/[^/]+\.glb$/;
const QUEUE_MODELS: Readonly<Record<string, {
    readonly kind: "image" | "mesh";
    readonly input: string;
    readonly output: "images" | "model_mesh" | "model_glb";
}>> = {
    "fal-ai/flux-pro/kontext": { kind: "image", input: "image_url", output: "images" },
    "fal-ai/nano-banana/edit": { kind: "image", input: "image_urls", output: "images" },
    "fal-ai/trellis": { kind: "mesh", input: "image_url", output: "model_mesh" },
    "fal-ai/trellis-2": { kind: "mesh", input: "image_url", output: "model_glb" },
    "fal-ai/hunyuan3d/v2": { kind: "mesh", input: "input_image_url", output: "model_mesh" },
};
const encoder = new TextEncoder();
export function createFalWireFake(options: FalWireOptions): FalWireFake {
    const script = options.statusScript ?? DEFAULT_STATUS_SCRIPT;
    const last = script[script.length - 1];
    if (last === undefined)
        throw new Error("fal status script must not be empty");
    const jobs: FalJob[] = [];
    const outputs = new Set<string>();
    const imageSizes = new Map<string, {
        width: number;
        height: number;
    }>();
    let issued = 0;
    const nextId = (): string => {
        issued += 1;
        return `00000000-0000-4000-8000-${issued.toString(16).padStart(12, "0")}`;
    };
    const refused = (request: FakeRequest): Response | undefined => request.headers["authorization"] === `Key ${options.apiKey}` ? undefined : json({ detail: "Unauthorized" }, 401);
    const jobAtRoot = (root: string | undefined, requestId: string | undefined): FalJob | undefined => jobs.find((job) => job.requestId === requestId && rootOf(job.model) === root);
    const output = (path: string, contentType: string, size?: {
        width: number;
        height: number;
    }): Response => {
        if (!outputs.has(path))
            return notFound();
        const bytes = options.imageBytes !== undefined && contentType === "image/png" ? options.imageBytes(path, size?.width ?? 1, size?.height ?? 1) : encoder.encode(`fal fake placeholder ${path}`);
        return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": contentType } });
    };
    const generateImage: WireRoute = {
        id: "image.generate",
        method: "POST",
        host: "fal.run",
        path: /^\/fal-ai\/flux\/(?:schnell|dev)$/,
        handle(request) {
            const denied = refused(request);
            if (denied)
                return denied;
            const body = objectOf(request.json);
            if (body === undefined || typeof body["prompt"] !== "string" || typeof body["enable_safety_checker"] !== "boolean") {
                return invalid("image body needs a string prompt and a boolean enable_safety_checker");
            }
            const size = imageSize(body["image_size"]);
            if (size === undefined)
                return invalid("image_size must be a preset name or {width, height}");
            const requestId = nextId();
            const path = `/image/${requestId}.png`;
            outputs.add(path);
            imageSizes.set(path, size);
            const payload: Record<string, unknown> = {
                images: [{ url: `https://${FAL_OUTPUT_HOST}${path}`, width: size.width, height: size.height, content_type: "image/png" }],
            };
            if (typeof body["seed"] === "number")
                payload["seed"] = body["seed"];
            return json(payload);
        },
    };
    const submitVideo: WireRoute = {
        id: "video.submit",
        method: "POST",
        host: "queue.fal.run",
        path: new RegExp(`^/(?:${FAL_VIDEO_MODELS.map(escapeRegExp).join("|")})$`),
        handle(request) {
            const denied = refused(request);
            if (denied)
                return denied;
            const body = objectOf(request.json);
            if (body === undefined || typeof body["prompt"] !== "string")
                return invalid("queue body needs a string prompt");
            if (body["image_url"] !== undefined && typeof body["image_url"] !== "string")
                return invalid("image_url must be a string");
            const model = request.url.pathname.slice(1);
            const requestId = nextId();
            jobs.push({ requestId, model, input: request.json, statusPolls: 0, cancelled: false });
            return json({
                request_id: requestId,
                status_url: `https://queue.fal.run/${rootOf(model)}/requests/${requestId}/status`,
                response_url: `https://queue.fal.run/${rootOf(model)}/requests/${requestId}`,
            });
        },
    };
    const submitQueue: WireRoute = {
        id: "queue.submit",
        method: "POST",
        host: "queue.fal.run",
        path: new RegExp(`^/(?:${Object.keys(QUEUE_MODELS).map(escapeRegExp).join("|")})$`),
        handle(request) {
            const denied = refused(request);
            if (denied)
                return denied;
            const model = request.url.pathname.slice(1);
            const spec = QUEUE_MODELS[model]!;
            const body = objectOf(request.json);
            if (!body)
                return invalid("queue input must be an object");
            const url = body[spec.input];
            if (spec.input === "image_urls" ? !Array.isArray(url) || url.length !== 1 || typeof url[0] !== "string" : typeof url !== "string")
                return invalid("queue input needs its image URL");
            if (spec.kind === "image" && typeof body["prompt"] !== "string")
                return invalid("queue edit needs a prompt");
            if (model === "fal-ai/trellis-2" && body["resolution"] !== 1024)
                return invalid("trellis-2 resolution must be 1024");
            if (model === "fal-ai/hunyuan3d/v2" && typeof body["textured_mesh"] !== "boolean")
                return invalid("hunyuan needs textured_mesh");
            const allowed = [spec.input, ...(spec.kind === "image" ? ["prompt"] : []), ...(model === "fal-ai/trellis-2" ? ["resolution"] : []), ...(model === "fal-ai/hunyuan3d/v2" ? ["textured_mesh"] : [])];
            if (Object.keys(body).some((key) => !allowed.includes(key)))
                return invalid("undocumented queue input");
            const requestId = nextId();
            jobs.push({ requestId, model, input: body, statusPolls: 0, cancelled: false });
            return json({ request_id: requestId });
        },
    };
    const pollStatus: WireRoute = {
        id: "video.status",
        method: "GET",
        host: "queue.fal.run",
        path: STATUS_PATH,
        handle(request) {
            const denied = refused(request);
            if (denied)
                return denied;
            const match = STATUS_PATH.exec(request.url.pathname);
            const job = jobAtRoot(match?.[1], match?.[2]);
            if (job === undefined)
                return notFound();
            job.statusPolls += 1;
            const state = script[job.statusPolls - 1] ?? last;
            if (state === "FAILED")
                return json({ status: "COMPLETED", error: FAL_FAILED_REASON });
            return json({ status: state });
        },
    };
    const fetchResult: WireRoute = {
        id: "video.result",
        method: "GET",
        host: "queue.fal.run",
        path: RESULT_PATH,
        handle(request) {
            const denied = refused(request);
            if (denied)
                return denied;
            const match = RESULT_PATH.exec(request.url.pathname);
            const job = jobAtRoot(match?.[1], match?.[2]);
            if (job === undefined)
                return notFound();
            const spec = QUEUE_MODELS[job.model];
            if (spec !== undefined) {
                const path = spec.kind === "mesh" ? `/mesh/${job.requestId}.glb` : `/image/${job.requestId}.png`;
                outputs.add(path);
                const host = job.model === "fal-ai/trellis-2" ? "v3b.fal.media" : "v3.fal.media";
                const file = { url: `https://${host}${path}` };
                return json({ [spec.output]: spec.output === "images" ? [file] : file });
            }
            if (options.omitVideo)
                return json({});
            const path = `/video/${job.requestId}.mp4`;
            outputs.add(path);
            return json({ video: { url: `https://${FAL_OUTPUT_HOST}${path}`, content_type: "video/mp4" } });
        },
    };
    const cancelVideo: WireRoute = {
        id: "video.cancel",
        method: "PUT",
        host: "queue.fal.run",
        path: CANCEL_PATH,
        handle(request) {
            const denied = refused(request);
            if (denied)
                return denied;
            const match = CANCEL_PATH.exec(request.url.pathname);
            const job = jobs.find((candidate) => candidate.requestId === match?.[2] && candidate.model === match?.[1]);
            if (job === undefined)
                return notFound();
            job.cancelled = true;
            return new Response(null, { status: 200 });
        },
    };
    const imageOutput: WireRoute = {
        id: "image.output",
        method: "GET",
        host: FAL_OUTPUT_HOST,
        path: IMAGE_PATH,
        handle: (request) => output(request.url.pathname, "image/png", imageSizes.get(request.url.pathname)),
    };
    const videoOutput: WireRoute = {
        id: "video.output",
        method: "GET",
        host: FAL_OUTPUT_HOST,
        path: VIDEO_PATH,
        handle: (request) => output(request.url.pathname, "video/mp4"),
    };
    const queueOutputs: WireRoute[] = ["v3.fal.media", "v3b.fal.media"].flatMap((host) => [
        { id: `queue.image.${host}`, method: "GET", host, path: IMAGE_PATH, handle: (request: FakeRequest) => output(request.url.pathname, "image/png", { width: 1, height: 1 }) },
        {
            id: `queue.mesh.${host}`, method: "GET", host, path: MESH_PATH, handle: (request: FakeRequest) => outputs.has(request.url.pathname)
                ? new Response(new Uint8Array(glb()), { status: 200, headers: { "content-type": "model/gltf-binary" } })
                : notFound()
        },
    ]);
    const wire = createWireFake([generateImage, submitVideo, submitQueue, pollStatus, fetchResult, cancelVideo, imageOutput, videoOutput, ...queueOutputs]);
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
function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
function invalid(detail: string): Response {
    return json({ detail }, 422);
}
function notFound(): Response {
    return json({ detail: "Not Found" }, 404);
}
function objectOf(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
function imageSize(value: unknown): {
    width: number;
    height: number;
} | undefined {
    if (value === undefined)
        return { width: 1024, height: 1024 };
    if (typeof value === "string")
        return Object.hasOwn(IMAGE_PRESETS, value) ? IMAGE_PRESETS[value] : undefined;
    const shape = objectOf(value);
    const width = shape?.["width"];
    const height = shape?.["height"];
    if (typeof width === "number" && typeof height === "number" && Number.isSafeInteger(width) && Number.isSafeInteger(height)) {
        return { width, height };
    }
    return undefined;
}
function rootOf(model: string): string {
    return model.split("/").slice(0, 2).join("/");
}
function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function glb(): Uint8Array {
    const json = encoder.encode('{\"asset\":{\"version\":\"2.0\"}}');
    const size = Math.ceil(json.length / 4) * 4;
    const bytes = new Uint8Array(20 + size);
    bytes.set([0x67, 0x6c, 0x54, 0x46], 0);
    const view = new DataView(bytes.buffer);
    view.setUint32(4, 2, true);
    view.setUint32(8, bytes.length, true);
    view.setUint32(12, size, true);
    view.setUint32(16, 0x4e4f534a, true);
    bytes.fill(0x20, 20);
    bytes.set(json, 20);
    return bytes;
}
