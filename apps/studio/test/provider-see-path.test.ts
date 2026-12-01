import { expect, test } from "bun:test";
import type { CatalogEntry } from "../../../packages/core/src/provider-catalog-entry.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { admitMember } from "./agent-support.ts";
import { studioPriceIndexView } from "../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioReferenceQuotePort } from "../../../packages/pipeline/src/hosted/studio/reference-quote.ts";
import type { StudioCapabilityMatrix, StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioPriceIndexView } from "../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { mintAccountId, writeIdentity } from "../server/identity.ts";
import { openSession, sessionCookieName } from "../server/session.ts";
import { enrollPasskey, GEMINI_KEY, jsonOf, LISTED, OPENAI_KEY, saveKey, send, signIn, startChangeStack } from "./integration-change-support.ts";

const CELL_STATES = ["not_offered", "listed", "not_capable", "held", "non_commercial_only", "needs_key", "key_failing", "out_of_credit", "ready"];

/** PR 1 "See", through the real application: the owner's routes are mounted, a saved key changes the matrix, and nothing else can read them. */
test("the owner sees the matrix, coverage, setup and prices through the running studio, and a saved key turns cells ready", async () => {
  const db = new MemoryStateDatabase();
  const stack = await startChangeStack({ db, accounts: [LISTED] });
  try {
    for (const path of ["/api/studio/account/providers", "/api/studio/account/coverage", "/api/studio/account/setup", "/api/studio/account/prices?kind=shots"]) {
      expect((await send(stack, "GET", path)).status).toBe(401);
    }
    expect((await send(stack, "POST", "/api/studio/account/setup/skip", { json: { provider: "openai", skipped: true } })).status).toBe(401);
    const email = "provider-see-member@example.test";
    const accountId = mintAccountId();
    const memberToken = await db.transaction(async (tx) => {
      writeIdentity(tx, email, accountId, stack.deps.clock.now());
      return openSession(tx, { accountId, email, origin: "email_code", now: stack.deps.clock.now(), fresh: false });
    });
    // Admitted the way an invitation does: a person's session is honoured only while an invitation names them.
    await admitMember(db, { accountId: mintAccountId(), productionId: "film_see_member" }, { ownerEmail: LISTED, accountId, email, at: stack.deps.clock.now() });
    const memberCookie = `${sessionCookieName(stack.deps.config)}=${memberToken}`;
    const memberSession = jsonOf(await send(stack, "GET", "/auth/session", { cookie: memberCookie })) as { standing: string; csrfToken: string };
    expect(memberSession.standing).toBe("member");
    const member = { cookie: memberCookie, csrf: memberSession.csrfToken };
    for (const path of ["/api/studio/account/providers", "/api/studio/account/coverage", "/api/studio/account/setup", "/api/studio/account/prices?kind=shots"]) {
      expect((await send(stack, "GET", path, member)).status).toBe(404);
    }
    expect((await send(stack, "POST", "/api/studio/account/setup/skip", { ...member, json: { provider: "openai", skipped: true } })).status).toBe(404);
    const session = await signIn(stack, LISTED);
    const get = async <T>(path: string): Promise<T> => {
      const response = await send(stack, "GET", path, session);
      expect(response.status).toBe(200);
      return jsonOf(response) as T;
    };
    const before = await get<{ matrix: StudioCapabilityMatrix; coverage: StudioCoverage }>("/api/studio/account/providers");
    expect(before.matrix.rows).toHaveLength(17);
    expect(before.matrix.columns).toHaveLength(12);
    for (const row of before.matrix.rows) for (const cell of row.cells) {
      expect(CELL_STATES).toContain(cell.state);
      expect(cell.text.length).toBeGreaterThan(0);
      expect(cell.state).not.toBe("out_of_credit");
    }
    const openai = (matrix: StudioCapabilityMatrix) => matrix.rows.find((row) => row.provider === "openai")!.cells.find((cell) => cell.kind === "review")!;
    expect(openai(before.matrix).state).toBe("needs_key");

    const auth = await enrollPasskey(stack, session);
    expect((await saveKey(stack, session, auth, "openai", OPENAI_KEY)).status).toBe(200);
    expect((await saveKey(stack, session, auth, "gemini", GEMINI_KEY)).status).toBe(200);
    const after = await get<{ matrix: StudioCapabilityMatrix; coverage: StudioCoverage }>("/api/studio/account/providers");
    expect(openai(after.matrix).state).toBe("ready");
    const reviewKind = (coverage: StudioCoverage) => coverage.kinds.find((kind) => kind.id === "review")!;
    expect(reviewKind(before.coverage)).toMatchObject({ state: "needs_key", fixable: true, path: "/account/setup" });
    expect(reviewKind(after.coverage)).toMatchObject({ state: "ready", ready: false, fixable: true, path: "/account/limits", reason: "Set the making cap" });
    expect((await get<StudioCoverage>("/api/studio/account/coverage")).headline).toBe(after.coverage.headline);

    const setup = await get<StudioSetupView>("/api/studio/account/setup");
    expect(setup.steps.map((step) => step.provider)).not.toContain("openai");
    expect(setup.steps.length).toBeGreaterThan(0);
    const skipped = setup.steps[0]!.provider;
    const skip = await send(stack, "POST", "/api/studio/account/setup/skip", { ...session, json: { provider: skipped, skipped: true } });
    expect(skip.status).toBe(200);
    const afterSkip = await get<StudioSetupView>("/api/studio/account/setup");
    expect(afterSkip.skipped.map((step) => step.provider)).toContain(skipped);
    expect(afterSkip.steps.map((step) => step.provider)).not.toContain(skipped);
    const resume = await send(stack, "POST", "/api/studio/account/setup/skip", { ...session, json: { provider: skipped, skipped: false } });
    expect(resume.status).toBe(200);
    const afterResume = await get<StudioSetupView>("/api/studio/account/setup");
    expect(afterResume.skipped.map((step) => step.provider)).not.toContain(skipped);
    expect(afterResume.steps.map((step) => step.provider)).toContain(skipped);

    const prices = await get<StudioPriceIndexView>("/api/studio/account/prices?kind=shots&use=commercial");
    expect(prices.kind).toBe("shots");
    expect(prices.pick.length).toBeGreaterThan(0);
    const offers = prices.groups.flatMap((group) => group.offers);
    expect(offers.length).toBeGreaterThan(0);
    for (const offer of offers) expect(offer.reference.basis.length).toBeGreaterThan(0);
    expect((await send(stack, "GET", "/api/studio/account/prices?kind=nothing", session)).status).toBe(400);
    expect((await get<StudioPriceIndexView>("/api/studio/account/prices?kind=shots&use=non_commercial")).use).toBe("non_commercial");
    const commercialEffects = await get<StudioPriceIndexView>("/api/studio/account/prices?kind=sound-effects&use=commercial");
    const personalEffects = await get<StudioPriceIndexView>("/api/studio/account/prices?kind=sound-effects&use=non_commercial");
    const commercialOffer = commercialEffects.groups.flatMap((group) => group.offers).find((offer) => offer.provider === "elevenLabs")!;
    const personalOffer = personalEffects.groups.flatMap((group) => group.offers).find((offer) => offer.provider === commercialOffer.provider && offer.model === commercialOffer.model)!;
    expect(commercialOffer.standingLine).toContain("commercial terms");
    expect(personalOffer.standingLine).not.toBe(commercialOffer.standingLine);
  } finally {
    await stack.close();
  }
}, 120_000);

