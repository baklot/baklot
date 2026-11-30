import type { StudioLocalStack } from "../server/local-stack.ts";
import type { BrowserSession } from "./browser.ts";

/** The part of a lane's stack this check reads: its browser's requests and its server's vendor guard. */
export interface LoopbackChecked {
  readonly session: Pick<BrowserSession, "nonLoopbackRequests">;
  readonly local: { readonly vendor: Pick<StudioLocalStack["vendor"], "refused"> };
}

/**
 * The check a lane passes on (L74): its browser made no request outside loopback, and its server's vendor guard refused no
 * request. lanes.ts runs it on the shared stack after every lane. A lane that drives a stack of its own runs it on that stack
 * as well, because the shared stack's browser and server never see what the lane's own made.
 */
export function requireLoopbackOnly(stack: LoopbackChecked): void {
  const external = stack.session.nonLoopbackRequests();
  const refused = stack.local.vendor.refused();
  if (external.length !== 0 || refused !== 0) throw new Error(`lane proof made non-loopback requests: ${external.join(", ")}; refused vendor requests ${refused}`);
}
