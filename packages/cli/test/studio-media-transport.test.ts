import { describe, expect, test } from "bun:test";
import { STUDIO_ROUTES, type StudioRoute } from "../../core/src/provider-endpoints.ts";
import type { StudioGenerationRequest, StudioMediaTransport, StudioPrepareContext, StudioSendContext } from "../../pipeline/src/hosted/studio/contract.ts";
import { mountStudioWireFakes } from "../../providers/test/wire-fakes/mounts.ts";
import { createStudioTransport, StudioTransportRefused, type StudioTransportParts } from "../src/studio/transport.ts";

function partName(route: StudioRoute): keyof StudioTransportParts {
  if (route.transport === "still") return "still";
  if (route.transport === "video") return "video";
  if (route.provider === "fal") return "falQueue";
  if (route.provider === "atlasCloud") return "atlas";
  if (route.provider === "kie") return "kie";
  if (route.provider === "elevenLabs") return "elevenLabs";
  throw new Error(`unexpected media route ${route.provider}/${route.operationClass}`);
}

describe("studio transport router", () => {
  test("prepares, sends and polls every registered media route with the original contexts", async () => {
    const calls: { readonly part: string; readonly action: string; readonly value: unknown }[] = [];
    const stub = (part: string): StudioMediaTransport => ({
      async prepare(request, context) {
        calls.push({ part, action: "prepare", value: context });
        const route = STUDIO_ROUTES.find((item) => item.provider === request.provider && item.operationClass === request.operationClass);
        if (!route) throw new Error("missing route");
        return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://example.invalid/submit", method: "POST", bodyDigest: "body" }, handle: request };
      },
      async send(_prepared, context) { calls.push({ part, action: "send", value: context }); return { providerJobId: "job", pending: true }; },
      async poll(context) { calls.push({ part, action: "poll", value: context }); return { state: "pending" }; },
    });
    const parts: StudioTransportParts = { still: stub("still"), video: stub("video"), atlas: stub("atlas"), kie: stub("kie"), falQueue: stub("falQueue"), elevenLabs: stub("elevenLabs") };
    const router = createStudioTransport(parts);
    const prepareContext: StudioPrepareContext = { operationId: "op", admittedTransportDigest: "stored-digest", publishInput: async () => ({ url: "https://example.invalid/input" }) };
    const phase = { step: "fal-result" };
    for (const route of STUDIO_ROUTES.filter((item) => item.transport !== "model")) {
      calls.length = 0;
      const request = { operationClass: route.operationClass, provider: route.provider, model: "model" } as StudioGenerationRequest;
      const context: StudioSendContext = { operation: { id: "op", provider: route.provider, model: "model", operationClass: route.operationClass, endpointId: route.endpointId, credentialRevision: 1, providerJobId: "job" }, apiKey: "key", downloadMedia: async () => ({ bytes: new Uint8Array(), mediaType: "image/png" }) };
      const prepared = await router.prepare(request, prepareContext);
      await router.send(prepared, context);
      expect(calls.map(({ part, action }) => `${part}.${action}`)).toEqual([`${partName(route)}.prepare`, `${partName(route)}.send`]);
      expect(calls[0]?.value).toBe(prepareContext);
      expect(calls[1]?.value).toBe(context);
      const poll = { ...context, providerJobId: "job", phase };
      if (route.pollEndpointId === null) {
        await expect(router.poll!(poll)).rejects.toBeInstanceOf(StudioTransportRefused);
      } else {
        await router.poll!(poll);
        expect(calls[2]?.part).toBe(partName(route));
        expect(calls[2]?.value).toBe(poll);
        expect((calls[2]?.value as typeof poll).phase).toBe(phase);
        if (route.pollEndpointId !== route.endpointId) {
          await router.poll!({ ...poll, operation: { ...poll.operation, endpointId: route.pollEndpointId } });
          expect(calls[3]?.part).toBe(partName(route));
        }
      }
    }
  });

  test("refuses model-only, mismatched provider and endpoint, and missing adapters before delegation", async () => {
    let calls = 0;
    const part: StudioMediaTransport = {
      async prepare(request) { calls++; return { operationClass: request.operationClass, transport: { endpointId: "fal.flux", url: "https://example.invalid", method: "POST", bodyDigest: "body" }, handle: null }; },
      async send() { calls++; return { providerJobId: null, failed: "unexpected" }; },
    };
    const router = createStudioTransport({ still: part, video: part });
    await expect(router.prepare({ operationClass: "model-review", provider: "openai", model: "model" } as StudioGenerationRequest)).rejects.toBeInstanceOf(StudioTransportRefused);
    await expect(router.prepare({ operationClass: "still-edit", provider: "fal", model: "model" } as StudioGenerationRequest)).rejects.toBeInstanceOf(StudioTransportRefused);
    const prepared = await router.prepare({ operationClass: "shot-still", provider: "fal", model: "model" } as StudioGenerationRequest);
    const wrong: StudioSendContext = { operation: { id: "op", operationClass: "shot-still", provider: "atlasCloud", model: "model", endpointId: "fal.flux", credentialRevision: 1, providerJobId: null }, apiKey: "key", downloadMedia: async () => { throw new Error("unexpected"); } };
    await expect(router.send(prepared, wrong)).rejects.toBeInstanceOf(StudioTransportRefused);
    await expect(router.send(prepared, { ...wrong, operation: { ...wrong.operation, provider: "fal", endpointId: "atlas.image" } })).rejects.toBeInstanceOf(StudioTransportRefused);
    expect(calls).toBe(1);
    const wrongEndpoint: StudioMediaTransport = {
      ...part, async prepare(request) {
        return { operationClass: request.operationClass, transport: { endpointId: "atlas.image", url: "https://example.invalid", method: "POST", bodyDigest: "body" }, handle: null };
      }
    };
    await expect(createStudioTransport({ still: wrongEndpoint, video: part }).prepare({ operationClass: "shot-still", provider: "fal", model: "model" } as StudioGenerationRequest)).rejects.toThrow("prepared endpoint");
  });

  test("each provider and its output hosts mount without a network fallback", async () => {
    const fake = (name: string) => ({ fetch: async () => new Response(name) });
    const fetcher = mountStudioWireFakes({
      fal: fake("fal"), atlasCloud: fake("atlas"), kie: fake("kie"), oxen: fake("oxen"),
      elevenLabs: fake("elevenLabs"), openai: fake("openai"), gemini: fake("gemini"),
    });
    for (const [host, provider] of [
      ["fal.run", "fal"], ["queue.fal.run", "fal"], ["v3.fal.media", "fal"], ["v3b.fal.media", "fal"],
      ["api.atlascloud.ai", "atlas"], ["atlas-media.oss-us-west-1.aliyuncs.com", "atlas"], ["atlas-output.fake.invalid", "atlas"],
      ["api.kie.ai", "kie"], ["kieai.redpandaai.co", "kie"], ["tempfile.aiquickdraw.com", "kie"],
      ["hub.oxen.ai", "oxen"], ["api.elevenlabs.io", "elevenLabs"], ["api.openai.com", "openai"], ["generativelanguage.googleapis.com", "gemini"],
    ] as const) expect(await (await fetcher(`https://${host}/`)).text()).toBe(provider);
    expect(() => fetcher("https://unmounted.invalid/")).toThrow("unmounted fake host");
  });
});
