/** Vendor API: https://docs.atlascloud.ai/. */
import { studioShotExtraField } from "./studio-generation-fields.ts";
export type AtlasInputField = "image" | "images" | "reference_images" | "image_urls" | "video" | "video_clips";
export type AtlasMeshProfile = "standard" | "hi3d" | "meshy_single" | "hunyuan_rapid";
export type AtlasRequestShapeDraft = ({
    readonly operationClass?: string;
} & ({
    readonly kind: "image";
    readonly width: number;
    readonly height: number;
} | {
    readonly kind: "image_edit";
    readonly area: unknown;
} | {
    readonly kind: "video_edit";
    readonly area: unknown;
    readonly base: {
        readonly durationSeconds: number | null;
    };
} | {
    readonly kind: "mesh";
    readonly images: readonly unknown[];
    readonly textured: boolean;
} | {
    readonly kind: "speech";
    readonly voice: {
        readonly provider: string;
    };
    readonly settings: unknown;
} | {
    readonly kind: "music";
    readonly brief: string;
    readonly durationSeconds: number;
    readonly instrumental: boolean;
} | {
    readonly kind: "sound_effect";
} | {
    readonly kind: "lip_sync";
})) | {
    readonly operationClass: string;
    readonly width: number;
    readonly height: number;
    readonly aspect: string;
    readonly fps: number | null;
    readonly frames: number | null;
    readonly startFrame: unknown;
    readonly seed: unknown;
    readonly prompt: string;
    readonly steering: readonly string[];
};
export type AtlasShapeRefusal = "stillModel" | "resolution" | "aspect" | "startFrame" | "seed" | "promptLength" | "videoModel" | "operationClass" | "unsupported" | "extraFields" | "editArea" | "submitRoute" | "editInput" | "videoInput" | "durationSeconds" | "maxImages" | "singleImage" | "untextured" | "meshModel" | "voiceModel" | "voiceSettings" | "voiceSettingsUnsupported" | "musicModel" | "musicStyle" | "instrumental";
export type AtlasRequestShapeResult = {
    readonly usable: true;
    readonly inputField?: AtlasInputField;
    readonly meshProfile?: AtlasMeshProfile;
    readonly stillAspect?: string;
    readonly speechSettings?: {
        readonly stability: number;
        readonly normalization: string;
    };
} | {
    readonly usable: false;
    readonly reason: AtlasShapeRefusal;
};
export const ATLAS_FLUX3_ASPECTS: readonly string[] = ["21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4", "1:1", "4:5", "3:4", "5:7", "2:3", "9:16", "1:2"];
const FLUX3_RATIOS = ATLAS_FLUX3_ASPECTS.map((aspect) => {
    const [width, height] = aspect.split(":").map(Number);
    return { aspect, width: width!, height: height! };
});
const ALLOWED_CLASSES: Readonly<Record<"image_edit" | "video_edit" | "mesh" | "speech" | "music", readonly string[]>> = {
    image_edit: ["still-edit"], video_edit: ["shot-edit"], mesh: ["model-3d"], speech: ["scratch-narration", "final-voice"], music: ["temp-score", "score"],
};
type EditShape = {
    readonly kind: "image_edit" | "video_edit";
    readonly field: AtlasInputField | "unavailable";
};
const EDIT_MODELS: Readonly<Record<string, EditShape>> = {
    "alibaba/happyhorse-1.0/video-edit": { kind: "video_edit", field: "video" },
    "alibaba/wan-2.5/image-edit": { kind: "image_edit", field: "images" },
    "alibaba/wan-2.6/image-edit": { kind: "image_edit", field: "images" },
    "alibaba/wan-2.7-pro/image-edit": { kind: "image_edit", field: "images" },
    "alibaba/wan-2.7/image-edit": { kind: "image_edit", field: "images" },
    "alibaba/wan-2.7/video-edit": { kind: "video_edit", field: "video" },
    "atlascloud/qwen-image/edit": { kind: "image_edit", field: "image" },
    "black-forest-labs/flux-2-flex/edit": { kind: "image_edit", field: "images" },
    "black-forest-labs/flux-2-pro/edit": { kind: "image_edit", field: "images" },
    "black-forest-labs/flux-3/edit": { kind: "image_edit", field: "reference_images" },
    "black-forest-labs/flux-kontext-dev": { kind: "image_edit", field: "image" },
    "black-forest-labs/flux-kontext-dev-lora": { kind: "image_edit", field: "image" },
    "bytedance/seedream-v4.5/edit": { kind: "image_edit", field: "unavailable" },
    "bytedance/seedream-v4.5/edit-sequential": { kind: "image_edit", field: "unavailable" },
    "bytedance/seedream-v4.7/edit": { kind: "image_edit", field: "unavailable" },
    "bytedance/seedream-v4.7/edit-sequential": { kind: "image_edit", field: "unavailable" },
    "bytedance/seedream-v4/edit": { kind: "image_edit", field: "images" },
    "bytedance/seedream-v4/edit-sequential": { kind: "image_edit", field: "images" },
    "bytedance/seedream-v5.0-flash/edit": { kind: "image_edit", field: "images" },
    "bytedance/seedream-v5.0-lite/edit": { kind: "image_edit", field: "unavailable" },
    "bytedance/seedream-v5.0-lite/edit-sequential": { kind: "image_edit", field: "unavailable" },
    "bytedance/seedream-v5.0-pro/edit": { kind: "image_edit", field: "images" },
    "bytedance/seedream-v5.5/edit": { kind: "image_edit", field: "reference_images" },
    "google/gemini-omni-1.1-flash/video-edit": { kind: "video_edit", field: "video" },
    "google/gemini-omni-1.2-flash/video-edit": { kind: "video_edit", field: "video" },
    "google/gemini-omni-flash/reference-to-video-developer": { kind: "video_edit", field: "video_clips" },
    "google/gemini-omni-flash/video-edit": { kind: "video_edit", field: "video" },
    "google/nano-banana-2-lite/edit": { kind: "image_edit", field: "images" },
    "google/nano-banana-2-lite/edit-developer": { kind: "image_edit", field: "images" },
    "google/nano-banana-2.1-developer/edit": { kind: "image_edit", field: "reference_images" },
    "google/nano-banana-2.1/edit": { kind: "image_edit", field: "reference_images" },
    "google/nano-banana-2/edit": { kind: "image_edit", field: "images" },
    "google/nano-banana-2/edit-developer": { kind: "image_edit", field: "images" },
    "google/nano-banana-pro/edit": { kind: "image_edit", field: "images" },
    "google/nano-banana-pro/edit-developer": { kind: "image_edit", field: "images" },
    "google/nano-banana-pro/edit-ultra": { kind: "image_edit", field: "images" },
    "google/nano-banana/edit": { kind: "image_edit", field: "images" },
    "google/nano-banana/edit-developer": { kind: "image_edit", field: "images" },
    "kwaivgi/kling-v4.0-flash/video-edit": { kind: "video_edit", field: "video" },
    "kwaivgi/kling-v4.0/video-edit": { kind: "video_edit", field: "video" },
    "kwaivgi/kling-video-o3-pro/video-edit": { kind: "video_edit", field: "video" },
    "kwaivgi/kling-video-o3-std/video-edit": { kind: "video_edit", field: "video" },
    "luma/ray-3.2/video-to-video": { kind: "video_edit", field: "video" },
    "luma/uni-1-max/edit": { kind: "image_edit", field: "image" },
    "luma/uni-1/edit": { kind: "image_edit", field: "image" },
    "microsoft/mai-image-2.5-flash/edit": { kind: "image_edit", field: "image" },
    "microsoft/mai-image-2.5-pro/edit": { kind: "image_edit", field: "image" },
    "microsoft/mai-image-2.5/edit": { kind: "image_edit", field: "image" },
    "microsoft/mai-image-2.6-flash/edit": { kind: "image_edit", field: "reference_images" },
    "microsoft/mai-image-2.6/edit": { kind: "image_edit", field: "reference_images" },
    "minimax/h3-image-highspeed/edit": { kind: "image_edit", field: "reference_images" },
    "minimax/h3-image/edit": { kind: "image_edit", field: "reference_images" },
    "openai/gpt-image-1-mini/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-1.5/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2-developer/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2.5-flare-developer/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2.5-flare/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2.5-sunburst-developer/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2.5-sunburst/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2.6-flare/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2.6-sunburst/edit": { kind: "image_edit", field: "images" },
    "openai/gpt-image-2/edit": { kind: "image_edit", field: "images" },
    "qwen/qwen-image-2.0-pro/edit": { kind: "image_edit", field: "images" },
    "qwen/qwen-image-2.0/edit": { kind: "image_edit", field: "images" },
    "tencent/vega-image-1.0-flash/edit": { kind: "image_edit", field: "image" },
    "tencent/vega-image-1.0-lite/edit": { kind: "image_edit", field: "image" },
    "tencent/vega-image-1.0-pro/edit": { kind: "image_edit", field: "image" },
    "tencent/vega-image-1.5-pro/edit": { kind: "image_edit", field: "image" },
    "xai/grok-imagine-image-2.0-developer/edit": { kind: "image_edit", field: "image_urls" },
    "xai/grok-imagine-image-2.0/edit": { kind: "image_edit", field: "image_urls" },
    "xai/grok-imagine-image-quality/edit": { kind: "image_edit", field: "image_urls" },
    "xai/grok-imagine-image/edit": { kind: "image_edit", field: "image_urls" },
};
type MeshShape = {
    readonly profile: AtlasMeshProfile;
    readonly maxImages: 1 | 4;
    readonly untextured: boolean;
};
const MESH_MODELS: Readonly<Record<string, MeshShape>> = {
    "bytedance/seed3d-v2.0/image-to-3d": { profile: "standard", maxImages: 1, untextured: false },
    "hi3d/v2.1-fast/image-to-3d": { profile: "hi3d", maxImages: 4, untextured: true },
    "hi3d/v2.1-pro/image-to-3d": { profile: "hi3d", maxImages: 4, untextured: true },
    "hi3d/v3.0-master/image-to-3d": { profile: "hi3d", maxImages: 4, untextured: true },
    "hi3d/v3.0-quality/image-to-3d": { profile: "standard", maxImages: 4, untextured: true },
    "meshy-v7/image-to-3d": { profile: "meshy_single", maxImages: 1, untextured: true },
    "meshy-v7/multi-image-to-3d": { profile: "standard", maxImages: 4, untextured: true },
    "tencent/hunyuan3d-pro/image-to-3d": { profile: "standard", maxImages: 1, untextured: true },
    "tencent/hunyuan3d-rapid/image-to-3d": { profile: "hunyuan_rapid", maxImages: 1, untextured: false },
    "tripo-h3.1/image-to-3d": { profile: "standard", maxImages: 1, untextured: true },
};
function atlasStillShape(model: string, width: number, height: number): AtlasRequestShapeResult {
    if (model !== "atlas:black-forest-labs/flux-dev" && model !== "atlas:black-forest-labs/flux-3/text-to-image")
        return { usable: false, reason: "stillModel" };
    if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1)
        return { usable: false, reason: "resolution" };
    if (model === "atlas:black-forest-labs/flux-3/text-to-image") {
        const ratio = FLUX3_RATIOS.find((candidate) => width * candidate.height === height * candidate.width);
        return ratio ? { usable: true, stillAspect: ratio.aspect } : { usable: false, reason: "aspect" };
    }
    return { usable: true };
}
export function atlasRequestShape(offer: {
    readonly model: string;
    readonly operationClass?: string;
}, draft: AtlasRequestShapeDraft): AtlasRequestShapeResult {
    const model = offer.model.startsWith("atlas:") ? offer.model.slice(6) : offer.model;
    if (offer.operationClass !== undefined && draft.operationClass !== undefined && offer.operationClass !== draft.operationClass)
        return { usable: false, reason: "operationClass" };
    const operationClass = offer.operationClass ?? draft.operationClass;
    if (!("kind" in draft)) {
        if (operationClass === "shot-still") {
            if (draft.startFrame !== null)
                return { usable: false, reason: "startFrame" };
            return atlasStillShape(offer.model, draft.width, draft.height);
        }
        if (operationClass !== "shot-video")
            return { usable: false, reason: "operationClass" };
        if (studioShotExtraField(draft) !== null)
            return { usable: false, reason: "extraFields" };
        if (offer.model !== "kwaivgi/kling-v3.0-pro/image-to-video")
            return { usable: false, reason: "videoModel" };
        if (draft.startFrame === null)
            return { usable: false, reason: "startFrame" };
        if (draft.seed !== null)
            return { usable: false, reason: "seed" };
        if (draft.frames === null || draft.fps === null || !Number.isInteger(draft.frames / draft.fps) || draft.frames / draft.fps < 3 || draft.frames / draft.fps > 15)
            return { usable: false, reason: "durationSeconds" };
        if ((draft.aspect !== "16:9" && draft.aspect !== "9:16" && draft.aspect !== "1:1") || (draft.aspect === "16:9" && draft.width * 9 !== draft.height * 16) || (draft.aspect === "9:16" && draft.width * 16 !== draft.height * 9) || (draft.aspect === "1:1" && draft.width !== draft.height))
            return { usable: false, reason: "aspect" };
        const promptLength = draft.prompt.length + draft.steering.reduce((sum, reason) => sum + 9 + reason.length, 0);
        if (promptLength > 2500)
            return { usable: false, reason: "promptLength" };
        return { usable: true };
    }
    if (draft.kind === "image") {
        if (operationClass !== undefined && operationClass !== "shot-still" && operationClass !== "poc-study" && operationClass !== "board-study")
            return { usable: false, reason: "operationClass" };
        return atlasStillShape(offer.model, draft.width, draft.height);
    }
    if (draft.kind === "sound_effect" || draft.kind === "lip_sync")
        return { usable: false, reason: "unsupported" };
    if (!Object.hasOwn(ALLOWED_CLASSES, draft.kind))
        return { usable: false, reason: "unsupported" };
    if (operationClass !== undefined && !ALLOWED_CLASSES[draft.kind].includes(operationClass))
        return { usable: false, reason: "operationClass" };
    if (draft.kind === "image_edit" || draft.kind === "video_edit") {
        if (draft.area !== null)
            return { usable: false, reason: "editArea" };
        const shape = Object.hasOwn(EDIT_MODELS, model) ? EDIT_MODELS[model] : undefined;
        if (!shape || shape.kind !== draft.kind)
            return { usable: false, reason: draft.kind === "image_edit" ? "editInput" : "videoInput" };
        if (shape.field === "unavailable")
            return { usable: false, reason: "submitRoute" };
        if (draft.kind === "video_edit" && shape.field === "video_clips") {
            const duration = draft.base.durationSeconds;
            if (duration === null || !Number.isInteger(duration) || duration < 1 || duration > 10)
                return { usable: false, reason: "durationSeconds" };
        }
        return { usable: true, inputField: shape.field };
    }
    if (draft.kind === "mesh") {
        if (draft.images.length < 1 || draft.images.length > 4)
            return { usable: false, reason: "maxImages" };
        const shape = Object.hasOwn(MESH_MODELS, model) ? MESH_MODELS[model] : undefined;
        if (!shape)
            return { usable: false, reason: "meshModel" };
        if (draft.images.length > shape.maxImages)
            return { usable: false, reason: "singleImage" };
        if (!draft.textured && !shape.untextured)
            return { usable: false, reason: "untextured" };
        return { usable: true, meshProfile: shape.profile };
    }
    if (draft.kind === "speech") {
        if (model !== "elevenlabs/v3/text-to-speech" || draft.voice.provider !== "atlasCloud")
            return { usable: false, reason: "voiceModel" };
        const settings = draft.settings;
        if (settings !== null && (typeof settings !== "object" || Array.isArray(settings)))
            return { usable: false, reason: "voiceSettings" };
        const values = (settings ?? {}) as Record<string, unknown>;
        if (Object.keys(values).some((key) => key !== "stability" && key !== "apply_text_normalization"))
            return { usable: false, reason: "voiceSettingsUnsupported" };
        const stability = values["stability"] ?? 0.5;
        const normalization = values["apply_text_normalization"] ?? "auto";
        if (typeof stability !== "number" || !Number.isFinite(stability) || stability < 0 || stability > 1 || typeof normalization !== "string" || !["auto", "on", "off"].includes(normalization))
            return { usable: false, reason: "voiceSettings" };
        return { usable: true, speechSettings: { stability, normalization } };
    }
    if (model !== "suno/chirp-v6")
        return { usable: false, reason: "musicModel" };
    if (!Number.isInteger(draft.durationSeconds) || draft.durationSeconds < 10 || draft.durationSeconds > 360)
        return { usable: false, reason: "durationSeconds" };
    if (Array.from(draft.brief).length > 500)
        return { usable: false, reason: "musicStyle" };
    if (!draft.instrumental)
        return { usable: false, reason: "instrumental" };
    return { usable: true };
}
