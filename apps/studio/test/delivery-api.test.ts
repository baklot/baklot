import { afterEach, expect, test } from "bun:test";
import { api, ApiError, useSession, type SessionView } from "../web/api.ts";
import { stageRefusal } from "../web/refusals.ts";

const original = globalThis.fetch;
const LINK_ID = `link_${"0a1b2c".repeat(4)}`;
const PATH = `/api/studio/productions/prod/delivery/links/${LINK_ID}`;

/** Every request the page sends, answered by `reply`, with the session's CSRF token in place. */
function capture(reply: (path: string) => Response): { readonly path: string; readonly init: RequestInit }[] {
  const requests: { path: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ path: String(input), init: init ?? {} });
    return reply(String(input));
  }) as typeof fetch;
  useSession({ csrfToken: "token" } as SessionView);
  return requests;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  useSession(null);
  globalThis.fetch = original;
});

test("delivery requests carry the session CSRF token and exact bodies", async () => {
  const requests = capture(() => json(200, {}));
  await api.deliveryTimeline("prod", 2);
  await api.deliveryLink("prod", { stageId: "destinations", viewDigest: "digest", file: "master:16x9" });
  await api.deliveryStopLink("prod", LINK_ID);
  await api.deliveryExport("prod", "digest");
  await api.deliveryAgain("prod", "archive", "digest", "work-id");
  expect(requests.map(({ init }) => new Headers(init.headers).get("x-csrf-token"))).toEqual(["token", "token", "token", "token", "token"]);
  expect(requests.map(({ init }) => init.method ?? "GET")).toEqual(["GET", "POST", "POST", "POST", "POST"]);
  expect(requests.map(({ path }) => path.split("?")[0])).toEqual([
    "/api/studio/productions/prod/delivery/timeline/2", "/api/studio/productions/prod/delivery/links", `${PATH}/stop`,
    "/api/studio/productions/prod/delivery/exports", "/api/studio/productions/prod/delivery/again",
  ]);
  // The stop body is exactly `{}`: the route refuses any field.
  expect(requests.slice(1).map(({ init }) => String(init.body))).toEqual([
    JSON.stringify({ stageId: "destinations", viewDigest: "digest", file: "master:16x9" }), "{}", JSON.stringify({ viewDigest: "digest" }),
    JSON.stringify({ stageId: "archive", viewDigest: "digest", workId: "work-id" }),
  ]);
  // A link's sentence and an export's view are read in the page's zone; a stop answers no sentence and names none.
  expect(requests.map(({ path }) => new URL(path, "http://studio.test").searchParams.has("tz"))).toEqual([false, true, false, true, true]);
});

test("a link answers its studio path and sentence as sent, and a stop answers when it stopped", async () => {
  const minted = { linkId: LINK_ID, path: PATH, expiresAt: "2026-11-21T11:00:00.000Z", line: "This link works until 11:00 on 21 November. It opens only for you, signed in to the studio." };
  const stopped = { linkId: LINK_ID, stoppedAt: "2026-11-21T10:05:00.000Z" };
  capture((path) => json(200, path.includes("/stop") ? stopped : minted));
  expect(await api.deliveryLink("prod", { stageId: "archive", viewDigest: "digest", file: `export:dw_${"a".repeat(64)}` })).toEqual(minted);
  expect(await api.deliveryStopLink("prod", LINK_ID)).toEqual(stopped);
  expect(await api.deliveryStopLink("prod", LINK_ID)).toEqual(stopped);
});

test("each refusal of a link, a stop or an export is the server's code, and the page prints its sentence", async () => {
  const refusals = [
    [409, "not_released", "Nothing is released yet."],
    [409, "release_moved", "The release no longer holds. Reload to see what changed."],
    [409, "file_not_released", "That file is not part of the current release."],
    [409, "file_unverified", "That file does not match its digest, so no link was made."],
    [503, "signer_unavailable", "The studio cannot make links here."],
    [409, "link_limit", "This production cannot keep more links."],
    [410, "link_stopped", "This link has stopped working. Make a new one."],
    [409, "export_running", "An audit export is already being made."],
    [409, "view_changed", "This stage changed while you were reading it. Reload and make the call again."],
    [403, "not_an_owner", "This is for the production's owner."],
  ] as const;
  for (const [status, code, sentence] of refusals) {
    capture(() => json(status, { error: code }));
    for (const call of [
      () => api.deliveryLink("prod", { stageId: "destinations", viewDigest: "digest", file: "handoff" }),
      () => api.deliveryStopLink("prod", LINK_ID),
      () => api.deliveryExport("prod", "digest"),
    ]) {
      const error = await call().then(() => null, (refused: unknown) => refused);
      expect(error).toBeInstanceOf(ApiError);
      expect({ status: (error as ApiError).status, code: (error as ApiError).code, sentence: stageRefusal(error) }).toEqual({ status, code, sentence });
    }
  }
});
