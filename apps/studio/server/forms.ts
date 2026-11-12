/** A request body the key or limits forms refuse. The message names the field, never a value (no key, no amount echo). */
export type FormRefusalCode = "invalid_payload" | "unknown_provider" | "key_missing";

export class FormRefused extends Error {
 readonly code: FormRefusalCode;

 constructor(code: FormRefusalCode, message: string = code) {
  super(message);
  this.name = "FormRefused";
  this.code = code;
 }
}

export function objectOf(value: unknown, what: string): Record<string, unknown> {
 if (typeof value !== "object" || value === null || Array.isArray(value)) throw new FormRefused("invalid_payload", `${what} must be a JSON object`);
 return value as Record<string, unknown>;
}

export function stringOf(value: unknown, field: string): string {
 if (typeof value !== "string" || value.length === 0) throw new FormRefused("invalid_payload", `${field} must be a non-empty string`);
 return value;
}

/** A whole number of micro-USD at or above `minimum`. Refuses a fraction, a string and an unsafe integer. */
export function microsOf(value: unknown, field: string, minimum: number): number {
 if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
  throw new FormRefused("invalid_payload", `${field} must be a whole number of micros, at least ${minimum}`);
 }
 return value;
}
