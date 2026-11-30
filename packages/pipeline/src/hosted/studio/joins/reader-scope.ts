/**
 * A generated bridge is held, so agent material must not include its unsent request. This applies to authors and readers alike, including
 * transitions inside plans, stage sheets, and generation requests for a bridge take.
 */
export const BRIDGE_REQUEST_KEYS: ReadonlySet<string> = new Set(["intent", "prompt", "startFrame", "endFrame", "request", "providerRequest", "providerRequests"]);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isHeldBridgeShape(value: Readonly<Record<string, unknown>>): boolean {
  const target = value["target"];
  return value["method"] === "generated_bridge" || value["kind"] === "bridge-take" || (isRecord(target) && target["kind"] === "bridge-take");
}

/** Project held requests at any depth without changing the stored document or unrelated material. */
export function omitHeldBridgeRequests<T>(value: T): T {
  if (Array.isArray(value)) return value.map((child: unknown) => omitHeldBridgeRequests(child)) as T;
  if (!isRecord(value)) return value;
  const withheld = isHeldBridgeShape(value);
  const projected = Object.fromEntries(Object.entries(value)
    .filter(([key]) => !(withheld && BRIDGE_REQUEST_KEYS.has(key)))
    .map(([key, child]) => [key, omitHeldBridgeRequests(child)]));
  if (value["method"] === "generated_bridge") projected["status"] = "held";
  return projected as T;
}
