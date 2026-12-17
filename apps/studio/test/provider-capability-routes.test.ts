import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StudioCapabilityMatrix, StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { setupRoutes } from "../server/routes/setup.ts";
import { ACCOUNT, admitMember, signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

function parsed<T>(response: LoopbackResponse): T { return JSON.parse(response.body) as T; }

test("owners see matrix and coverage and can skip and resume setup; members see 404", async () => {
 const db = new MemoryStateDatabase();
 const deps = testDeps({ db });
 const session = await signIn(deps, ACCOUNT);
 const member = await signIn(deps, "acct_member_0003", { listed: false });
 await admitMember(db, { accountId: ACCOUNT, productionId: "film_member" }, { ownerEmail: `${ACCOUNT}@example.test`, accountId: "acct_member_0003" });
 await withServer(deps, [providerRoutes(deps), setupRoutes(deps)], async (port) => {
  const request = (method: string, path: string, who?: SignedIn, body?: unknown, headers: Record<string, string> = {}) => loopbackRequest(port, {
   method, path, headers: { ...(who === undefined ? {} : { cookie: who.cookie, "x-csrf-token": who.csrf }), origin: deps.config.publicOrigin, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : Buffer.from(JSON.stringify(body)),
  });
  const paths = ["/api/studio/account/providers", "/api/studio/account/coverage", "/api/studio/account/setup"];
  for (const path of paths) {
   expect((await request("GET", path)).status).toBe(401);
   expect((await request("GET", path, member)).status).toBe(404);
   expect((await request("GET", `${path}?use=invalid`, session)).status).toBe(400);
  }
  const list = await request("GET", paths[0]!, session);
  expect(list.status).toBe(200);
  const page = parsed<{ matrix: StudioCapabilityMatrix; coverage: StudioCoverage }>(list);
  expect(page.matrix.rows.length).toBeGreaterThan(0);
  expect(page.matrix.columns.length).toBeGreaterThan(0);
  expect(page.matrix.rows.every((row) => row.cells.length === page.matrix.columns.length)).toBe(true);
  expect(page.matrix.use).toBe("commercial");
  const coverage = await request("GET", paths[1]!, session);
  expect(coverage.status).toBe(200);
  expect(parsed<StudioCoverage>(coverage).headline).toBe(page.coverage.headline);
  const nonCommercial = parsed<{ matrix: StudioCapabilityMatrix }>(await request("GET", `${paths[0]}?use=non_commercial`, session));
  expect(nonCommercial.matrix.use).toBe("non_commercial");
  const setup = await request("GET", paths[2]!, session);
  expect(setup.status).toBe(200);
  const { steps, keyProviders } = parsed<StudioSetupView>(setup);
  const directory = page.matrix.rows.filter((row) => row.routed).map(({ provider, name, path, key }) => ({ provider, name, path, key }));
  expect(keyProviders).toEqual(directory);
  for (const id of ["atlasCloud", "oxen"]) {
   expect(keyProviders.find((row) => row.provider === id)?.path).toBe(`/account/providers/${id}`);
  }
  const personal = parsed<StudioSetupView>(await request("GET", `${paths[2]}?use=non_commercial`, session));
  expect(personal.keyProviders).toEqual(directory);
  expect(steps.length).toBeGreaterThan(0);
  const selected = steps[0]!.provider;
  const skipPath = "/api/studio/account/setup/skip";
  expect((await request("POST", skipPath, undefined, { provider: selected, skipped: true })).status).toBe(401);
  expect((await request("POST", skipPath, member, { provider: selected, skipped: true })).status).toBe(404);
  expect((await request("POST", skipPath, session, { provider: selected, skipped: true }, { origin: "https://wrong.example" })).status).toBe(403);
  for (const body of [{ provider: "unknown", skipped: true }, { provider: "luma", skipped: true }, { provider: selected, skipped: true, extra: true }, { provider: selected }, { provider: selected, skipped: "true" }]) {
   expect((await request("POST", skipPath, session, body)).status).toBe(400);
  }
  expect((await request("POST", skipPath, session, { provider: selected, skipped: true })).status).toBe(200);
  const after = parsed<StudioSetupView>(await request("GET", paths[2]!, session));
  expect(after.skipped.map((row) => row.provider)).toContain(selected);
  expect(after.steps.map((step) => step.provider)).not.toContain(selected);
  expect(after.keyProviders).toEqual(directory);
  const resumed = parsed<StudioSetupView>(await request("POST", skipPath, session, { provider: selected, skipped: false }));
  expect(resumed.steps.map((step) => step.provider)).toContain(selected);
 });
});
