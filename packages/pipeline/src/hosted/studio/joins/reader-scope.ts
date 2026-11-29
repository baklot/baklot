/**
 * What a reader of a join may not be handed (L-IJ 3.5): the prompt and the frames a generated bridge would be made from. A bridge is held and
 * never sent, so these fields are an unsent provider request, and a read of the join judges what is on screen, not what was asked for. The
 * author of a join, a make or a revise, keeps its own prompt; every reader (an agent's gate or media read, the plan an assessing agent is
 * given) gets the document through `omitHeldBridgeRequests`.
 *
 * An object is a held bridge when its method is `generated_bridge` (a transition document, or a transition inside a plan) or it names a
 * `bridge-take` (a generation request, or the target one is made for).
 */
export const BRIDGE_REQUEST_KEYS: ReadonlySet<string> = new Set(["prompt", "startFrame", "endFrame", "request", "providerRequest", "providerRequests"]);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isHeldBridgeShape(value: Readonly<Record<string, unknown>>): boolean {
  const target = value["target"];
  return value["method"] === "generated_bridge" || value["kind"] === "bridge-take" || (isRecord(target) && target["kind"] === "bridge-take");
}

/** The value with every held bridge's request fields removed, at any depth. Nothing else changes, and the argument is not modified. */
export function omitHeldBridgeRequests<T>(value: T): T {
  if (Array.isArray(value)) return value.map((child: unknown) => omitHeldBridgeRequests(child)) as T;
  if (!isRecord(value)) return value;
  const withheld = isHeldBridgeShape(value);
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !(withheld && BRIDGE_REQUEST_KEYS.has(key)))
    .map(([key, child]) => [key, omitHeldBridgeRequests(child)])) as T;
}
