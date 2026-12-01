import { describe, expect, test } from "bun:test";
import { failureLabel } from "../../src/hosted/studio/agent-candidates.ts";
import { StudioMediaRefused } from "../../src/hosted/studio/media-store.ts";

describe("what a failed continuation is logged as", () => {
  test("names a storage refusal's step and what was thrown there", () => {
    const refused = new StudioMediaRefused("storage_unavailable", { phase: "persist", cause: Object.assign(new Error("no space left on /var/secret"), { code: "ENOSPC" }) });
    expect(failureLabel(refused)).toBe("StudioMediaRefused phase=persist thrown=Error/ENOSPC");
  });

  test("keeps a failed verify and a missing readback apart from each other and from a thrown error", () => {
    expect(failureLabel(new StudioMediaRefused("storage_unavailable", { phase: "verify_failed" }))).toBe("StudioMediaRefused phase=verify_failed");
    expect(failureLabel(new StudioMediaRefused("storage_unavailable", { phase: "readback_missing" }))).toBe("StudioMediaRefused phase=readback_missing");
  });

  test("never carries a message, a path or a value: other errors log their class name, and odd parts are dropped", () => {
    expect(failureLabel(new TypeError("secret /var/x"))).toBe("TypeError");
    expect(failureLabel("a string with /var/secret")).toBe("string");
    const odd = Object.assign(new Error("x"), { phase: "a path/with secret", thrown: { name: "bad name", code: "enospc" } });
    expect(failureLabel(odd)).toBe("Error");
  });
});
