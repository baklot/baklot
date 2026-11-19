import type { StudioActivityView } from "../../../packages/pipeline/src/hosted/studio/activity.ts";
import type { LimitsForm, StudioLimitsView } from "../../../packages/pipeline/src/hosted/studio/limits-view.ts";
import type { StudioModelPageView, StudioProviderPageView, StudioProvidersView } from "../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioSpendPage } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { getJson, postJson, timeZone } from "./api.ts";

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
  /** A category the server does not know is refused. With none, the server opens on its first category. */
  providers: (category: string | null) => getJson<StudioProvidersView>(`/api/studio/account/providers?${new URLSearchParams(category === null ? { tz: timeZone() } : { category, tz: timeZone() })}`),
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
