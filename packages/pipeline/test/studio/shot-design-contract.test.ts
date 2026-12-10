import { describe, expect, test } from "bun:test";
import shot from "../../../../contracts/studio/documents/shot-contract/valid-sample-ep01-in01.json";
import { validateShotContract } from "../../../core/src/studio/documents/shot-contract.ts";
import { compiledShotContract } from "../../src/hosted/studio/plan-compile.ts";
import { createStudioStillTransport } from "../../../cli/src/studio/still-transport.ts";
import { createFalWireFake } from "../../../providers/test/wire-fakes/fal.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { studioGenerationRequest } from "../../src/hosted/studio/admission.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioDigest, type StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { resolveStudioSelector } from "../../src/hosted/studio/graph.ts";
import { ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";

describe("shot design contract", () => {
  const design = { elements: [{ element: "camera", reason: "Keep the lantern framed during the move.", params: { size: "close" } }] };

  test("preserves the old compiled identity and excludes design-only edits", () => {
    const original = compiledShotContract(shot);
    const changed = compiledShotContract({ ...shot, design });
    expect(original).toHaveProperty("digest", "sha256:962fca82893e62695f0916ec3b53bd3e12fcd6081722067de7ffc0ae1307ad9c");
    expect(changed).toEqual(original);
    expect(compiledShotContract({ ...shot, prompt: "A lantern falls from the bench.", design })).not.toEqual(original);
  });

  test("rejects duplicated element identifiers and multiline or overlong reasons", () => {
    const withElements = (elements: unknown[]) => ({ ...shot, design: { elements } });
    expect(validateShotContract(withElements(design.elements)).valid).toBe(true);
    expect(validateShotContract(withElements([design.elements[0], { element: "camera", reason: "Another reason" }])).valid).toBe(false);
    expect(validateShotContract(withElements([{ element: "camera", reason: "line one\nline two" }])).valid).toBe(false);
    expect(validateShotContract(withElements([{ element: "camera", reason: "x".repeat(121) }])).valid).toBe(false);
  });

  test("camera and floor selections change the real fake-provider request in step with graph identity", async () => {
    const { db, release } = await seedWorld();
    const base = await loadStudioBindingState(db, ADDRESS, release);
    const original = base.artifacts.get("shot-contract/SH02");
    if (original === undefined || original.content === null || typeof original.content !== "object" || Array.isArray(original.content)) throw new Error("missing shot contract");
    const selection = (lensMm: number, destination: number, reason: string): StudioBindingState => {
      const content = { ...original.content as object, design: { elements: [
        { element: "camera", reason, params: { size: "close", angle: "eye", lensMm, move: { kind: "dolly", direction: "in", speed: "slow" } } },
        { element: "floor-plan", reason, params: { subjects: [{ id: "actor", label: "Actor", at: [0, 0], path: [{ atFrame: 24, to: [destination, 0] }] }], camera: { at: [0, -2] }, axis: null, crossesLine: false } },
      ] } };
      const artifacts = new Map(base.artifacts);
      artifacts.set(original.artifactId, { ...original, content, digest: studioDigest(content) });
      return { ...base, artifacts };
    };
    const fake = createFalWireFake({ apiKey: "test-key", imageBytes: (_path, width, height) => syntheticPng(width, height) });
    const transport = createStudioStillTransport({ fal: { apiKey: "test-key", fetch: fake.fetch } });
    const capture = async (state: StudioBindingState) => {
      const request = studioGenerationRequest({ state, shotId: "SH02", operationClass: "shot-still", model: { provider: "fal", model: "fal-ai/flux/dev" }, startFrame: null, steering: [] });
      const prepared = await transport.prepare(request);
      await transport.send(prepared);
      const sent = fake.requests.filter((entry) => entry.method === "POST").at(-1);
      if (sent === undefined || typeof sent.json !== "object" || sent.json === null || !("prompt" in sent.json)) throw new Error("fake provider received no prompt");
      return { request, sent };
    };
    const baseRequest = await capture(base);
    if (!base.plan.ok) throw new Error("fixture plan does not compile");
    expect(baseRequest.request.prompt).toBe(base.plan.plan.shots.find((item) => item.id === "SH02")!.prompt);
    const originalState = selection(50, 1, "Frame the actor.");
    const reasonOnly = selection(50, 1, "Keep the actor visible.");
    const lensChanged = selection(85, 1, "Frame the actor.");
    const pathChanged = selection(50, 3, "Frame the actor.");
    const originalWire = await capture(originalState);
    const reasonWire = await capture(reasonOnly);
    const lensWire = await capture(lensChanged);
    const pathWire = await capture(pathChanged);
    const binding = (state: StudioBindingState) => resolveStudioSelector(state, "shot-contract#design-for-shot-still(shot-contract/{shotId})", { shotId: "SH02" });
    expect(reasonWire.sent.bodySha256).toBe(originalWire.sent.bodySha256);
    expect(binding(reasonOnly)).toEqual(binding(originalState));
    expect(lensWire.sent.bodySha256).not.toBe(originalWire.sent.bodySha256);
    expect(pathWire.sent.bodySha256).not.toBe(originalWire.sent.bodySha256);
    expect(binding(lensChanged)).not.toEqual(binding(originalState));
    expect(binding(pathChanged)).not.toEqual(binding(originalState));
    const body = originalWire.sent.json;
    if (typeof body !== "object" || body === null || !("prompt" in body) || typeof body.prompt !== "string") throw new Error("fake provider received no prompt");
    const prompt = body.prompt;
    expect(prompt).toContain("\"lensMm\":50");
    expect(prompt).toContain("\"path\"");
    expect(JSON.stringify(originalWire.sent.json)).not.toContain("Frame the actor.");
  });
});
