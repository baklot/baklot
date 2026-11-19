import type { StudioWorkSweep } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import type { StudioRouteModule } from "../http.ts";
import { verifySweeperToken, type SweeperKeys } from "../work-auth.ts";

export const STUDIO_WORK_SWEEP_PATH = "/__work/sweep";
export const STUDIO_WORK_SWEEP_BUDGET_MS = 45_000;

export interface StudioWorkMount {
  readonly email: string;
  readonly audience: string;
  readonly keys: SweeperKeys;
  readonly clock: () => number;
  sweep(): Promise<StudioWorkSweep>;
}

/** With no configured identity the route is not mounted at all. */
export function studioWorkRoutes(mount: StudioWorkMount | null): StudioRouteModule {
  if (mount === null) return [];
  return [{
    method: "POST",
    path: STUDIO_WORK_SWEEP_PATH,
    allowAuthorization: true,
    artifactScope: "self",
    handle: async (ctx) => {
      const authorization = ctx.headers.authorization;
      const token = typeof authorization === "string" ? /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(authorization)?.[1] : undefined;
      if (token === undefined || !await verifySweeperToken(token, {
        audience: mount.audience,
        email: mount.email,
        now: mount.clock(),
        keys: mount.keys,
      })) {
        ctx.json(401, { error: "unauthenticated" });
        return;
      }
      ctx.json(200, await mount.sweep());
    },
  }];
}
