import { expect, test } from "bun:test";

test("TSX workers prohibit network fetches", () => {
  const targetUrl = "https://example.invalid/";

  expect(() => fetch(targetUrl)).toThrow(
    `Network access prohibited in deterministic test suite: fetch('${targetUrl}')`
  );
});
