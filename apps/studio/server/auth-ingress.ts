import type { StudioServerDeps } from "./deps.ts";

export const AUTH_INGRESS_PATH = "studioAdmission/authIngress";
export const AUTH_INGRESS_MAX_REQUESTS = 10_000;

/** A single rolling budget shared by every listener and all four public authentication endpoints. */
export async function takeAuthIngress(deps: StudioServerDeps): Promise<number | null> {
  const limit = deps.config.authIngress;
  if (limit === undefined) return null;
  const now = deps.clock.now();
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(limit.requests) || limit.requests < 1
    || limit.requests > AUTH_INGRESS_MAX_REQUESTS || !Number.isSafeInteger(limit.windowMs) || limit.windowMs < 1
    || now > Number.MAX_SAFE_INTEGER - limit.windowMs) throw new Error("invalid authentication ingress budget");
  return deps.db.transaction(async (tx) => {
    const raw = await tx.get<unknown>(AUTH_INGRESS_PATH);
    let stamps: readonly number[] = [];
    if (raw !== null) {
      if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid authentication ingress state");
      const record = raw as Record<string, unknown>;
      if (record.format !== "studio-auth-ingress-v1" || !Array.isArray(record.stamps) || record.stamps.length > AUTH_INGRESS_MAX_REQUESTS
        || !record.stamps.every((stamp: unknown) => typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp >= 0
          && stamp <= Number.MAX_SAFE_INTEGER - limit.windowMs)) throw new Error("invalid authentication ingress state");
      stamps = record.stamps as number[];
    }
    const live = stamps.filter((stamp) => now < stamp + limit.windowMs);
    if (live.length >= limit.requests) {
      const oldest = Math.min(...live);
      return Math.max(1, Math.ceil((oldest + limit.windowMs - now) / 1000));
    }
    tx.set(AUTH_INGRESS_PATH, { format: "studio-auth-ingress-v1", stamps: [...live, now] });
    return null;
  });
}
