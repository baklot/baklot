import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function violations(name: string, source: string): string[] {
  const errors: string[] = [];
  const workflow = object(Bun.YAML.parse(source));
  const events = workflow.on;
  const triggers = typeof events === "string" ? [events] : Array.isArray(events) ? events : Object.keys(object(events));
  if (triggers.some((event: unknown) => event === "pull_request_target" || event === "workflow_run")) errors.push("forbidden trigger");
  if (name === "ci.yml") {
    if (triggers.some((event: unknown) => typeof event !== "string" || !["pull_request", "workflow_call", "schedule"].includes(event))) errors.push("unexpected CI trigger");
    const permissions = object(workflow.permissions);
    if (permissions.contents !== "read" || Object.keys(permissions).length !== 1) errors.push("CI top-level permissions");
  }
  const check = (value: unknown, job?: string): void => {
    if (typeof value === "string") {
      if (/\$\{\{\s*secrets\./i.test(value) && !(name === "release.yml" && job === "dispatch")) errors.push("secret reference");
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) check(item, job); return; }
    const record = object(value);
    if (typeof record.uses === "string" && !record.uses.startsWith("./") && !/^[^@\s]+@[0-9a-f]{40}$/.test(record.uses)) errors.push("unpinned uses");
    if (record.permissions) {
      const permissions = record.permissions;
      if ((typeof permissions === "string" && (permissions === "write-all" || permissions === "write")) ||
          Object.entries(object(permissions)).some(([key, level]) => level === "write" && !(name === "ci.yml" && job && key === "id-token")
            && !(name === "pages.yml" && job === "deploy" && (key === "pages" || key === "id-token")))) {
        if (name !== "release.yml") errors.push("write permission");
      }
    }
    for (const child of Object.values(record)) check(child, job);
  };
  const { jobs, ...top } = workflow;
  check(top);
  for (const [jobName, job] of Object.entries(object(jobs))) check(job, jobName);
  return errors;
}

describe("workflow policy", () => {
  const dir = join(import.meta.dir, "../../.github/workflows");
  for (const name of readdirSync(dir).filter((file) => /\.ya?ml$/.test(file))) {
    test(name, () => expect(violations(name, readFileSync(join(dir, name), "utf8"))).toEqual([]));
  }
  const valid = `on: [pull_request, workflow_call, schedule]\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@0123456789012345678901234567890123456789\n`;
  test("rejects an unpinned action", () => expect(violations("ci.yml", valid.replace(/0123456789012345678901234567890123456789/, "v4"))).toContain("unpinned uses"));
  test("rejects pull_request_target", () => expect(violations("ci.yml", valid.replace("pull_request,", "pull_request_target,"))).toContain("forbidden trigger"));
  test("rejects a write permission", () => expect(violations("ci.yml", valid.replace("contents: read", "contents: write"))).toContain("write permission"));
  const pages = `on:\n  push:\n    branches: [main]\npermissions:\n  contents: read\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    permissions:\n      pages: write\n      id-token: write\n    steps:\n      - uses: actions/deploy-pages@0123456789012345678901234567890123456789\n`;
  test("allows the Pages deploy job to write Pages", () => expect(violations("pages.yml", pages)).toEqual([]));
  test("rejects Pages write outside the deploy job", () => expect(violations("pages.yml", pages.replace("  deploy:", "  build:"))).toContain("write permission"));
  test("rejects contents write in the Pages deploy job", () => expect(violations("pages.yml", pages.replace("pages: write", "contents: write"))).toContain("write permission"));
});
