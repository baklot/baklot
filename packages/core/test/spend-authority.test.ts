import { describe, expect, it } from "bun:test";
import {
  currentSpendGrant,
  enterSpendGrant,
  grantAnalysisSpend,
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

        // atlas.llm is analysis
        const res = await paidFetch(
          "atlas.llm",
          "https://api.atlascloud.ai/v1/chat/completions",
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
          "atlas.llm",
          "https://api.atlascloud.ai/v1/chat/completions",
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
