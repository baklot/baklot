import { describe, expect, it } from "bun:test";

describe("KieVideoGenerator Live", () => {
  it("proves reachability of KIE.ai API and credential validity with live credit check", async () => {
    const apiKey = process.env.KIE_API_KEY;
    if (!apiKey || apiKey.trim() === "") {
      throw new Error("KIE_API_KEY is not set. Live tests require KIE_API_KEY.");
    }

    const res = await fetch("https://api.kie.ai/api/v1/chat/credit", {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: number; msg: string; data: number };
    expect(body.code).toBe(200);
    expect(body.msg).toBe("success");
    expect(typeof body.data).toBe("number");
    expect(body.data).toBeGreaterThan(0);
    console.log("KIE.ai reachability confirmed. Live credit balance:", body.data);
  });
});
