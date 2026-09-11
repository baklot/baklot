import { afterEach, describe, expect, it } from "bun:test";
import { KieError, KieMusicGenerator } from "../src/kie.ts";
import type { MusicRequest } from "../../core/src/ports.ts";

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function createMockFetch(handler: FetchHandler): typeof fetch {
  const fn = (input: RequestInfo | URL, init?: RequestInit) => handler(input, init);
  return Object.assign(fn, {
    preconnect: () => {},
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
