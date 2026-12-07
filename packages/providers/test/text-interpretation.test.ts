import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { SpendRefused, paidFetch, withHostedExecution, withHostedSpendAuthority, type HostedTransport } from "../../core/src/spend-authority.ts";
import { bindLoopbackFetch } from "../../core/test/loopback-fetch.ts";
import { countTextInput, prepareTextRequest, sendTextRequest, TEXT_OUTPUT_CAP, type TextInterpretationRequest } from "../src/text-interpretation.ts";
import { lookupTextModelFacts, type TextModelFacts } from "../src/text-model-facts.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "./wire-fakes/gemini.ts";
import { createOpenAIWireFake, OPENAI_FAKE_API_KEY } from "./wire-fakes/openai.ts";
import { installGlobalFetch } from "./wire-fakes/kit.ts";
import { literalReplaceAnswer } from "./wire-fakes/text-scenarios.ts";

const sha256Hex = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");

function facts(provider: "openai" | "gemini", model: string): TextModelFacts {
  const result = lookupTextModelFacts("openai", "gpt-5.4-mini-2026-03-17", loadStudioPack().code.providerData.text);
  if (!result.ok) throw new Error(result.reason);
  // Synthetic facts exercise transport formatting independently of the house catalog.
  return { ...result.facts, provider, model, apiFamily: provider === "openai" ? "responses" : "generate-content" };
}

const OPENAI_MODEL = "gpt-5.4-mini-2026-03-17";
const GEMINI_MODEL = "gemini-3.8-flash";

const userMessage = JSON.stringify({
  request: { text: 'Replace "cat" with "dog" on a script line.' },
  context: { items: [{ kind: "editable", id: "/lines/0/text", digest: "sha256:0", value: "a cat sat" }] },
});

const change: TextInterpretationRequest = {
  instructions: "Interpret one change request as a change proposal. Answer with JSON only.",
  userMessage,
  schemaName: "change_proposal",
  schema: { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: false },
};

/** A hosted operation scope whose permit records each transport it authorizes. */
function hostedScope<T>(seen: HostedTransport[], fn: () => Promise<T>): Promise<T> {
  return withHostedExecution(() => withHostedSpendAuthority(async (transport) => { seen.push(transport); }, fn));
}
const armCount = (authorize: () => Promise<void>) => async () => ({ authorize, signal: () => AbortSignal.timeout(30_000), complete: async () => { } });

describe("prepareTextRequest", () => {
  test("prepare makes no network call and binds model, instructions digest, schema digest and parameters into the transport digest", () => {
    let fetched = 0;
    const restore = installGlobalFetch(async () => {
      fetched += 1;
      throw new Error("network reached during prepare");
    });
    try {
      const base = prepareTextRequest(facts("openai", OPENAI_MODEL), change);
      expect(fetched).toBe(0);
      expect(base.bodyDigest).toBe(sha256Hex(base.body));
      expect(Object.isFrozen(base)).toBe(true);
      expect(Object.isFrozen(base.parameters)).toBe(true);
      expect(Reflect.set(base, "countBody", "{}")).toBe(false);
      expect(prepareTextRequest(facts("openai", OPENAI_MODEL), change).transportDigest).toBe(base.transportDigest);

      const otherModel = prepareTextRequest(facts("openai", "gpt-5.6-terra"), change);
      const otherInstructions = prepareTextRequest(facts("openai", OPENAI_MODEL), { ...change, instructions: "Interpret differently." });
      const otherSchema = prepareTextRequest(facts("openai", OPENAI_MODEL), { ...change, schema: { type: "object", properties: {} } });
      const otherName = prepareTextRequest(facts("openai", OPENAI_MODEL), { ...change, schemaName: "other_name" });
      const thinkingOff = prepareTextRequest({ ...facts("openai", OPENAI_MODEL), thinking: { billedAsOutput: true, boundedByOutputCap: false, canDisable: true } }, change);
      for (const changed of [otherModel, otherInstructions, otherSchema, otherName, thinkingOff]) {
        expect(changed.transportDigest).not.toBe(base.transportDigest);
      }
      expect(thinkingOff.parameters.thinkingDisabled).toBe(true);
      expect(base.parameters.thinkingDisabled).toBe(false);
      expect(otherInstructions.instructionsDigest).not.toBe(base.instructionsDigest);
      expect(otherSchema.schemaDigest).not.toBe(base.schemaDigest);
    } finally {
      restore();
    }
  });

  test("the OpenAI body is a strict json_schema with the output cap, store false and the counted projection", () => {
    const prepared = prepareTextRequest(facts("openai", OPENAI_MODEL), change);
    const body = JSON.parse(prepared.body);
    expect(prepared.endpointId).toBe("openai.responses");
    expect(prepared.url).toBe("https://api.openai.com/v1/responses");
    expect(prepared.countUrl).toBe("https://api.openai.com/v1/responses/input_tokens");
    expect(body.text).toEqual({ format: { type: "json_schema", name: "change_proposal", strict: true, schema: change.schema } });
    expect(body.max_output_tokens).toBe(TEXT_OUTPUT_CAP);
    expect(body.store).toBe(false);
    expect(body.reasoning).toBeUndefined();
    expect(Object.keys(JSON.parse(prepared.countBody)).sort().join(",")).toBe("input,instructions,model,text");
  });

  test("the Gemini body carries the schema and output cap, and no key reaches the URL", () => {
    const prepared = prepareTextRequest(facts("gemini", GEMINI_MODEL), change);
    const body = JSON.parse(prepared.body);
    expect(prepared.endpointId).toBe("gemini.generate-content");
    expect(prepared.url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`);
    expect(prepared.countUrl).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:countTokens`);
    expect(body.generationConfig.maxOutputTokens).toBe(TEXT_OUTPUT_CAP);
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema).toEqual(change.schema);
    expect(prepared.url.includes("key=")).toBe(false);
  });
});

