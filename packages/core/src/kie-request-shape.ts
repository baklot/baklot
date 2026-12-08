/** Vendor API: https://docs.kie.ai/. The 240 second music cap is engine policy. */
import { studioShotExtraField } from "./studio-generation-fields.ts";
export type KieRequestShapeDraft = {
    readonly kind?: string;
    readonly operationClass?: string;
    readonly area?: unknown;
    readonly base?: {
        readonly durationSeconds: number | null;
    };
    readonly audio?: {
        readonly durationSeconds: number | null;
    };
    readonly durationSeconds?: number | null;
    readonly startFrame?: unknown;
    readonly frames?: number | null;
    readonly fps?: number | null;
    readonly aspect?: string;
    readonly prompt?: string;
    readonly steering?: readonly string[];
};
export type KieShapeRefusal = "operationClass" | "requestKind" | "extraFields" | "videoInput" | "editArea" | "durationSeconds" | "lipSyncModel" | "musicModel" | "startFrame" | "aspectRatio" | "promptChars";
export type KieRequestShapeResult = {
    readonly usable: true;
    readonly kind: "shot_video";
    readonly inputField: "image_urls";
} | {
    readonly usable: true;
    readonly kind: "video_edit";
    readonly inputField: "video_url" | "video_list";
} | {
    readonly usable: true;
    readonly kind: "lip_sync";
    readonly mode: "lite";
} | {
    readonly usable: true;
    readonly kind: "music";
    readonly musicModel: "V6" | "V6_MINI" | "V6_WILD";
} | {
    readonly usable: false;
    readonly reason: KieShapeRefusal;
};
export const KIE_SHOT_VIDEO_MODEL = "kling-3.0/video";
export const KIE_REQUEST_SHAPES = {
    [KIE_SHOT_VIDEO_MODEL]: { kind: "shot_video", operationClasses: ["shot-video"], inputField: "image_urls", minSeconds: 3, maxSeconds: 15, aspectRatios: ["16:9", "9:16", "1:1"], maxPromptChars: 2500 },
    "happyhorse/video-edit": { kind: "video_edit", operationClasses: ["shot-edit"], inputField: "video_url", minSeconds: 3, maxSeconds: 60 },
    "wan/2-7-videoedit": { kind: "video_edit", operationClasses: ["shot-edit"], inputField: "video_url", minSeconds: 2, maxSeconds: 10 },
    "google/gemini-omni-flash-1-2": { kind: "video_edit", operationClasses: ["shot-edit"], inputField: "video_list", minSeconds: 0, maxSeconds: 15 },
    "volcengine/video-to-video-lip-sync": { kind: "lip_sync", operationClasses: ["lip-sync"], mode: "lite", minSecondsExclusive: 1, maxSeconds: 240 },
    "suno/v6": { kind: "music", operationClasses: ["temp-score", "score"], musicModel: "V6", minSeconds: 10, maxSeconds: 240 },
    "suno/v6_mini": { kind: "music", operationClasses: ["temp-score", "score"], musicModel: "V6_MINI", minSeconds: 10, maxSeconds: 240 },
    "suno/v6_wild": { kind: "music", operationClasses: ["temp-score", "score"], musicModel: "V6_WILD", minSeconds: 10, maxSeconds: 240 },
} as const;
export function kieRequestShape(offer: {
    readonly model: string;
    readonly operationClass?: string;
}, draft: KieRequestShapeDraft): KieRequestShapeResult {
    if (offer.operationClass !== undefined && draft.operationClass !== undefined && offer.operationClass !== draft.operationClass)
        return { usable: false, reason: "operationClass" };
    const operationClass = draft.operationClass ?? offer.operationClass;
    const shape = Object.hasOwn(KIE_REQUEST_SHAPES, offer.model) ? KIE_REQUEST_SHAPES[offer.model as keyof typeof KIE_REQUEST_SHAPES] : undefined;
    if (draft.kind === undefined) {
        if (operationClass !== "shot-video")
            return { usable: false, reason: "operationClass" };
        if (studioShotExtraField(draft) !== null)
            return { usable: false, reason: "extraFields" };
        if (!shape || shape.kind !== "shot_video")
            return { usable: false, reason: "videoInput" };
        if (draft.startFrame === null || draft.startFrame === undefined)
            return { usable: false, reason: "startFrame" };
        if (draft.frames == null || draft.fps == null)
            return { usable: false, reason: "durationSeconds" };
        const duration = draft.frames / Math.max(1, draft.fps);
        if (!Number.isInteger(duration) || duration < shape.minSeconds || duration > shape.maxSeconds)
            return { usable: false, reason: "durationSeconds" };
        if (draft.aspect === undefined || !(shape.aspectRatios as readonly string[]).includes(draft.aspect))
            return { usable: false, reason: "aspectRatio" };
        if (typeof draft.prompt !== "string" || (draft.steering !== undefined && !Array.isArray(draft.steering)))
            return { usable: false, reason: "promptChars" };
        const promptLength = (draft.steering ?? []).reduce((length, text) => length + "\nChange: ".length + text.length, draft.prompt.length);
        if (promptLength > shape.maxPromptChars)
            return { usable: false, reason: "promptChars" };
        return { usable: true, kind: "shot_video", inputField: shape.inputField };
    }
    if (draft.kind !== "video_edit" && draft.kind !== "lip_sync" && draft.kind !== "music")
        return { usable: false, reason: "requestKind" };
    const correctClass = draft.kind === "video_edit" ? operationClass === "shot-edit"
        : draft.kind === "lip_sync" ? operationClass === "lip-sync"
            : operationClass === "temp-score" || operationClass === "score";
    if (operationClass !== undefined && !correctClass)
        return { usable: false, reason: "operationClass" };
    if (draft.kind === "video_edit") {
        if (!shape || shape.kind !== "video_edit")
            return { usable: false, reason: "videoInput" };
        if (draft.area !== null)
            return { usable: false, reason: "editArea" };
        const duration = draft.base?.durationSeconds;
        if (duration === undefined || (duration !== null && (duration < shape.minSeconds || duration > shape.maxSeconds)))
            return { usable: false, reason: "durationSeconds" };
        return { usable: true, kind: "video_edit", inputField: shape.inputField };
    }
    if (draft.kind === "lip_sync") {
        if (!shape || shape.kind !== "lip_sync")
            return { usable: false, reason: "lipSyncModel" };
        const duration = draft.audio?.durationSeconds;
        if (duration === undefined || (duration !== null && (duration <= shape.minSecondsExclusive || duration > shape.maxSeconds)))
            return { usable: false, reason: "durationSeconds" };
        return { usable: true, kind: "lip_sync", mode: shape.mode };
    }
    if (!shape || shape.kind !== "music")
        return { usable: false, reason: "musicModel" };
    const duration = draft.durationSeconds;
    if (duration == null || !Number.isFinite(duration) || duration < shape.minSeconds || duration > shape.maxSeconds)
        return { usable: false, reason: "durationSeconds" };
    return { usable: true, kind: "music", musicModel: shape.musicModel };
}
