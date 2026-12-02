import { describe, expect, test } from "bun:test";
import { STUDIO_LOUDNESS_STANDARDS } from "../../../packages/core/src/studio/loudness-standards.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioPolicy } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { loudnessRoutes } from "../server/routes/editorial-loudness.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const ACCOUNT = "acct_loudness_owner", NOW = Date.UTC(2026, 10, 24, 12), productionId = "loudness-test";
const address = { accountId: ACCOUNT, productionId }, person = { kind: "person" as const, accountId: ACCOUNT };

async function request(port: number, method: "GET" | "POST", path: string, session?: SignedIn, body?: unknown, extra: Record<string, string> = {}) {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const result = await loopbackRequest(port, { method, path, headers: {
    ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}), ...(method === "POST" ? { origin: "http://localhost:4317" } : {}),
    ...(bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {}), ...extra,
  }, body: bytes });
  return { status: result.status, body: JSON.parse(result.body) as Record<string, unknown> };
}

describe("owner's program loudness", () => {
  test("only a listed standard can be chosen; after a mix revision the route refuses a second choice", async () => {
    const db = new MemoryStateDatabase(), deps = testDeps({ db, clock: { now: () => NOW } });
    const owner = await signIn(deps, ACCOUNT), outsider = await signIn(deps, "acct_loudness_other");
    await seedStudioStarter(db, address, person, { clock: () => NOW });
    await ensureStudioTitle(db, address, "Loudness test");
    const rt = studioRuntimeOf(deps);
    const [first, second] = STUDIO_LOUDNESS_STANDARDS.standards;
    if (!first || !second) throw new Error("the standard catalog needs two entries");
    await withServer(deps, [loudnessRoutes(rt)], async (port) => {
      const stage = `/api/studio/productions/${productionId}/stages/mix`, path = `/api/studio/productions/${productionId}/loudness`;
      const digest = async () => {
        const reply = await request(port, "GET", stage, owner);
        expect(reply.status).toBe(200);
        if (typeof reply.body.viewDigest !== "string") throw new Error("mix view has no digest");
        return reply.body.viewDigest;
      };
      const initial = await digest();
      expect(await request(port, "POST", path, owner, { viewDigest: initial, standard: "not-listed" })).toMatchObject({ status: 400, body: { error: "invalid_standard" } });
      expect(await request(port, "POST", path, outsider, { viewDigest: initial, standard: first.id })).toMatchObject({ status: 404, body: { error: "not_found" } });
      expect(await request(port, "POST", path, owner, { viewDigest: initial, standard: first.id }, { "x-csrf-token": "bad" })).toMatchObject({ status: 403, body: { error: "csrf_refused" } });
      const selected = await request(port, "POST", path, owner, { viewDigest: initial, standard: first.id });
      expect(selected.status).toBe(200);
      const policy = await readStudioPolicy(db, address);
      expect(policy.programLoudness).toMatchObject({ standard: first.id, targetLufs: first.targetLufs, chosenBy: person });
      const program = { targetLufs: first.targetLufs, toleranceLu: first.toleranceLu, maxTruePeakDbfs: first.maxTruePeakDbfs, maxLoudnessRangeLu: first.maxLoudnessRangeLu };
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "mix", type: "mix", baseRevision: null, author: person, origin: "human_edit", summary: "A mix",
        content: { schemaVersion: 2, standard: first.id, program, rule: "linear", stems: { voice: { gainDb: 0 }, score: { gainDb: 0 }, bed: { gainDb: 0 }, effect: { gainDb: 0 } } } }, { clock: () => NOW });
      const current = await digest();
      expect(await request(port, "POST", path, owner, { viewDigest: current, standard: second.id })).toMatchObject({ status: 409, body: { error: "loudness_fixed" } });
      expect((await readStudioPolicy(db, address)).programLoudness?.standard).toBe(first.id);
    });
  });
});
