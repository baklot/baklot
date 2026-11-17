import { describe, expect, it } from "bun:test";
import { KieJobClient } from "../src/kie-job.ts";
import { KieError } from "../src/kie.ts";

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function createMockFetch(handler: FetchHandler): typeof fetch {
  const fn = (input: RequestInfo | URL, init?: RequestInit) => handler(input, init);
  return Object.assign(fn, {
    preconnect: () => { },
  });
}

describe("KieJobClient", () => {
  describe("createTask", () => {
    it("fails loudly when API key is missing", async () => {
      const client = new KieJobClient({ apiKey: "" });
      let threw = false;
      try {
        await client.createTask("test-model", {}, "idemp-1");
      } catch (err) {
        threw = true;
        expect(err instanceof KieError).toBe(true);
        if (err instanceof KieError) {
          expect(err.status).toBe(401);
          expect(err.code).toBe("UNAUTHORIZED");
        }
      }
      expect(threw).toBe(true);
    });

    it("sends authenticated request with idempotency key and returns Submission", async () => {
      let capturedUrl = "";
      let capturedHeaders: Record<string, string> = {};
      let capturedBody: Record<string, unknown> = {};

      const mockFetch = createMockFetch(async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = (init?.headers as Record<string, string>) || {};
        capturedBody = JSON.parse(String(init?.body || "{}"));

        return new Response(
          JSON.stringify({
            code: 200,
            msg: "success",
            data: { taskId: "job-task-12345" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = mockFetch;
        const client = new KieJobClient({ apiKey: "test-kie-key", baseUrl: "https://api.kie.ai" });

        const submission = await client.createTask(
          "wan/2-7-image-to-video",
          { prompt: "Cinematic shot", first_frame_url: "https://example.com/frame.png" },
          "my-idempotency-key",
          40
        );

        expect(capturedUrl).toBe("https://api.kie.ai/api/v1/jobs/createTask");
        expect(capturedHeaders["Authorization"]).toBe("Bearer test-kie-key");
        expect(capturedHeaders["Content-Type"]).toBe("application/json");
        expect(capturedHeaders["Idempotency-Key"]).toBe("my-idempotency-key");
        expect(capturedBody["model"]).toBe("wan/2-7-image-to-video");
        expect(capturedBody["input"]).toEqual({
          prompt: "Cinematic shot",
          first_frame_url: "https://example.com/frame.png",
        });

        expect(submission.providerJobId).toBe("job-task-12345");
        expect(submission.maxCents).toBe(40);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("throws KieError on non-200 or failure response from createTask", async () => {
      const mockFetch = createMockFetch(async () => {
        return new Response(
          JSON.stringify({
            code: 400,
            msg: "Invalid input parameters",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = mockFetch;
        const client = new KieJobClient({ apiKey: "test-key" });

        let threw = false;
        try {
          await client.createTask("test-model", {}, "idemp-key");
        } catch (err) {
          threw = true;
          expect(err instanceof KieError).toBe(true);
          if (err instanceof KieError) {
            expect(err.code).toBe(400);
            expect(err.message).toContain("Invalid input parameters");
          }
        }
        expect(threw).toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("KIE job escaped credential never appears in submission errors or acknowledgements", async () => {
      const originalFetch = globalThis.fetch;
      const key = "provider-private-key";
      const encoded = `\\u0070${key.slice(1)}`;
      const client = new KieJobClient({ apiKey: key });
      try {
        for (const body of [
          `{"code":400,"msg":"${encoded}"}`,
          `{"code":200,"data":{"taskId":"task","details":{"note":"${encoded}"}}}`,
        ]) {
          globalThis.fetch = createMockFetch(async () => new Response(body, { status: 200 }));
          let caught: unknown;
          try { await client.createTask("model", {}, "operation"); } catch (error) { caught = error; }
          expect(caught).toBeInstanceOf(KieError);
          if (!(caught instanceof KieError)) throw new Error("expected KIE refusal");
          expect(caught.code).toBe("UNSAFE_RESPONSE");
          expect(caught.responseBody).toBe("");
          expect(caught.message).not.toContain(key);
        }
        globalThis.fetch = createMockFetch(async () => { throw new KieError(500, "NETWORK", "request failed", `{"secret":"${encoded}"}`); });
        let caught: unknown;
        try { await client.createTask("model", {}, "operation"); } catch (error) { caught = error; }
        expect(caught).toBeInstanceOf(KieError);
        if (!(caught instanceof KieError)) throw new Error("expected KIE refusal");
        expect(caught.code).toBe("UNSAFE_RESPONSE");
        expect(caught.responseBody).toBe("");
      } finally { globalThis.fetch = originalFetch; }
    });
  });

  describe("poll", () => {
    it("returns failed when API key is not configured", async () => {
      const client = new KieJobClient({ apiKey: "" });
      const outcome = await client.poll("task-1");
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") {
        expect(outcome.retryable).toBe(false);
        expect(outcome.reason).toContain("KIE_API_KEY is not configured");
      }
    });

    it("KIE job escaped credential never reaches poll results or output downloads", async () => {
      const originalFetch = globalThis.fetch;
      const key = "provider-private-key";
      const encoded = `\\u0070${key.slice(1)}`;
      let downloads = 0;
      const client = new KieJobClient({ apiKey: key });
      try {
        const nested = `{"resultUrls":["https://download.example/clip.mp4"],"details":{"note":"${encoded}"}}`;
        for (const [status, body] of [
          [200, `{"code":200,"data":{"state":"fail","failMsg":"${encoded}"}}`],
          [401, `{"code":401,"msg":"${encoded}"}`],
          [200, JSON.stringify({ code: 200, data: { state: "success", resultJson: nested } })],
          [200, JSON.stringify({ code: 200, data: { state: "success", resultJson: JSON.stringify({ resultUrls: [`https://download.example/clip.mp4?token=%70${key.slice(1)}`] }) } })],
        ] as const) {
          globalThis.fetch = createMockFetch(async (input) => {
            if (String(input).includes("download.example")) downloads += 1;
            return new Response(body, { status });
          });
          expect(await client.poll("task")).toEqual({ kind: "failed", reason: "KIE poll response cannot be retained safely", retryable: true });
        }
        expect(downloads).toBe(0);
      } finally { globalThis.fetch = originalFetch; }
    });

    it("handles 429 as pending and 500 as retryable failure", async () => {
      let statusToReturn = 429;
      const mockFetch = createMockFetch(async () => {
        return new Response("", { status: statusToReturn });
      });

      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = mockFetch;
        const client = new KieJobClient({ apiKey: "test-key" });

        const outcome429 = await client.poll("task-429");
        expect(outcome429.kind).toBe("pending");

        statusToReturn = 502;
        const outcome500 = await client.poll("task-500");
        expect(outcome500.kind).toBe("failed");
        if (outcome500.kind === "failed") {
          expect(outcome500.retryable).toBe(true);
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("treats an API-body 429 inside HTTP 200 as pending, preserving the existing provider job", async () => {
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = createMockFetch(async () => new Response(
          JSON.stringify({ code: 429, msg: "Your call frequency is too high. Please try again later.", data: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ));
        const client = new KieJobClient({ apiKey: "test-key" });
        expect(await client.poll("existing-job-id")).toEqual({ kind: "pending" });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("handles pending states (waiting, queuing, generating)", async () => {
      for (const state of ["waiting", "queuing", "generating"]) {
        const mockFetch = createMockFetch(async () => {
          return new Response(
            JSON.stringify({
              code: 200,
              data: { taskId: "task-pending", state },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        });

        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = mockFetch;
          const client = new KieJobClient({ apiKey: "test-key" });
          const outcome = await client.poll("task-pending");
          expect(outcome.kind).toBe("pending");
        } finally {
          globalThis.fetch = originalFetch;
        }
      }
    });

    it("handles success state, downloads media bytes, and computes cost", async () => {
      const mockFetch = createMockFetch(async (input) => {
        const url = String(input);
        if (url.includes("download.media.com/output.mp4")) {
          return new Response(new Uint8Array([0x00, 0x01, 0x02, 0x03]), {
            status: 200,
            headers: { "Content-Type": "video/mp4" },
          });
        }
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              taskId: "task-success",
              state: "success",
              resultJson: JSON.stringify({
                resultUrls: ["https://download.media.com/output.mp4"],
              }),
              creditsConsumed: 80,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = mockFetch;
        const client = new KieJobClient({ apiKey: "test-key", centsPerCredit: 0.5 });
        const outcome = await client.poll("task-success");

        expect(outcome.kind).toBe("ready");
        if (outcome.kind === "ready") {
          expect(outcome.bytes.byteLength).toBe(4);
          expect(outcome.mediaType).toBe("video/mp4");
          expect(outcome.costCents).toBe(40); // 80 * 0.5
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("handles fail state and correctly discriminates transient vs permanent failures", async () => {
      // 1. Transient failure
      let failMsg = "Worker node timeout, please retry";
      let failCode = "504";

      const mockFetch = createMockFetch(async () => {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              taskId: "task-fail",
              state: "fail",
              failCode,
              failMsg,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = mockFetch;
        const client = new KieJobClient({ apiKey: "test-key" });

        const transientOutcome = await client.poll("task-fail");
        expect(transientOutcome.kind).toBe("failed");
        if (transientOutcome.kind === "failed") {
          expect(transientOutcome.retryable).toBe(true);
        }

        // 2. Non-transient failure
        failMsg = "Content safety violation: input image violates policy";
        failCode = "400";
        const permanentOutcome = await client.poll("task-fail");
        expect(permanentOutcome.kind).toBe("failed");
        if (permanentOutcome.kind === "failed") {
          expect(permanentOutcome.retryable).toBe(false);
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("handles unknown task states cleanly", async () => {
      const mockFetch = createMockFetch(async () => {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              taskId: "task-unknown",
              state: "aborted_unexpectedly",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = mockFetch;
        const client = new KieJobClient({ apiKey: "test-key" });
        const outcome = await client.poll("task-unknown");
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.retryable).toBe(false);
          expect(outcome.reason).toContain("Unknown KIE task state");
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});
