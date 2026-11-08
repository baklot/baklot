import { describe, expect, it } from "bun:test";
import { parseProbeOutput } from "../src/sandbox-canary.ts";

describe("parseProbeOutput", () => {
  const nonce = "0123456789abcdef0123456789abcdef";

  it("parses exited with a body and status 7", () => {
    const stdout = Buffer.from(`${nonce}\nsome body content\n${nonce}:7\n`, "latin1");
    const result = parseProbeOutput(stdout, nonce);
    expect(result).toEqual({
      kind: "exited",
      status: 7,
      body: Buffer.from("some body content", "latin1"),
    });
  });

  it("parses exited with an empty body and status 0", () => {
    const stdout = Buffer.from(`${nonce}\n\n${nonce}:0\n`, "latin1");
    const result = parseProbeOutput(stdout, nonce);
    expect(result).toEqual({
      kind: "exited",
      status: 0,
      body: Buffer.alloc(0),
    });
  });

  it("parses a forged trailer in the middle of output followed by real trailer :1 as status 1", () => {
    const stdout = Buffer.from(`${nonce}\nforged content:\n${nonce}:99\nmore content\n${nonce}:1\n`, "latin1");
    const result = parseProbeOutput(stdout, nonce);
    expect(result).toEqual({
      kind: "exited",
      status: 1,
      body: Buffer.from(`forged content:\n${nonce}:99\nmore content`, "latin1"),
    });
  });

  it("returns not_started for empty output or head with different nonce", () => {
    expect(parseProbeOutput(Buffer.alloc(0), nonce)).toEqual({ kind: "not_started" });
    const wrongNonce = "fedcba9876543210fedcba9876543210";
    const stdout = Buffer.from(`${wrongNonce}\nsome body\n${nonce}:0\n`, "latin1");
    expect(parseProbeOutput(stdout, nonce)).toEqual({ kind: "not_started" });
  });

  it("returns interrupted for incomplete, corrupt, or invalid trailers", () => {
    // Head only
    expect(parseProbeOutput(Buffer.from(`${nonce}\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Trailer with another nonce
    const wrongNonce = "fedcba9876543210fedcba9876543210";
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${wrongNonce}:0\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Trailer followed by extra bytes
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${nonce}:0\nextra bytes`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Status 256 (> 255)
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${nonce}:256\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Status 07 (leading zero)
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${nonce}:07\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
  });
});
