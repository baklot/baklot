import type { StudioActivityView } from "../../../packages/pipeline/src/hosted/studio/activity.ts";
import type { LimitsForm, StudioLimitsView } from "../../../packages/pipeline/src/hosted/studio/limits-view.ts";
import type { StudioPriceIndexView } from "../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioCapabilityMatrix, StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioModelPageView, StudioProviderPageView, StudioProvidersView } from "../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import type { StudioUse } from "../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import type { StudioSpendPage } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { getJson, postJson, timeZone } from "./api.ts";

/** Providers as the server reads them: the category's view, with what each provider can make and what the studio can make. */
export type StudioProvidersPage = StudioProvidersView & { readonly matrix: StudioCapabilityMatrix; readonly coverage: StudioCoverage };

/** A prepared owner act: the challenge the passkey signs and the id the record posts back. */
export interface OwnerActStep {
  readonly challengeId: string;
  readonly webAuthnChallenge: string;
  readonly expiresAt: number;
}

/** What a settle answers. The page prints its line, "Settled 1 run." or "Settled <n> runs.". */
export interface SettleAnswer {
  readonly line: string;
}

const LIMITS_PATH = "/api/studio/account/limits";

/**
 * The calls the provider, model, limits, spend and activity screens make. The views are the server's types (type-only:
 * no server code reaches the client). Every write passes the CSRF token the session reported (L69).
 */
export const providersApi = {
  /**
   * A category the server does not know is refused. With none, the server opens on its first category. The matrix is read for
   * commercial work unless the page asks for non-commercial work. A page that reads again in place passes the render's
   * signal here and on Prices and Setup, so a superseded read is aborted and its answer, a refusal included, never arrives.
   */
  providers: (category: string | null, use: StudioUse = "commercial", signal?: AbortSignal) => getJson<StudioProvidersPage>(`/api/studio/account/providers?${new URLSearchParams({
    ...(category === null ? {} : { category }), ...(use === "commercial" ? {} : { use }), tz: timeZone(),
  })}`, undefined, signal),
  /** What the studio can make, for the owner's notice on the studio home. The home's signal ends the read when it is left. */
  coverage: (signal?: AbortSignal) => getJson<StudioCoverage>("/api/studio/account/coverage", undefined, signal),
  /** The price index for one kind of work and one use. A kind the server does not know is refused. */
  prices: (kind: string, use: StudioUse, signal?: AbortSignal) => getJson<StudioPriceIndexView>(`/api/studio/account/prices?${new URLSearchParams({ kind, use })}`, undefined, signal),
  /** Setup for one use: what the studio can make and the steps that add the rest, for commercial work unless it names the other. */
  setup: (use: StudioUse, signal?: AbortSignal) =>
    getJson<StudioSetupView>(use === "commercial" ? "/api/studio/account/setup" : `/api/studio/account/setup?${new URLSearchParams({ use })}`, undefined, signal),
  /** Skips a provider in setup, or brings it back. The answer is setup read again for the same use. */
  setupSkip: (csrfToken: string, provider: string, skipped: boolean, use: StudioUse) =>
    postJson<StudioSetupView>(use === "commercial" ? "/api/studio/account/setup/skip" : `/api/studio/account/setup/skip?${new URLSearchParams({ use })}`, { provider, skipped }, csrfToken),
  provider: (provider: string) => getJson<StudioProviderPageView>(`/api/studio/account/providers/${encodeURIComponent(provider)}?${zone()}`),
  model: (provider: string, model: string) =>
    getJson<StudioModelPageView>(`/api/studio/account/providers/${encodeURIComponent(provider)}/models/${encodeURIComponent(model)}?${zone()}`),
  spend: (productionId: string) => getJson<StudioSpendPage>(`${productionPath(productionId)}/spend`),
  activity: (productionId: string) => getJson<StudioActivityView>(`${productionPath(productionId)}/activity?${zone()}`),
  settleOptions: (csrfToken: string, productionId: string, operationIds: readonly string[]) =>
    postJson<OwnerActStep>(`${productionPath(productionId)}/spend/settle/options`, { operationIds }, csrfToken),
  settle: (csrfToken: string, productionId: string, challengeId: string, response: unknown) =>
    postJson<SettleAnswer>(`${productionPath(productionId)}/spend/settle`, { challengeId, response }, csrfToken),
  /** The limits for one production, or for the newest one when none is named. */
  limits: (productionId: string | null) => getJson<StudioLimitsView>(productionId === null ? LIMITS_PATH : `${LIMITS_PATH}?${new URLSearchParams({ productionId })}`),
  limitsOptions: (csrfToken: string, form: LimitsForm) => postJson<OwnerActStep>("/account/limits/options", form, csrfToken),
  limitsSave: (csrfToken: string, challengeId: string, response: unknown) => postJson<unknown>("/account/limits", { challengeId, response }, csrfToken),
  /** Runs the provider's key test now. Asks for no passkey; the server allows one test a minute for each provider. */
  keyTest: (csrfToken: string, provider: string) => postJson<{ readonly probe: unknown }>("/account/keys/test", { provider }, csrfToken),
};

function zone(): URLSearchParams {
  return new URLSearchParams({ tz: timeZone() });
}

function productionPath(productionId: string): string {
  return `/api/studio/productions/${encodeURIComponent(productionId)}`;
}
