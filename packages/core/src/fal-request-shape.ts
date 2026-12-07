/** Vendor API: https://fal.ai/docs. */
export type FalRequestShapeDraft = ({
    readonly operationClass?: string;
} & ({
    readonly kind: "image";
    readonly width: number;
    readonly height: number;
} | {
    readonly kind: "image_edit";
    readonly area: unknown;
} | {
    readonly kind: "mesh";
    readonly images: readonly unknown[];
    readonly textured: boolean;
} | {
    readonly kind: "video_edit";
} | {
    readonly kind: "speech";
} | {
    readonly kind: "sound_effect";
} | {
    readonly kind: "lip_sync";
} | {
    readonly kind: "music";
})) | {
    readonly operationClass: string;
    readonly width: number;
    readonly height: number;
    readonly startFrame: unknown;
};
export type FalShapeRefusal = "operationClass" | "requestKind" | "stillModel" | "resolution" | "startFrame" | "queueModel" | "modelKind" | "editArea" | "singleImage" | "untextured";
export type FalQueueModelShape = {
    readonly kind: "image_edit";
    readonly image: "image_url" | "image_urls";
    readonly output: "images";
} | {
    readonly kind: "mesh";
    readonly image: "image_url" | "input_image_url";
    readonly output: "model_mesh" | "model_glb";
    readonly untextured: boolean;
    readonly resolution?: 1024;
    readonly texturedField?: true;
};
export type FalRequestShapeResult = {
    readonly usable: true;
    readonly kind: "image";
} | {
    readonly usable: true;
    readonly kind: "image_edit" | "mesh";
    readonly shape: FalQueueModelShape;
} | {
    readonly usable: false;
    readonly reason: FalShapeRefusal;
};
export const FAL_STILL_MODELS = {
    "fal-ai/flux/schnell": "fal-ai/flux/schnell",
    "fal-ai/flux/dev": "fal-ai/flux/dev",
    "flux-schnell": "fal-ai/flux/schnell",
    "flux-dev": "fal-ai/flux/dev",
} as const;
export const FAL_QUEUE_MODELS = {
    "fal-ai/flux-pro/kontext": { kind: "image_edit", image: "image_url", output: "images" },
    "fal-ai/nano-banana/edit": { kind: "image_edit", image: "image_urls", output: "images" },
    "fal-ai/trellis": { kind: "mesh", image: "image_url", output: "model_mesh", untextured: false },
    "fal-ai/trellis-2": { kind: "mesh", image: "image_url", output: "model_glb", untextured: false, resolution: 1024 },
    "fal-ai/hunyuan3d/v2": { kind: "mesh", image: "input_image_url", output: "model_mesh", untextured: true, texturedField: true },
} as const satisfies Readonly<Record<string, FalQueueModelShape>>;
export function falQueueModelShape(model: string): FalQueueModelShape | null {
    return Object.hasOwn(FAL_QUEUE_MODELS, model) ? FAL_QUEUE_MODELS[model as keyof typeof FAL_QUEUE_MODELS] : null;
}
export function falRequestShape(offer: {
    readonly model: string;
    readonly operationClass?: string;
}, draft: FalRequestShapeDraft): FalRequestShapeResult {
    if (offer.operationClass !== undefined && draft.operationClass !== undefined && offer.operationClass !== draft.operationClass)
        return { usable: false, reason: "operationClass" };
    const operationClass = offer.operationClass ?? draft.operationClass;
    if (!("kind" in draft)) {
        if (operationClass !== "shot-still")
            return { usable: false, reason: "operationClass" };
        if (draft.startFrame !== null)
            return { usable: false, reason: "startFrame" };
        if (!Object.hasOwn(FAL_STILL_MODELS, offer.model))
            return { usable: false, reason: "stillModel" };
        if (!Number.isInteger(draft.width) || draft.width < 1 || !Number.isInteger(draft.height) || draft.height < 1)
            return { usable: false, reason: "resolution" };
        return { usable: true, kind: "image" };
    }
    if (draft.kind === "image") {
        if (operationClass !== undefined && operationClass !== "shot-still" && operationClass !== "poc-study" && operationClass !== "board-study")
            return { usable: false, reason: "operationClass" };
        if (!Object.hasOwn(FAL_STILL_MODELS, offer.model))
            return { usable: false, reason: "stillModel" };
        if (!Number.isInteger(draft.width) || draft.width < 1 || !Number.isInteger(draft.height) || draft.height < 1)
            return { usable: false, reason: "resolution" };
        return { usable: true, kind: "image" };
    }
    if (draft.kind !== "image_edit" && draft.kind !== "mesh")
        return { usable: false, reason: "requestKind" };
    if (operationClass !== undefined && operationClass !== (draft.kind === "image_edit" ? "still-edit" : "model-3d"))
        return { usable: false, reason: "operationClass" };
    const shape = falQueueModelShape(offer.model);
    if (shape === null)
        return { usable: false, reason: "queueModel" };
    if (shape.kind !== draft.kind)
        return { usable: false, reason: "modelKind" };
    if (draft.kind === "image_edit") {
        if (draft.area !== null)
            return { usable: false, reason: "editArea" };
        return { usable: true, kind: "image_edit", shape };
    }
    if (draft.images.length !== 1)
        return { usable: false, reason: "singleImage" };
    if (!draft.textured && shape.kind === "mesh" && !shape.untextured)
        return { usable: false, reason: "untextured" };
    return { usable: true, kind: "mesh", shape };
}
