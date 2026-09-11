import { describe, expect, it } from "bun:test";

describe("Deterministic Network Guard", () => {
  it("prohibits fetch calls and throws an error naming the offending URL", () => {
    const targetUrl = "https://api.example.com/v1/prohibited-network-call";
    let caughtError: Error | null = null;
    try {
      fetch(targetUrl);
    } catch (err: unknown) {
      caughtError = err as Error;
    }

    expect(caughtError).not.toBeNull();
    expect(caughtError?.message).toBe(
      `Network access prohibited in deterministic test suite: fetch('${targetUrl}')`
    );
    console.log("Network guard caught error:", caughtError?.message);

    expect(() => fetch(targetUrl)).toThrow(
      `Network access prohibited in deterministic test suite: fetch('${targetUrl}')`
    );
  });

  it("handles Request and URL objects and names the URL in the error", () => {
    const urlObj = new URL("https://api.example.com/v1/url-object-call");
    expect(() => fetch(urlObj)).toThrow(
      `Network access prohibited in deterministic test suite: fetch('${urlObj.toString()}')`
    );

    const reqObj = new Request("https://api.example.com/v1/request-object-call");
    expect(() => fetch(reqObj)).toThrow(
      `Network access prohibited in deterministic test suite: fetch('https://api.example.com/v1/request-object-call')`
    );
  });
});
