import { describe, expect, it } from "bun:test";
import {
  currentSpendGrant,
  enterSpendGrant,
  grantAnalysisSpend,
  grantAnimaticNarrationSpend,
  grantAnimaticScoreSpend,
  grantLiveTestSpend,
  grantProductionSpend,
  grantSketchSpend,
  grantTestSpend,
  IntentRequired,
  paidFetch,
  SpendRefused,
  withSpendGrant,
  type VerifiedIntentLock,
} from "../src/spend-authority.ts";

const validLock: VerifiedIntentLock = {
  kind: "essay-film",
  productionId: "test-prod",
  relicId: "relic-123",
  version: 1,
  versionDigest: "digest-abc",
  decisionId: "dec-456",
  approver: "jason@example.com",
  verifiedAt: new Date().toISOString(),
};

describe("Spend authority", () => {
  describe("Grant factories", () => {
    it("grantSketchSpend returns sketch grant", () => {
      const grant = grantSketchSpend();
      expect(grant.kind).toBe("sketch");
    });

    it("grantAnalysisSpend returns analysis grant", () => {
      const grant = grantAnalysisSpend();
      expect(grant.kind).toBe("analysis");
    });

    it("grantProductionSpend allows valid essay-film lock and refuses any other kind", () => {
      const grant = grantProductionSpend(validLock);
      expect(grant.kind).toBe("production");
      if (grant.kind === "production") {
        expect(grant.lock).toEqual(validLock);
      }
      expect(() => {
        grantProductionSpend({ ...validLock, kind: "commercial" as unknown as "essay-film" });
      }).toThrow(SpendRefused);

      expect(() => {
        grantProductionSpend(null as unknown as VerifiedIntentLock);
      }).toThrow(SpendRefused);
    });

    it("grantAnimaticScoreSpend allows valid essay-film lock and positive safe integer cap, and refuses non-essay-film and invalid caps", () => {
      const grant = grantAnimaticScoreSpend(validLock, 100);
      expect(grant.kind).toBe("animatic-score");
      if (grant.kind === "animatic-score") {
        expect(grant.lock).toEqual(validLock);
        expect(grant.capCents).toBe(100);
      }

      // Refuses lock kind other than essay-film
      expect(() => {
        grantAnimaticScoreSpend({ ...validLock, kind: "commercial" as unknown as "essay-film" }, 100);
      }).toThrow(SpendRefused);

      expect(() => {
        grantAnimaticScoreSpend(null as unknown as VerifiedIntentLock, 100);
      }).toThrow(SpendRefused);

      // Refuses caps of 0, -1, and 1.5
      expect(() => grantAnimaticScoreSpend(validLock, 0)).toThrow(SpendRefused);
      expect(() => grantAnimaticScoreSpend(validLock, -1)).toThrow(SpendRefused);
      expect(() => grantAnimaticScoreSpend(validLock, 1.5)).toThrow(SpendRefused);
    });

    it("grantAnimaticNarrationSpend allows valid essay-film lock and positive safe integer cap, and refuses non-essay-film and invalid caps", () => {
      const grant = grantAnimaticNarrationSpend(validLock, 100);
      expect(grant.kind).toBe("animatic-narration");
      if (grant.kind === "animatic-narration") {
        expect(grant.lock).toEqual(validLock);
        expect(grant.capCents).toBe(100);
      }

      // Refuses lock kind other than essay-film
      expect(() => {
        grantAnimaticNarrationSpend({ ...validLock, kind: "commercial" as unknown as "essay-film" }, 100);
      }).toThrow(SpendRefused);

      expect(() => {
        grantAnimaticNarrationSpend(null as unknown as VerifiedIntentLock, 100);
      }).toThrow(SpendRefused);

      // Refuses caps of 0, -1, and 1.5
      expect(() => grantAnimaticNarrationSpend(validLock, 0)).toThrow(SpendRefused);
      expect(() => grantAnimaticNarrationSpend(validLock, -1)).toThrow(SpendRefused);
      expect(() => grantAnimaticNarrationSpend(validLock, 1.5)).toThrow(SpendRefused);
    });

    it("grantTestSpend allows when guard marker is present and throws when BACKLOT_TEST_LIVE is set", () => {
      // In deterministic runner, marker is set by setup.ts
      const grant = grantTestSpend();
      expect(grant.kind).toBe("test");

      process.env.BACKLOT_TEST_LIVE = "1";
      try {
        expect(() => grantTestSpend()).toThrow(SpendRefused);
      } finally {
        delete process.env.BACKLOT_TEST_LIVE;
      }
    });
    it("grantLiveTestSpend allows when BACKLOT_TEST_LIVE is set and cap is <= 20, and refuses otherwise", () => {
      delete process.env.BACKLOT_TEST_LIVE;
      expect(() => grantLiveTestSpend("animatic-score", 20)).toThrow(SpendRefused);

      process.env.BACKLOT_TEST_LIVE = "1";
      try {
        expect(() => grantLiveTestSpend("animatic-score", 25)).toThrow(SpendRefused);
        expect(() => grantLiveTestSpend("animatic-score", 0)).toThrow(SpendRefused);
        expect(() => grantLiveTestSpend("animatic-score", -5)).toThrow(SpendRefused);
        expect(() => grantLiveTestSpend("animatic-score", 10.5)).toThrow(SpendRefused);

        expect(() =>
          grantLiveTestSpend("animatic-score", 20, { ...validLock, kind: "commercial" as unknown as "essay-film" })
        ).toThrow(SpendRefused);

        const scoreGrant = grantLiveTestSpend("animatic-score", 20);
        expect(scoreGrant.kind).toBe("animatic-score");
        if (scoreGrant.kind === "animatic-score") {
          expect(scoreGrant.capCents).toBe(20);
          expect(scoreGrant.lock.kind).toBe("essay-film");
        }

        const narrationGrant = grantLiveTestSpend("animatic-narration", 15);
        expect(narrationGrant.kind).toBe("animatic-narration");
        if (narrationGrant.kind === "animatic-narration") {
          expect(narrationGrant.capCents).toBe(15);
          expect(narrationGrant.lock.kind).toBe("essay-film");
        }
      } finally {
        delete process.env.BACKLOT_TEST_LIVE;
      }
    });
  });

  describe("withSpendGrant and nesting", () => {
    it("tracks current grant and nests without leaking", () => {
      enterSpendGrant(undefined);
      expect(currentSpendGrant()).toBeUndefined();

      const sketch = grantSketchSpend();
      const analysis = grantAnalysisSpend();

      withSpendGrant(sketch, () => {
        expect(currentSpendGrant()?.kind).toBe("sketch");

        withSpendGrant(analysis, () => {
          expect(currentSpendGrant()?.kind).toBe("analysis");
        });

        expect(currentSpendGrant()?.kind).toBe("sketch");
      });

      expect(currentSpendGrant()).toBeUndefined();
    });
  });

  describe("paidFetch enforcement", () => {
    it("outside a grant: throws IntentRequired naming the endpoint and ADR 0008", async () => {
      enterSpendGrant(undefined);
      expect(currentSpendGrant()).toBeUndefined();

      let caught: unknown = null;
      try {
        await paidFetch("kie.video", "https://api.kie.ai/api/v1/jobs/createTask");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(IntentRequired);
      expect(caught).toBeInstanceOf(SpendRefused);
      const err = caught as IntentRequired;
      expect(err.endpointId).toBe("kie.video");
      expect(err.message).toContain("kie.video");
      expect(err.message).toContain("0008");
      expect(err.message).toBe(
        "Paid call to kie.video refused: no spend grant. Paid generation needs a greenlit intent lock (docs/decisions/0008)."
      );
    });

    it("refuses unknown endpoint id", async () => {
      await withSpendGrant(grantTestSpend(), async () => {
        expect(paidFetch("unknown.provider", "https://api.example.com")).rejects.toThrow(SpendRefused);
      });
    });

    it("refuses when endpoint id does not match URL host or path prefix", async () => {
      await withSpendGrant(grantTestSpend(), async () => {
        // Wrong host
        await expect(
          paidFetch("kie.video", "https://api.other.com/api/v1/jobs/createTask")
        ).rejects.toThrow(SpendRefused);

        // Wrong path prefix
        await expect(
          paidFetch("kie.video", "https://api.kie.ai/wrong/path")
        ).rejects.toThrow(SpendRefused);
      });
    });

    it("allows only the two current KIE music job paths", async () => {
      let calls = 0;
      const fake = async () => { calls++; return new Response("ok"); };
      await withSpendGrant(grantProductionSpend(validLock), async () => {
        await paidFetch("kie.music", "https://api.kie.ai/api/v1/jobs/createTask", { method: "POST" }, fake);
        await paidFetch("kie.music", "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=job", undefined, fake);
        await expect(paidFetch("kie.music", "https://api.kie.ai/api/v1/jobs/createTask/extra", undefined, fake)).rejects.toThrow(SpendRefused);
        await expect(paidFetch("kie.music", "https://api.kie.ai/api/v1/jobs/deleteTask", undefined, fake)).rejects.toThrow(SpendRefused);
        await expect(paidFetch("kie.music", "https://other.example/api/v1/jobs/createTask", undefined, fake)).rejects.toThrow(SpendRefused);
      });
      expect(calls).toBe(2);
    });

    it("sketch grant allows sketch models and refuses video generation", async () => {
      await withSpendGrant(grantSketchSpend(), async () => {
        // atlas.image has sketchModel: true
        let mockCalled = false;
        const mockFetch = async () => {
          mockCalled = true;
          return new Response("ok", { status: 200 });
        };

        const res = await paidFetch(
          "atlas.image",
          "https://api.atlascloud.ai/api/v1/model/generateImage",
          undefined,
          mockFetch as unknown as typeof fetch
        );
        expect(res.status).toBe(200);
        expect(mockCalled).toBe(true);

        // fal.video is video generation, not sketchModel
        await expect(
          paidFetch("fal.video", "https://queue.fal.run/fal-ai/kling-video/v2/text-to-video")
        ).rejects.toThrow(SpendRefused);
      });
    });

    it("analysis grant allows analysis endpoints and refuses generation", async () => {
      await withSpendGrant(grantAnalysisSpend(), async () => {
        let mockCalled = false;
        const mockFetch = async () => {
          mockCalled = true;
          return new Response("ok", { status: 200 });
        };

        // openai.chat is analysis
        const res = await paidFetch(
          "openai.chat",
          "https://api.openai.com/v1/chat/completions",
          undefined,
          mockFetch as unknown as typeof fetch
        );
        expect(res.status).toBe(200);
        expect(mockCalled).toBe(true);

        // kie.video is generation -> refused
        await expect(
          paidFetch("kie.video", "https://api.kie.ai/api/v1/jobs/createTask")
        ).rejects.toThrow(SpendRefused);
      });
    });

    it("animatic-score grant allows atlas.audio and refuses other endpoints with 0010", async () => {
      await withSpendGrant(grantAnimaticScoreSpend(validLock, 100), async () => {
        let mockCalled = false;
        const mockFetch = async () => {
          mockCalled = true;
          return new Response("ok", { status: 200 });
        };

        // atlas.audio is allowed
        const res = await paidFetch(
          "atlas.audio",
          "https://api.atlascloud.ai/api/v1/model/generateAudio",
          undefined,
          mockFetch as unknown as typeof fetch,
        );
        expect(res.status).toBe(200);
        expect(mockCalled).toBe(true);

        const forbiddenEndpoints: Array<{ id: string; url: string }> = [
          { id: "atlas.image", url: "https://api.atlascloud.ai/api/v1/model/generateImage" },
          { id: "atlas.video", url: "https://api.atlascloud.ai/api/v1/model/generateVideo" },
          { id: "atlas.balance", url: "https://api.atlascloud.ai/public/v1/balance" },
          { id: "kie.music", url: "https://api.kie.ai/api/v1/generate" },
          { id: "elevenlabs.music", url: "https://api.elevenlabs.io/v1/music" },
          { id: "replicate.music", url: "https://api.replicate.com/v1" },
        ];

        for (const ep of forbiddenEndpoints) {
          let caught: unknown = null;
          try {
            await paidFetch(ep.id, ep.url);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(SpendRefused);
          const spendErr = caught as SpendRefused;
          expect(spendErr.endpointId).toBe(ep.id);
          expect(spendErr.message).toContain(ep.id);
          expect(spendErr.message).toContain("0010");
          expect(spendErr.message).toBe(
            `Paid call to ${ep.id} refused under animatic-score grant: only atlas.audio is permitted (docs/decisions/0010).`,
          );
        }
      });

    });

    it("animatic-narration grant allows atlas.audio and refuses other endpoints with 0010", async () => {
      const forbiddenEndpoints: Array<{ id: string; url: string }> = [
        { id: "atlas.image", url: "https://api.atlascloud.ai/api/v1/model/generateImage" },
        { id: "atlas.video", url: "https://api.atlascloud.ai/api/v1/model/generateVideo" },
        { id: "atlas.balance", url: "https://api.atlascloud.ai/public/v1/balance" },
        { id: "kie.music", url: "https://api.kie.ai/api/v1/generate" },
        { id: "elevenlabs.music", url: "https://api.elevenlabs.io/v1/music" },
        { id: "replicate.music", url: "https://api.replicate.com/v1" },
      ];
      const narrationGrant = grantAnimaticNarrationSpend(validLock, 100);
      await withSpendGrant(narrationGrant, async () => {
        let mockCalled = false;
        const mockFetch = async () => {
          mockCalled = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        };

        const res = await paidFetch(
          "atlas.audio",
          "https://api.atlascloud.ai/api/v1/model/generateAudio",
          { method: "POST" },
          mockFetch as unknown as typeof fetch,
        );
        expect(res.status).toBe(200);
        expect(mockCalled).toBe(true);

        for (const ep of forbiddenEndpoints) {
          let caught: unknown = null;
          try {
            await paidFetch(ep.id, ep.url);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(SpendRefused);
          const spendErr = caught as SpendRefused;
          expect(spendErr.endpointId).toBe(ep.id);
          expect(spendErr.message).toContain(ep.id);
          expect(spendErr.message).toContain("0010");
          expect(spendErr.message).toBe(
            `Paid call to ${ep.id} refused under animatic-narration grant: only atlas.audio is permitted (docs/decisions/0010).`,
          );
        }
      });
    });

    it("production grant allows all endpoints", async () => {
      await withSpendGrant(grantProductionSpend(validLock), async () => {
        let calledCount = 0;
        const mockFetch = async () => {
          calledCount++;
          return new Response("ok", { status: 200 });
        };

        // Generation endpoint
        await paidFetch(
          "kie.video",
          "https://api.kie.ai/api/v1/jobs/createTask",
          undefined,
          mockFetch as unknown as typeof fetch
        );

        // Analysis endpoint
        await paidFetch(
          "openai.chat",
          "https://api.openai.com/v1/chat/completions",
          undefined,
          mockFetch as unknown as typeof fetch
        );

        expect(calledCount).toBe(2);
      });
    });

    it("test grant allows all endpoints", async () => {
      await withSpendGrant(grantTestSpend(), async () => {
        let calledCount = 0;
        const mockFetch = async () => {
          calledCount++;
          return new Response("ok", { status: 200 });
        };

        await paidFetch(
          "fal.video",
          "https://queue.fal.run/requests",
          undefined,
          mockFetch as unknown as typeof fetch
        );

        await paidFetch(
          "twelvelabs.analysis",
          "https://api.twelvelabs.io/v1.3/tasks",
          undefined,
          mockFetch as unknown as typeof fetch
        );

        expect(calledCount).toBe(2);
      });
    });
  });
});
