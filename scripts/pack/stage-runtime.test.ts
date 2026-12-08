import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageRuntime } from "./stage-runtime.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(extra: string[] = []) {
 const base = mkdtempSync(join(tmpdir(), "pack-stage-")); roots.push(base);
 const pack = join(base, "pack"); const out = join(base, "out");
 mkdirSync(join(pack, "content"), { recursive: true });
 mkdirSync(join(pack, "checks", "nested"), { recursive: true });
 for (const file of ["release.json", "index.ts", "content/evidence.json", "checks/nested/tool.sh", "canary.txt"]) writeFileSync(join(pack, file), file);
 chmodSync(join(pack, "checks/nested/tool.sh"), 0o751);
 const runtime = ["pack.json", "release.json", "index.ts", "content/evidence.json", "checks/**", ...extra];
 writeFileSync(join(pack, "pack.json"), JSON.stringify({ runtime }));
 return { base, pack, out, runtime };
}

test("copies declared recursive files and modes, not undeclared files", () => {
 const { pack, out } = fixture(); stageRuntime(pack, out);
 expect(readFileSync(join(out, "checks/nested/tool.sh"), "utf8")).toBe("checks/nested/tool.sh");
 expect(statSync(join(out, "checks/nested/tool.sh")).mode & 0o777).toBe(0o751);
 expect(() => readFileSync(join(out, "canary.txt"))).toThrow();
});
test.each(["../outside", "/etc/passwd", "missing/**", "checks/../index.ts", "checks//x"]) ("rejects invalid or unmatched declaration %s", (path) => {
 const { pack, out } = fixture([path]); expect(() => stageRuntime(pack, out)).toThrow();
});
test("rejects symlinks including undeclared links", () => {
 const { base, pack, out } = fixture(); symlinkSync(base, join(pack, "escape"));
 expect(() => stageRuntime(pack, out)).toThrow("symlink");
});
test("refuses to write over an existing staging tree", () => {
 const { pack, out } = fixture(); mkdirSync(out); writeFileSync(join(out, "existing"), "keep");
 expect(() => stageRuntime(pack, out)).toThrow("empty");
 expect(readFileSync(join(out, "existing"), "utf8")).toBe("keep");
});
