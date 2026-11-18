import { afterEach, describe, expect, it } from "bun:test";
import { KieError, KieMusicGenerator, type HostedProviderOperation } from "../src/kie.ts";
import type { MusicRequest } from "../../core/src/ports.ts";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";

const downloadMedia = async (_url: string) => ({ bytes: new Uint8Array([1, 2]), mediaType: "audio/mpeg" });

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function createMockFetch(handler: FetchHandler): typeof fetch {
  const fn = (input: RequestInfo | URL, init?: RequestInit) => handler(input, init);
  return Object.assign(fn, {
    preconnect: () => { },
  });
}

describe("KieMusicGenerator", () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.KIE_API_KEY;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalApiKey !== undefined) {
      process.env.KIE_API_KEY = originalApiKey;
    } else {
      delete process.env.KIE_API_KEY;
    }
  });

  it("separates hosted account submissions from polling and reports lost acknowledgements as unknown", async () => {
    const events: string[] = [];
    const auth: string[] = [];
    const operation = (accountId: string): HostedProviderOperation => ({
      accountId, operationId: `op-${accountId}`, credentialRevision: 1,
      async execute(request, dispatch) {
        events.push(`reserve:${request.accountId}:${request.operationId}`);
        try {
          const result = await dispatch();
          events.push(`ack:${result.acknowledgement?.providerJobId}`);
          return result.value;
        } catch (error) {
          events.push(`unknown:${request.operationId}`);
          throw error;
        }
      },
    });
    globalThis.fetch = createMockFetch(async (input, init) => {
      auth.push(new Headers(init?.headers).get("authorization") ?? "");
      if (String(input).includes("recordInfo")) {
        events.push("poll");
        return new Response(JSON.stringify({ code: 200, data: { state: "waiting" } }));
      }
      if (auth.at(-1) === "Bearer lost") throw new Error("response lost");
      return new Response(JSON.stringify({ code: 200, data: { taskId: `job-${auth.length}` } }));
    });
    const req: MusicRequest = { prompt: "score", seconds: 30, instrumental: true, model: "suno/v6" };
    const callbackUrl = "https://callbacks.example/kie";
    const a = new KieMusicGenerator({ credentialMode: "hosted", apiKey: "key-a", operation: operation("a"), callbackUrl, downloadMedia });
    const b = new KieMusicGenerator({ credentialMode: "hosted", apiKey: "key-b", operation: operation("b"), callbackUrl, downloadMedia });
    const first = await a.submit(req);
    await a.poll(first.providerJobId);
    await b.submit(req);
    expect(auth).toEqual(["Bearer key-a", "Bearer key-a", "Bearer key-b"]);
    expect(events.indexOf("ack:job-1")).toBeLessThan(events.indexOf("poll"));
    const lost = new KieMusicGenerator({ credentialMode: "hosted", apiKey: "lost", operation: operation("lost"), callbackUrl, downloadMedia });
    await expect(lost.submit(req)).rejects.toThrow("KIE response cannot be retained safely");
    expect(events).toContain("unknown:op-lost");
    expect(events).not.toContain("ack:undefined");
    process.env.KIE_API_KEY = "ambient";
    expect(() => new KieMusicGenerator({ credentialMode: "hosted", operation: operation("missing"), callbackUrl })).toThrow();
    await expect(a.compose(req)).rejects.toThrow("separate submit and poll");
  });

  it("submits V6 without a callback and polls the acknowledged task without resubmitting", async () => {
    const requests: { url: string; method: string; body?: string }[] = [];
    const operation: HostedProviderOperation = {
      accountId: "account", operationId: "music-op", credentialRevision: 1,
      async execute(_request, dispatch) { return (await dispatch()).value; },
    };
    globalThis.fetch = createMockFetch(async (url, init) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
      return new Response(JSON.stringify(String(url).includes("recordInfo")
        ? { code: 200, data: { state: "waiting" } }
        : { code: 200, data: { taskId: "task-1" } }));
    });
    const music = new KieMusicGenerator({ credentialMode: "hosted", apiKey: "key", operation, downloadMedia });
    const submitted = await withSpendGrant(grantTestSpend(), () => music.submit({ prompt: "Instrumental", seconds: 30, instrumental: true, model: "suno/v6" }));
    expect(submitted.providerJobId).toBe("task-1");
    expect(JSON.parse(requests[0]!.body!)).not.toHaveProperty("callBackUrl");
    expect(await withSpendGrant(grantTestSpend(), () => music.poll(submitted.providerJobId))).toEqual({ kind: "pending" });
    expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([["POST", "/api/v1/jobs/createTask"], ["GET", "/api/v1/jobs/recordInfo"]]);
  });


  it("KIE escaped provider credential never reaches music poll evidence", async () => {
    const key = "credential-private-key";
    const raw = `{"code":200,"data":{"taskId":"task","state":"fail","failMsg":"\\u0063${key.slice(1)}"}}`;
    const evidence: Uint8Array[] = [];
    globalThis.fetch = createMockFetch(async () => new Response(raw, { status: 200 }));
    const client = new KieMusicGenerator({ apiKey: key, recordPollEvidence: async (item) => { evidence.push(item.responseBytes); } });
    await expect(withSpendGrant(grantTestSpend(), () => client.poll("task", "suno/v6"))).rejects.toThrow("KIE poll response cannot be retained safely");
    expect(evidence).toEqual([]);
  });
  it("prepares immutable music bytes and dispatches them only with the configured callback", async () => {
    const callbackUrl = "https://callbacks.example/kie";
    const req: MusicRequest = { prompt: "Instrumental score", seconds: 30, instrumental: true, model: "suno/v6" };
    const pollOnly = new KieMusicGenerator({ credentialMode: "prepare" }).prepareSubmission(req);
    expect(JSON.parse(pollOnly.body)).not.toHaveProperty("callBackUrl");
    expect(() => new KieMusicGenerator({ credentialMode: "prepare", callbackUrl: "http://unsafe.example/kie" })).toThrow("HTTPS");
    const preparer = new KieMusicGenerator({ credentialMode: "prepare", apiKey: "ignored", callbackUrl });
    const prepared = preparer.prepareSubmission(req);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared.model).toBe("suno/v6");
    expect(prepared.maxCostCents).toBeNull();
    expect(JSON.parse(prepared.body)).toMatchObject({
      model: "ai-music-api/generate", callBackUrl: callbackUrl,
      input: { model: "V6", custom_mode: true, duration: 30, style: req.prompt },
    });
    await expect(preparer.submitPrepared(prepared)).rejects.toThrow("KIE_API_KEY");
    const operation: HostedProviderOperation = {
      accountId: "account", operationId: "music-op", credentialRevision: 1,
      async execute(request, dispatch) {
        expect(request.model).toBe("suno/v6");
        return (await dispatch()).value;
      },
    };
    let sent: { url: string; method: string | undefined; body: BodyInit | null | undefined } | undefined;
    globalThis.fetch = createMockFetch(async (url, init) => {
      sent = { url: String(url), method: init?.method, body: init?.body };
      return new Response(JSON.stringify({ code: 200, data: { taskId: "music-task" } }));
    });
    const client = new KieMusicGenerator({ credentialMode: "hosted", apiKey: "key", operation, callbackUrl, downloadMedia });
    await withSpendGrant(grantTestSpend(), () => client.submitPrepared(prepared));
    expect(sent).toEqual({ url: prepared.url, method: prepared.method, body: prepared.body });
    const other = new KieMusicGenerator({ credentialMode: "hosted", apiKey: "key", operation, callbackUrl: "https://other.example/kie", downloadMedia });
    await expect(other.submitPrepared(prepared)).rejects.toThrow("callback");
    const pollingClient = new KieMusicGenerator({ credentialMode: "hosted", apiKey: "key", operation, downloadMedia });
    await withSpendGrant(grantTestSpend(), () => pollingClient.submitPrepared(pollOnly));
    expect(sent).toEqual({ url: pollOnly.url, method: pollOnly.method, body: pollOnly.body });
    await expect(pollingClient.submitPrepared(prepared)).rejects.toThrow("callback");
  });

  it("routes selected V6 variants without substituting and keeps unknown costs unknown", async () => {
    const callbackUrl = "https://callbacks.example/kie";
    const preparer = new KieMusicGenerator({ credentialMode: "prepare", callbackUrl });
    const req: MusicRequest = { prompt: "A quiet piano score", seconds: 45, instrumental: true };
    for (const [model, wireModel] of [["suno/v6", "V6"], ["suno/v6_mini", "V6_MINI"], ["suno/v6_wild", "V6_WILD"]] as const) {
      const prepared = preparer.prepareSubmission({ ...req, model });
      expect(prepared.model).toBe(model);
      expect(prepared.url).toBe("https://api.kie.ai/api/v1/jobs/createTask");
      expect(JSON.parse(prepared.body).input.model).toBe(wireModel);
      expect(prepared.maxCostCents).toBeNull();
    }
    expect(() => preparer.prepareSubmission(req)).toThrow("Select a supported");
    expect(() => preparer.prepareSubmission({ ...req, model: "suno/v5" })).toThrow("discontinued");
    const operation: HostedProviderOperation = {
      accountId: "account", operationId: "music-op", credentialRevision: 1,
      async execute(_request, dispatch) { return (await dispatch()).value; },
    };
    const evidence: Array<{ providerJobId: string; httpStatus: number; responseBytes: Uint8Array }> = [];
    const responseText = JSON.stringify({ code: 200, data: { taskId: "task", state: "success", creditsConsumed: 15, response: { data: [{ audio_url: "https://assets.example/audio" }] } } });
    globalThis.fetch = createMockFetch(async (url) => {
      if (String(url).includes("jobs/recordInfo")) {
        return new Response(responseText);
      }
      return new Response(new Uint8Array([1, 2]), { headers: { "content-type": "audio/mpeg" } });
    });
    const client = new KieMusicGenerator({
      credentialMode: "hosted", apiKey: "key", operation, callbackUrl, downloadMedia,
      recordPollEvidence: async (record) => { evidence.push(record); },
    });
    const result = await withSpendGrant(grantTestSpend(), () => client.poll("task"));
    expect(result).toEqual({ kind: "ready", bytes: new Uint8Array([1, 2]), mediaType: "audio/mpeg", costCents: null });
    expect(evidence).toEqual([{ providerJobId: "task", httpStatus: 200, responseBytes: new TextEncoder().encode(responseText) }]);
    const failedSink = new KieMusicGenerator({
      credentialMode: "hosted", apiKey: "key", operation, callbackUrl, downloadMedia,
      recordPollEvidence: async () => { throw new Error("evidence store failed"); },
    });
    await expect(withSpendGrant(grantTestSpend(), () => failedSink.poll("task"))).rejects.toThrow("evidence store failed");
  });

  it("successfully generates music when callbackUrl is omitted, using default placeholder", async () => {
    let submitUrl = "";
    let submitBody: Record<string, unknown> = {};
    let pollCount = 0;
    let audioDownloadRequested = false;

    const fakeAudioBytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00]);

    globalThis.fetch = createMockFetch(async (input, init) => {
      const url = String(input);

      // 1. Initial submission
      if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
        submitUrl = url;
        submitBody = JSON.parse(String(init.body || "{}"));
        return new Response(
          JSON.stringify({
            code: 200,
            msg: "success",
            data: { taskId: "suno_task_default_cb" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      // 2. Polling record-info
      if (url.includes("/api/v1/generate/record-info?taskId=suno_task_default_cb")) {
        pollCount++;
        if (pollCount === 1) {
          // First poll: pending
          return new Response(
            JSON.stringify({
              code: 200,
              data: { status: "PENDING" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        // Second poll: success
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              status: "SUCCESS",
              response: {
                sunoData: [
                  { audioUrl: "https://mock.kie.cdn/music/suno_task_default_cb.mp3" },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      // 3. Audio file download
      if (url === "https://mock.kie.cdn/music/suno_task_default_cb.mp3") {
        audioDownloadRequested = true;
        return new Response(fakeAudioBytes, {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }

      return new Response("Not found", { status: 404 });
    });

    // Omitting callbackUrl in config
    const generator = new KieMusicGenerator({
      apiKey: "test-kie-key",
      pollIntervalMs: 0,
    });

    const req: MusicRequest = {
      prompt: "Upbeat electronic track with synth lead",
      seconds: 30,
      instrumental: true,
    };

    const result = await generator.compose(req);

    // Verify submit request
    expect(submitUrl).toBe("https://api.kie.ai/api/v1/generate");
    expect(submitBody.prompt).toBe("Upbeat electronic track with synth lead");
    expect(submitBody.customMode).toBe(false);
    expect(submitBody.instrumental).toBe(true);
    expect(submitBody.model).toBe("V4");
    expect(submitBody.callBackUrl).toBe("https://api.kie.ai/callback/backlot-suno");

    // Verify polling and download
    expect(pollCount).toBe(2);
    expect(audioDownloadRequested).toBe(true);

    // Verify result properties
    expect(result.bytes).toEqual(fakeAudioBytes);
    expect(result.mediaType).toBe("audio/mpeg");
    // Default centsPerCredit is 0.5; 15 credits * 0.5 = 7.5, rounded to 8 cents
    expect(result.costCents).toBe(8);
  });

  it("submits custom callbackUrl when explicitly configured", async () => {
    let capturedCallbackUrl = "";

    globalThis.fetch = createMockFetch(async (input, init) => {
      const url = String(input);

      if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        capturedCallbackUrl = body.callBackUrl;
        return new Response(
          JSON.stringify({
            code: 200,
            msg: "success",
            data: { taskId: "suno_task_custom_cb" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/v1/generate/record-info")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              status: "SUCCESS",
              response: {
                sunoData: [{ audioUrl: "https://mock.kie.cdn/music/custom.mp3" }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://mock.kie.cdn/music/custom.mp3") {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }

      return new Response("Not found", { status: 404 });
    });

    const generator = new KieMusicGenerator({
      apiKey: "test-kie-key",
      callbackUrl: "https://production.service/callbacks/suno",
      pollIntervalMs: 0,
    });

    const result = await generator.compose({
      prompt: "Gentle acoustic guitar",
      seconds: 15,
      instrumental: true,
    });

    expect(capturedCallbackUrl).toBe("https://production.service/callbacks/suno");
    expect(result.mediaType).toBe("audio/mpeg");
    expect(result.costCents).toBe(8);
  });

  it("accepts FIRST_SUCCESS status as ready and respects custom centsPerCredit", async () => {
    const fakeBytes = new Uint8Array([0x11, 0x22, 0x33]);

    globalThis.fetch = createMockFetch(async (input, init) => {
      const url = String(input);

      if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            code: 200,
            data: { taskId: "task_first_success" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/v1/generate/record-info")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              status: "FIRST_SUCCESS",
              response: {
                sunoData: [{ audioUrl: "https://mock.kie.cdn/music/first.mp3" }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://mock.kie.cdn/music/first.mp3") {
        return new Response(fakeBytes, {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }

      return new Response("Not found", { status: 404 });
    });

    // Custom centsPerCredit = 1.0 (15 credits * 1.0 = 15 cents)
    const generator = new KieMusicGenerator({
      apiKey: "test-kie-key",
      centsPerCredit: 1.0,
      pollIntervalMs: 0,
    });

    const result = await generator.compose({
      prompt: "Energetic drum loop",
      seconds: 10,
      instrumental: true,
    });

    expect(result.bytes).toEqual(fakeBytes);
    expect(result.costCents).toBe(15);
  });

  it("throws KieError when KIE polling reports FAILED status", async () => {
    globalThis.fetch = createMockFetch(async (input, init) => {
      const url = String(input);

      if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            code: 200,
            data: { taskId: "task_failed_state" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/v1/generate/record-info")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              status: "FAILED",
              errorMessage: "Generation pipeline failed on backend",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("Not found", { status: 404 });
    });

    const generator = new KieMusicGenerator({
      apiKey: "test-kie-key",
      pollIntervalMs: 0,
    });

    let caughtError: KieError | undefined;
    try {
      await generator.compose({
        prompt: "Epic cinematic horn swell",
        seconds: 20,
        instrumental: true,
      });
    } catch (err) {
      if (err instanceof KieError) {
        caughtError = err;
      }
    }

    expect(caughtError).toBeDefined();
    expect(caughtError?.status).toBe(500);
    expect(caughtError?.code).toBe("FAILED");
    expect(caughtError?.message).toContain("Generation pipeline failed on backend");
  });

  it("throws KieError on GENERATE_AUDIO_FAILED and other error statuses", async () => {
    const errorStatuses = [
      "CREATE_TASK_FAILED",
      "GENERATE_AUDIO_FAILED",
      "SENSITIVE_WORD_ERROR",
      "CALLBACK_EXCEPTION",
    ];

    for (const status of errorStatuses) {
      globalThis.fetch = createMockFetch(async (input, init) => {
        const url = String(input);

        if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              code: 200,
              data: { taskId: `task_${status}` },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (url.includes("/api/v1/generate/record-info")) {
          return new Response(
            JSON.stringify({
              code: 200,
              data: { status },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        return new Response("Not found", { status: 404 });
      });

      const generator = new KieMusicGenerator({
        apiKey: "test-kie-key",
        pollIntervalMs: 0,
      });

      let caughtError: KieError | undefined;
      try {
        await generator.compose({
          prompt: "Test music prompt",
          seconds: 15,
          instrumental: true,
        });
      } catch (err) {
        if (err instanceof KieError) {
          caughtError = err;
        }
      }

      expect(caughtError).toBeDefined();
      expect(caughtError?.status).toBe(500);
      expect(caughtError?.code).toBe(status);
    }
  });

  it("throws KieError when Suno succeeds but returns no audioUrl", async () => {
    globalThis.fetch = createMockFetch(async (input, init) => {
      const url = String(input);

      if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            code: 200,
            data: { taskId: "task_empty_audio" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/v1/generate/record-info")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              status: "SUCCESS",
              response: { sunoData: [] },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("Not found", { status: 404 });
    });

    const generator = new KieMusicGenerator({
      apiKey: "test-kie-key",
      pollIntervalMs: 0,
    });

    let caughtError: KieError | undefined;
    try {
      await generator.compose({
        prompt: "Music with missing audioUrl",
        seconds: 15,
        instrumental: true,
      });
    } catch (err) {
      if (err instanceof KieError) {
        caughtError = err;
      }
    }

    expect(caughtError).toBeDefined();
    expect(caughtError?.status).toBe(500);
    expect(caughtError?.code).toBe("NO_AUDIO_URL");
  });

  it("throws KieError when audio file download fails", async () => {
    globalThis.fetch = createMockFetch(async (input, init) => {
      const url = String(input);

      if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            code: 200,
            data: { taskId: "task_download_error" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/v1/generate/record-info")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              status: "SUCCESS",
              response: {
                sunoData: [{ audioUrl: "https://mock.kie.cdn/broken.mp3" }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://mock.kie.cdn/broken.mp3") {
        return new Response("Forbidden", { status: 403 });
      }

      return new Response("Not found", { status: 404 });
    });

    const generator = new KieMusicGenerator({
      apiKey: "test-kie-key",
      pollIntervalMs: 0,
    });

    let caughtError: KieError | undefined;
    try {
      await generator.compose({
        prompt: "Audio download 403",
        seconds: 15,
        instrumental: true,
      });
    } catch (err) {
      if (err instanceof KieError) {
        caughtError = err;
      }
    }

    expect(caughtError).toBeDefined();
    expect(caughtError?.status).toBe(403);
    expect(caughtError?.code).toBe("DOWNLOAD_FAILED");
  });

  it("throws KieError on polling timeout", async () => {
    globalThis.fetch = createMockFetch(async (input, init) => {
      const url = String(input);

      if (url.endsWith("/api/v1/generate") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            code: 200,
            data: { taskId: "task_timeout" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/v1/generate/record-info")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: { status: "PENDING" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("Not found", { status: 404 });
    });

    const generator = new KieMusicGenerator({
      apiKey: "test-kie-key",
      pollIntervalMs: 1,
      pollTimeoutMs: 10,
    });

    let caughtError: KieError | undefined;
    try {
      await generator.compose({
        prompt: "Timing out task",
        seconds: 15,
        instrumental: true,
      });
    } catch (err) {
      if (err instanceof KieError) {
        caughtError = err;
      }
    }

    expect(caughtError).toBeDefined();
    expect(caughtError?.status).toBe(408);
    expect(caughtError?.code).toBe("TIMEOUT");
  });

  it("throws UNAUTHORIZED when apiKey is missing", async () => {
    delete process.env.KIE_API_KEY;

    const generator = new KieMusicGenerator({});

    let caughtError: KieError | undefined;
    try {
      await generator.compose({
        prompt: "No API key provided",
        seconds: 15,
        instrumental: true,
      });
    } catch (err) {
      if (err instanceof KieError) {
        caughtError = err;
      }
    }

    expect(caughtError).toBeDefined();
    expect(caughtError?.status).toBe(401);
    expect(caughtError?.code).toBe("UNAUTHORIZED");
  });

  it("throws KieError when submit fails with HTTP or API error", async () => {
    // HTTP 502 Bad Gateway
    globalThis.fetch = createMockFetch(async () => {
      return new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" });
    });

    const generator = new KieMusicGenerator({ apiKey: "test-key" });

    let httpError: KieError | undefined;
    try {
      await generator.compose({
        prompt: "Fail on submit",
        seconds: 15,
        instrumental: true,
      });
    } catch (err) {
      if (err instanceof KieError) {
        httpError = err;
      }
    }

    expect(httpError).toBeDefined();
    expect(httpError?.status).toBe(502);

    // API code !== 200
    globalThis.fetch = createMockFetch(async () => {
      return new Response(
        JSON.stringify({ code: 422, msg: "Prompt violates policy" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    let apiError: KieError | undefined;
    try {
      await generator.compose({
        prompt: "Policy violation",
        seconds: 15,
        instrumental: true,
      });
    } catch (err) {
      if (err instanceof KieError) {
        apiError = err;
      }
    }

    expect(apiError).toBeDefined();
    expect(apiError?.code).toBe(422);
    expect(apiError?.message).toContain("Prompt violates policy");
  });
});
