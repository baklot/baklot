import { describe, expect, it } from "bun:test";
import { PexelsClient, PexelsError, PEXELS_LICENSE_TERMS } from "../src/pexels.ts";

describe("PexelsClient Deterministic", () => {
  it("declares non-empty PEXELS_LICENSE_TERMS covering commercial and non-commercial use", () => {
    expect(PEXELS_LICENSE_TERMS.length).toBeGreaterThan(20);
    expect(PEXELS_LICENSE_TERMS).toContain("free to use for commercial and non-commercial purposes");
  });

  it("throws PexelsError 401 when API key is missing on searchVideos", async () => {
    const client = new PexelsClient("");
    try {
      await client.searchVideos("ocean");
      expect().fail("Expected PexelsError but call succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(PexelsError);
      expect((err as PexelsError).status).toBe(401);
      expect((err as PexelsError).message).toContain("PEXELS_API_KEY is not configured");
    }
  });

  it("constructs client with explicit custom baseUrl and apiKey", () => {
    const client = new PexelsClient("custom-key", "https://custom.pexels.local");
    expect(client).toBeInstanceOf(PexelsClient);
  });
});
