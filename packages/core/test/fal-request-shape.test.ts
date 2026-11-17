import { describe, expect, test } from "bun:test";
import { FAL_QUEUE_MODELS, FAL_STILL_MODELS, falQueueModelShape, falRequestShape, type FalRequestShapeDraft } from "../src/fal-request-shape.ts";

const still = { operationClass: "shot-still", width: 1024, height: 576, startFrame: null } as const;
const image = { kind: "image", width: 1024, height: 576 } as const;
const edit = { kind: "image_edit", area: null } as const;
const mesh = { kind: "mesh", images: ["image"], textured: true } as const;

describe("fal request shape", () => {
  test("all stored still ids and aliases accept shot stills and both study classes", () => {
    expect(FAL_STILL_MODELS["flux-schnell"]).toBe("fal-ai/flux/schnell");
    expect(FAL_STILL_MODELS["flux-dev"]).toBe("fal-ai/flux/dev");
    for (const model of Object.keys(FAL_STILL_MODELS)) {
      expect(falRequestShape({ model, operationClass: "shot-still" }, still)).toEqual({ usable: true, kind: "image" });
      for (const operationClass of ["shot-still", "poc-study", "board-study"]) {
        expect(falRequestShape({ model, operationClass }, image)).toEqual({ usable: true, kind: "image" });
      }
    }
  });

  test("still eligibility rejects an unknown model, invalid size, start frame and wrong class", () => {
    const model = "fal-ai/flux/dev";
    expect(falRequestShape({ model: "unknown", operationClass: "shot-still" }, still)).toEqual({ usable: false, reason: "stillModel" });
    expect(falRequestShape({ model: "toString", operationClass: "shot-still" }, still)).toEqual({ usable: false, reason: "stillModel" });
    for (const [width, height] of [[0, 1], [1, -1], [1.5, 1], [1, Number.NaN]]) {
      expect(falRequestShape({ model, operationClass: "shot-still" }, { ...still, width: width!, height: height! })).toEqual({ usable: false, reason: "resolution" });
    }
    expect(falRequestShape({ model, operationClass: "shot-still" }, { ...still, startFrame: { digest: "still" } })).toEqual({ usable: false, reason: "startFrame" });
    expect(falRequestShape({ model, operationClass: "shot-video" }, { ...still, operationClass: "shot-video" })).toEqual({ usable: false, reason: "operationClass" });
    expect(falRequestShape({ model, operationClass: "shot-video" }, image)).toEqual({ usable: false, reason: "operationClass" });
    expect(falRequestShape({ model, operationClass: "shot-still" }, { ...image, width: 0 })).toEqual({ usable: false, reason: "resolution" });
    expect(falRequestShape({ model: "unknown", operationClass: "shot-still" }, image)).toEqual({ usable: false, reason: "stillModel" });
    expect(falRequestShape({ model, operationClass: "shot-still" }, { kind: "video_edit" })).toEqual({ usable: false, reason: "requestKind" });
    expect(falRequestShape({ model, operationClass: "board-study" }, { ...still, operationClass: "shot-still" })).toEqual({ usable: false, reason: "operationClass" });
  });

  test("the candidate offer selects the model, not stale provider or model fields in the draft", () => {
    const stale = { ...image, provider: "atlasCloud", model: "unrouted" };
    expect(falRequestShape({ model: "fal-ai/flux/dev", operationClass: "poc-study" }, stale)).toEqual({ usable: true, kind: "image" });
    const misleading = { ...image, provider: "fal", model: "fal-ai/flux/dev" };
    expect(falRequestShape({ model: "unrouted", operationClass: "poc-study" }, misleading)).toEqual({ usable: false, reason: "stillModel" });
    const staleEdit = { ...edit, model: "unrouted" };
    expect(falRequestShape({ model: "fal-ai/nano-banana/edit", operationClass: "still-edit" }, staleEdit)).toEqual({ usable: true, kind: "image_edit", shape: FAL_QUEUE_MODELS["fal-ai/nano-banana/edit"] });
  });

  test("the five queue rows carry the documented input and output fields", () => {
    const cases = [
      ["fal-ai/flux-pro/kontext", "image_edit", "image_url", "images"],
      ["fal-ai/nano-banana/edit", "image_edit", "image_urls", "images"],
      ["fal-ai/trellis", "mesh", "image_url", "model_mesh"],
      ["fal-ai/trellis-2", "mesh", "image_url", "model_glb"],
      ["fal-ai/hunyuan3d/v2", "mesh", "input_image_url", "model_mesh"],
    ] as const;
    for (const [model, kind, field, output] of cases) {
      const shape = falQueueModelShape(model);
      if (shape === null) throw new Error(`missing fal queue shape for ${model}`);
      expect(shape?.kind).toBe(kind);
      expect(shape?.image).toBe(field);
      expect(shape?.output).toBe(output);
      const result = falRequestShape({ model, operationClass: kind === "mesh" ? "model-3d" : "still-edit" }, kind === "mesh" ? mesh : edit);
      expect(result).toEqual({ usable: true, kind, shape });
    }
    expect(falQueueModelShape("toString")).toBeNull();
  });

  test("queue eligibility rejects mismatched models, edit regions, image counts and unsupported untextured meshes", () => {
    expect(falRequestShape({ model: "unknown", operationClass: "still-edit" }, edit)).toEqual({ usable: false, reason: "queueModel" });
    expect(falRequestShape({ model: "fal-ai/trellis", operationClass: "still-edit" }, edit)).toEqual({ usable: false, reason: "modelKind" });
    expect(falRequestShape({ model: "fal-ai/flux-pro/kontext", operationClass: "model-3d" }, mesh)).toEqual({ usable: false, reason: "modelKind" });
    expect(falRequestShape({ model: "fal-ai/flux-pro/kontext", operationClass: "still-edit" }, { ...edit, area: { x: 0 } })).toEqual({ usable: false, reason: "editArea" });
    for (const images of [[], ["one", "two"]]) {
      expect(falRequestShape({ model: "fal-ai/trellis", operationClass: "model-3d" }, { ...mesh, images })).toEqual({ usable: false, reason: "singleImage" });
    }
    for (const model of ["fal-ai/trellis", "fal-ai/trellis-2"]) {
      expect(falRequestShape({ model, operationClass: "model-3d" }, { ...mesh, textured: false })).toEqual({ usable: false, reason: "untextured" });
    }
    expect(falRequestShape({ model: "fal-ai/hunyuan3d/v2", operationClass: "model-3d" }, { ...mesh, textured: false }).usable).toBe(true);
    expect(falRequestShape({ model: "fal-ai/flux-pro/kontext", operationClass: "model-3d" }, edit)).toEqual({ usable: false, reason: "operationClass" });
  });

  test("unsupported media kinds are excluded rather than assigned a fal shape", () => {
    const drafts: readonly FalRequestShapeDraft[] = [{ kind: "video_edit" }, { kind: "speech" }, { kind: "sound_effect" }, { kind: "lip_sync" }, { kind: "music" }];
    for (const draft of drafts) {
      expect(falRequestShape({ model: "fal-ai/flux/dev" }, draft)).toEqual({ usable: false, reason: "requestKind" });
    }
  });
});
