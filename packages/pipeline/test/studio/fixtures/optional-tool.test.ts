import { expect, test } from "bun:test";
import { optionalToolRule } from "./optional-tool.ts";

test("a present tool runs; a missing one skips locally and fails under CI", () => {
  expect(optionalToolRule({}, true)).toBe("run");
  expect(optionalToolRule({ CI: "true" }, true)).toBe("run");
  expect(optionalToolRule({}, false)).toBe("skip");
  expect(optionalToolRule({ CI: "" }, false)).toBe("skip");
  expect(optionalToolRule({ CI: "false", GITHUB_ACTIONS: "0" }, false)).toBe("skip");
  expect(optionalToolRule({ CI: "true" }, false)).toBe("fail");
  expect(optionalToolRule({ GITHUB_ACTIONS: "true" }, false)).toBe("fail");
});