describe("countTextInput", () => {
  test("the counts call only input_tokens and countTokens, outside any hosted authorization", async () => {
    const openaiFake = createOpenAIWireFake();
    const geminiFake = createGeminiWireFake();
    const permitCalls: HostedTransport[] = [];
    let accountChecks = 0;
    const authorize = async (): Promise<void> => { accountChecks += 1; };

    await hostedScope(permitCalls, async () => {
      const openaiCount = await countTextInput(prepareTextRequest(facts("openai", OPENAI_MODEL), change), {
        resolveCredential: async () => OPENAI_FAKE_API_KEY, authorize, arm: armCount(authorize), fetchImpl: openaiFake.fetch,
      });
      const geminiCount = await countTextInput(prepareTextRequest(facts("gemini", GEMINI_MODEL), change), {
        resolveCredential: async () => GEMINI_FAKE_API_KEY, authorize, arm: armCount(authorize), fetchImpl: geminiFake.fetch,
      });
      expect(openaiCount.ok).toBe(true);
      expect(geminiCount.ok).toBe(true);
      expect(permitCalls).toHaveLength(0);
      expect(accountChecks).toBeGreaterThanOrEqual(4);
    });

    expect(openaiFake.requests.map((request) => new URL(request.url).pathname)).toEqual(["/v1/responses/input_tokens"]);
    expect(geminiFake.requests.map((request) => new URL(request.url).pathname)).toEqual([`/v1beta/models/${GEMINI_MODEL}:countTokens`]);
  });

  test("the count leaves the hosted permit unused, so one send still goes through", async () => {
    const fake = createOpenAIWireFake();
    const permitCalls: HostedTransport[] = [];
    const prepared = prepareTextRequest(facts("openai", OPENAI_MODEL), change);
    await hostedScope(permitCalls, async () => {
      await countTextInput(prepared, { resolveCredential: async () => OPENAI_FAKE_API_KEY, authorize: async () => { }, arm: armCount(async () => { }), fetchImpl: fake.fetch });
      const sent = await sendTextRequest(prepared, { apiKey: OPENAI_FAKE_API_KEY, fetchImpl: fake.fetch });
      expect(sent.ok).toBe(true);
    });
    expect(permitCalls).toHaveLength(1);
  });

  test("a refused count reports its status so admission can exclude that provider", async () => {
    const fake = createOpenAIWireFake();
    const result = await hostedScope([], () => countTextInput(prepareTextRequest(facts("openai", OPENAI_MODEL), change), {
      resolveCredential: async () => "wrong-key", authorize: async () => { }, arm: armCount(async () => { }), fetchImpl: fake.fetch,
    }));
    expect(result).toEqual({ ok: false, status: 401, reason: "count refused" });
  });

  test("a revoked wire signal aborts an in-flight count without a retry", async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let requests = 0, completions = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, async fetch() {
        requests++;
        entered.resolve();
        await release.promise;
        return Response.json({ object: "response.input_tokens", input_tokens: 1 });
      }
    });
    const fetchImpl = bindLoopbackFetch("https://api.openai.com", server.url);
    const controller = new AbortController();
    try {
      const prepared = prepareTextRequest(facts("openai", OPENAI_MODEL), change);
      const pending = withHostedExecution(() => countTextInput(prepared, {
        resolveCredential: async () => OPENAI_FAKE_API_KEY, authorize: async () => { },
        arm: async () => ({ authorize: async () => { }, signal: () => controller.signal, complete: async () => { completions++; } }),
        fetchImpl,
      }));
      await Promise.race([entered.promise, pending.then(() => { throw new Error("count did not reach loopback"); })]);
      controller.abort();
      await expect(pending).rejects.toThrow();
      expect(requests).toBe(1);
      expect(completions).toBe(0);
    } finally { release.resolve(); server.stop(true); }
  });
});