test("changing use changes the price-index pick when an offer has unknown commercial terms", async () => {
  const source = { kind: "provider_document" as const, url: "https://example.test/rates", observedAt: "2026-11-15" };
  const base = loadProviderCatalog().forClass("shot-video").find((entry) => entry.provider === "kie" && "value" in entry.capabilities.startFrame && entry.capabilities.startFrame.value && "value" in entry.capabilities.imageToVideo && entry.capabilities.imageToVideo.value);
  if (base === undefined) throw new Error("missing usable KIE fixture");
  const common = { ...base, operationClasses: ["shot-video" as const], requestShape: undefined, capabilities: { ...base.capabilities, startFrame: { value: true as const, source }, imageToVideo: { value: true as const, source } }, deprecation: { value: { status: "active" as const }, source } };
  const kie: CatalogEntry = { ...common, provider: "kie", model: "fixture-kie", name: "KIE fixture", identity: { unknown: true }, listPrice: { value: { amountMicroUsd: 900, unit: "per_request" }, source }, licence: { commercialUse: { unknown: true } } };
  const atlas: CatalogEntry = { ...common, provider: "atlasCloud", model: "fixture-atlas", name: "Atlas fixture", identity: { unknown: true }, listPrice: { value: { amountMicroUsd: 200, unit: "per_request" }, source }, licence: { commercialUse: { value: "allowed", source } } };
  const entries = [kie, atlas];
  const catalog: ProviderCatalog = { revision: "fixture-revision", entries, entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => entries.filter((item) => item.operationClasses.includes(operationClass)) };
  const quotes: StudioReferenceQuotePort = { async quote(entry, operationClass) { return { provider: entry.provider, model: entry.model, operationClass, basis: entry.provider === "atlasCloud" ? "vendor_prices_each_request" : "catalog_rate", maximumMicroUsd: entry.provider === "atlasCloud" ? null : 100, source: { label: source.url, url: source.url, observedAt: source.observedAt } }; } };
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    for (const provider of ["kie", "atlasCloud"]) tx.set(`providerCredentials/${hostedCredentialDocumentId("account", provider)}`, { schema: 1, state: "active", revision: 1 });
  });
  const options = { catalog, quotes, now: Date.UTC(2026, 10, 16) };
  const commercial = await studioPriceIndexView(db, "account", "shots", "commercial", options);
  const personal = await studioPriceIndexView(db, "account", "shots", "non_commercial", options);
  expect(commercial.pick).toContain("Atlas fixture");
  expect(personal.pick).toContain("KIE fixture");
  expect(commercial.pick).not.toBe(personal.pick);
  expect(commercial.groups.flatMap((group) => group.offers).find((offer) => offer.provider === "kie")?.standingLine).toContain("commercial terms");
});
