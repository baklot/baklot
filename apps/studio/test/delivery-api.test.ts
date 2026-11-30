import { expect, test } from "bun:test";
import { api, useSession, type SessionView } from "../web/api.ts";

test("delivery requests carry the session CSRF token and exact bodies", async () => {
  const original = globalThis.fetch;
  const requests: { path: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ path: String(input), init: init ?? {} });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  useSession({ csrfToken: "token" } as SessionView);
  try {
    await api.deliveryTimeline("prod", 2);
    await api.deliveryLink("prod", { stageId: "destinations", viewDigest: "digest", file: "handoff" });
    await api.deliveryExport("prod", "digest");
    await api.deliveryAgain("prod", "archive", "digest", "work-id");
    expect(requests.map(({ init }) => new Headers(init.headers).get("x-csrf-token"))).toEqual(["token", "token", "token", "token"]);
    expect(requests.map(({ path }) => path.split("?")[0])).toEqual([
      "/api/studio/productions/prod/delivery/timeline/2", "/api/studio/productions/prod/delivery/links",
      "/api/studio/productions/prod/delivery/exports", "/api/studio/productions/prod/delivery/again",
    ]);
    expect(requests.slice(1).map(({ init }) => JSON.parse(String(init.body)))).toEqual([
      { stageId: "destinations", viewDigest: "digest", file: "handoff" }, { viewDigest: "digest" }, { stageId: "archive", viewDigest: "digest", workId: "work-id" },
    ]);
  } finally {
    useSession(null);
    globalThis.fetch = original;
  }
});
