import { expect, test } from "bun:test";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioJudgedReadDigest, type StudioJudgedRead } from "../../src/hosted/studio/instruments/media/judged.ts";
import { boundStudioJudgedOffers, boundStudioJudgedRequest, buildStudioJudgedRequest, executeStudioMediaOperation, expandStudioMediaOperation, type StudioMediaExpansion, type StudioMediaSubject, type StudioMeasureRequest } from "../../src/hosted/studio/instruments/media/port.ts";
import type { InterpretationFacts } from "../../src/hosted/studio/interpretation-pricing.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioMeasurePortOf, type StudioMeasurePortOptions } from "../../../../apps/studio/server/measure-port.ts";
import type { StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import type { StudioInstrumentRegistry } from "../../src/hosted/studio/instruments/index.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";

const digest = studioDigest("the same image bytes");
const read: StudioJudgedRead = { instructions: "Classify visible content.", reasons: ["visible"], maxOutputTokens: 128 };
const judge = { model: { provider: "openai", model: "fixture-model" }, identity: null, instructionsDigest: studioJudgedReadDigest(read) } as const;
const subject = (revision: number): StudioMediaSubject => ({
 medium: "image", files: [{ role: "still", label: "subject", digest, ref: { artifactId: "shot-still/SH01/main", revision } }],
 input: { expectation: "no visible text" }, documents: ["shot-contract/SH01@1"],
});
const expand: StudioMediaExpansion = (value, input) => [{ operation: "fixture-read", subject: value, checks: input.checks, judge: input.judge, meter: "gate-instrument" }];
const entry = { expand, operation: async () => { throw new Error("legacy callback must not execute"); } };
const facts: InterpretationFacts = {
 provider: "openai", model: "fixture-model", apiFamily: "responses",
 rates: { currency: "USD", per: "1M tokens", inputMicros: 1_000_000, cachedInputMicros: null, cacheWriteMicros: null, outputMicros: 2_000_000, validUntil: null, longContextAboveInputTokens: null },
 mediaInputRates: { image: { inputMicros: 1_000_000, cachedInputMicros: null, source: { url: "https://example.invalid/rates", sha256: "a".repeat(64), observedAt: "2026-01-01T00:00:00Z" } } },
 limits: { contextTokens: 2000, maxInputTokens: 1000, maxOutputTokens: 256 },
 thinking: { billedAsOutput: true, boundedByOutputCap: true, canDisable: true }, revision: "fixture",
};

function built(value: StudioMediaSubject) {
 const request = expandStudioMediaOperation(entry, value, { checks: ["text", "logo"], judge })![0]!;
 const file = value.files[0]!;
 return buildStudioJudgedRequest({ instrument: "fixture", station: "shot-plan", measure: request, read,
  judgedChecks: ["text", "logo"], refs: [{ ...file.ref!, digest: file.digest, mediaType: "image/png", durationSeconds: null }] });
}

test("the executor consumes the quoted request expansion and binds exact subjects", async () => {
 const one = subject(1), two = subject(2);
 const options = { checks: ["text", "logo"], judge };
 const plans = [one, two].flatMap((value) => expandStudioMediaOperation(entry, value, options)!);
 expect(plans).toHaveLength(2);
 expect(plans[0]!.checks).toEqual(["text", "logo"]);
 const observed: StudioMeasureRequest[] = [];
 const scope = { address: { accountId: "account", productionId: "production" }, step: "gate" };
 for (const value of [one, two]) await executeStudioMediaOperation(entry, value, { ...options, scope,
  measure: { async measure(request) { observed.push(request); return { checks: [] }; } } });
 expect(observed).toEqual(plans.map((item) => ({ ...item, scope })));
 const a = built(one), b = built(two);
 if (!a.ok || !b.ok) throw new Error("the fixture must build");
 expect(a.requestDigest).not.toBe(b.requestDigest);
 expect(a.identityDigest).not.toBe(b.identityDigest);
 expect(a.request.parts[1]).toMatchObject({ kind: "image", input: { revision: 1, digest } });
 expect(b.request.parts[1]).toMatchObject({ kind: "image", input: { revision: 2, digest } });
 const altered = buildStudioJudgedRequest({ instrument: "fixture", station: "shot-plan", measure: plans[0]!, read,
  judgedChecks: ["text", "logo"], refs: [{ ...two.files[0]!.ref!, digest, mediaType: "image/png", durationSeconds: null }] });
 expect(altered.ok).toBe(false);
});

test("legacy callbacks do not acquire a speculative expansion", () => {
 expect(expandStudioMediaOperation({}, subject(1), { checks: ["text"], judge })).toBeNull();
 expect(() => expandStudioMediaOperation({ expand: (value, input) => [{ operation: "bad", subject: value, checks: [], judge: input.judge }] }, subject(1), { checks: ["text"], judge })).toThrow();
});

test("a sourced bound includes the actual modality, output cap and class cap", () => {
 const result = built(subject(1));
 if (!result.ok) throw new Error("the fixture must build");
 expect(boundStudioJudgedRequest(facts, result.request, "2026-12-01", 10_000)).toBe(1256);
 expect(boundStudioJudgedRequest(facts, result.request, "2026-12-01", 900)).toBe(900);
 expect(boundStudioJudgedRequest({ ...facts, model: "other-model" }, result.request, "2026-12-01", 10_000)).toBeNull();
 expect(boundStudioJudgedRequest({ ...facts, mediaInputRates: {} }, result.request, "2026-12-01", 10_000)).toBeNull();
 expect(boundStudioJudgedRequest({ ...facts, limits: { ...facts.limits, contextTokens: 100 } }, result.request, "2026-12-01", 10_000)).toBeNull();
});

test("an identity-pinned quote uses the maximum of its eligible equivalent offers", () => {
 const result = built(subject(1));
 if (!result.ok) throw new Error("the fixture must build");
 const request = { ...result.request, pin: { identity: "shared-model" } };
 const expensive: InterpretationFacts = { ...facts, provider: "gemini", model: "equivalent",
  rates: { ...facts.rates, inputMicros: 2_000_000, outputMicros: 4_000_000 },
  mediaInputRates: { image: { ...facts.mediaInputRates!.image!, inputMicros: 2_000_000 } } };
 const offers = [{ facts, identity: "shared-model" }, { facts: expensive, identity: "shared-model" }];
 expect(boundStudioJudgedOffers(offers, request, "2026-12-01", 10_000)).toBe(2512);
 expect(boundStudioJudgedOffers([...offers, { facts: { ...expensive, mediaInputRates: {} }, identity: "shared-model" }], request, "2026-12-01", 10_000)).toBeNull();
 expect(boundStudioJudgedOffers(offers, { ...request, pin: { identity: "unknown" } }, "2026-12-01", 10_000)).toBeNull();
});

test("video reads require sourced video, image, and audio rates as runtime admission does", () => {
 const result = built(subject(1));
 if (!result.ok) throw new Error("the fixture must build");
 const image = result.request.parts.find((part) => part.kind === "image");
 if (image?.kind !== "image" || !("input" in image)) throw new Error("the fixture has no revision-bound media");
 const video = { ...result.request, parts: [{ kind: "video" as const, input: { ...image.input, mediaType: "video/mp4" } }] };
 const imageRate = facts.mediaInputRates!.image!;
 expect(boundStudioJudgedRequest({ ...facts, mediaInputRates: { video: imageRate } }, video, "2026-12-01", 10_000)).toBeNull();
 expect(boundStudioJudgedRequest({ ...facts, mediaInputRates: { video: imageRate, image: imageRate, audio: imageRate } }, video, "2026-12-01", 10_000)).not.toBeNull();
});

test("an unarmed prospective read holds without provider or media work", async () => {
 const db = new MemoryStateDatabase();
 const calls: string[] = [];
 const never = (name: string) => () => { calls.push(name); throw new Error(`unexpected ${name}`); };
 const registry = { fixture: { kind: "media", name: "fixture", labels: { text: "text" }, judged: ["text"], meter: "gate-instrument", reads: { image: read } } } as unknown as StudioInstrumentRegistry;
 const port = studioMeasurePortOf({ db, registry, release: STUDIO_GATE_RELEASE(), media: { stat: never("stat"), readRange: never("read") },
  worker: { measure: never("worker") }, model: { port: { count: never("count"), upload: never("upload"), send: never("send"), factsOf: never("facts") }, keys: {} },
  clock: Date.now, maxClockSkewMs: 0 } as unknown as StudioMeasurePortOptions);
 const node = { instrument: "fixture", station: "shot-plan", media: ["image"], authority: "instrument" } as unknown as StudioEvidenceNode;
 const request = expandStudioMediaOperation(entry, subject(1), { checks: ["text"], judge })![0]!;
 expect(await port.quoteJudged!({ db, address: { accountId: "account", productionId: "production" }, node, request })).toEqual({ unavailable: "The judged instrument is not armed." });
 expect(calls).toEqual([]);
});