describe("sendTextRequest", () => {
  test("send makes exactly one request through paidFetch, and the permit authorizes that one transport", async () => {
    const fake = createOpenAIWireFake();
    const prepared = prepareTextRequest(facts("openai", OPENAI_MODEL), change);
    const seen: HostedTransport[] = [];
    const sent = await hostedScope(seen, () => sendTextRequest(prepared, { apiKey: OPENAI_FAKE_API_KEY, fetchImpl: fake.fetch }));
    expect(sent.ok).toBe(true);
    expect(fake.requests.filter((request) => new URL(request.url).pathname === "/v1/responses")).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ endpointId: "openai.responses", url: prepared.url, method: "POST", bodyDigest: prepared.bodyDigest });
  });

  test("a second fetch in one send is refused by the permit, and the request never reaches the fake", async () => {
    const fake = createGeminiWireFake();
    const prepared = prepareTextRequest(facts("gemini", GEMINI_MODEL), change);
    const nestedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      await paidFetch("gemini.generate-content", input, init, fake.fetch);
      return fake.fetch(input, init);
    };
    await expect(hostedScope([], () => sendTextRequest(prepared, { apiKey: GEMINI_FAKE_API_KEY, fetchImpl: nestedFetch }))).rejects.toBeInstanceOf(SpendRefused);
    expect(fake.requests.filter((request) => request.url.includes(":generateContent"))).toHaveLength(0);
  });

  test("the OpenAI answer is the single output text of the fake's structured reply", async () => {
    const fake = createOpenAIWireFake();
    const prepared = prepareTextRequest(facts("openai", OPENAI_MODEL), change);
    const sent = await hostedScope([], () => sendTextRequest(prepared, { apiKey: OPENAI_FAKE_API_KEY, fetchImpl: fake.fetch }));
    if (!sent.ok) throw new Error(`status ${sent.status}`);
    expect(JSON.parse(sent.response.answer ?? "null")).toEqual(literalReplaceAnswer(userMessage));
    expect(sent.response.providerResponseId?.startsWith("resp_")).toBe(true);
    expect(sent.response.model).toBe(OPENAI_MODEL);
  });

  test("the Gemini key travels only in x-goog-api-key, and the answer is the candidate text", async () => {
    const fake = createGeminiWireFake();
    const prepared = prepareTextRequest(facts("gemini", GEMINI_MODEL), change);
    const sent = await hostedScope([], () => sendTextRequest(prepared, { apiKey: GEMINI_FAKE_API_KEY, fetchImpl: fake.fetch }));
    if (!sent.ok) throw new Error(`status ${sent.status}`);
    const [request] = fake.requests;
    expect(request?.headers["x-goog-api-key"]).toBe("<redacted>");
    expect(new URL(request?.url ?? "").searchParams.has("key")).toBe(false);
    expect(JSON.parse(sent.response.answer ?? "null")).toEqual(literalReplaceAnswer(userMessage));
  });

  test("a refused status returns without an answer", async () => {
    const fake = createOpenAIWireFake();
    fake.inject("openai.responses", { kind: "status", status: 429, body: { error: { message: "rate" } } });
    const prepared = prepareTextRequest(facts("openai", OPENAI_MODEL), change);
    const sent = await hostedScope([], () => sendTextRequest(prepared, { apiKey: OPENAI_FAKE_API_KEY, fetchImpl: fake.fetch }));
    expect(sent).toEqual({ ok: false, status: 429 });
  });
});
