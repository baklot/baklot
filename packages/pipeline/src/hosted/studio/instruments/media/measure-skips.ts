import { loadStudioPack } from "../../pack/load.ts";

/** A skipped check must be explicitly permitted by the linked pack. */
export function skipAllowed(operation: string, input: unknown, check: string, reason: string): boolean {
 const skips = loadStudioPack().code.inspectionSkips;
 const rules = Object.hasOwn(skips, operation) ? skips[operation] : undefined;
 const rule = rules !== undefined && Object.hasOwn(rules, check) ? rules[check] : undefined;
 return rule !== undefined && rule.reason === reason && rule.applies(input);
}
