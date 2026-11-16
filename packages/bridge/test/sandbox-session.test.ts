import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confinedSandboxSession } from "../src/sandbox-launch.ts";
import { launcherSucceeded, SandboxRun, runSession } from "../src/sandbox-session.ts";

const fake = `
const fs = require('fs');
const [log, op, output, behavior, name] = process.argv.slice(1);
fs.appendFileSync(log, op + '\\n');
// A real child must remain alive to exercise close racing process creation.
if (op === 'run' && behavior === 'slow') await new Promise(r => setTimeout(r, 250));
if (op === 'run' && behavior.includes('fail-start')) process.exit(2);
if (op === 'delete' && behavior.includes('fail-delete')) process.exit(3);
if (op === 'delete' && behavior.includes('delete-missing')) {
  process.stderr.write('Error: sandbox not found: sandbox ' + name + ' is not running\\n');
  process.exit(behavior.includes('code-2') ? 2 : 1);
}
if (op === 'delete' && behavior.includes('delete-denied')) {
  process.stderr.write('permission denied\\n');
  process.exit(1);
}
if (op === 'ready') {
  const n = fs.readFileSync(log, 'utf8').split('\\n').filter(x => x === 'ready').length;
  if (behavior === 'retry' && n < 3) process.exit(4);
  process.stdout.write(behavior === 'parent' ? 'parent-root' : output);
}
if (op === 'exec') { for await (const chunk of process.stdin) process.stdout.write(chunk); }
`;

async function setup(behavior = "") {
 const dir = await mkdtemp(join(tmpdir(), "backlot-sandbox-session-"));
 const log = join(dir, "events");
 const session = confinedSandboxSession("decoder", ["/bin/cat"], { timeoutMs: 60_000 });
 const fakeSpawn = ((_: string, args: readonly string[]) => {
  const op = args[0] === "exec" ? (args.includes("/bin/sh") ? "ready" : "exec") : args[0];
  if (op === "exec" && behavior === "sigpipe-exec") {
   return spawn("/bin/sh", ["-c", 'printf "exec\\n" >>"$1"; cat >/dev/null; printf %s "$2"; kill -PIPE $$', "sh", log, "hello"], { stdio: ["pipe", "pipe", "pipe"] });
  }
  return spawn(process.execPath, ["-e", fake, log, op ?? "unknown", session.nonce, behavior, session.name], { stdio: ["pipe", "pipe", "pipe"] });
 }) as typeof spawn;
 const events = async () => (await readFile(log, "utf8")).trim().split("\n");
 return { dir, session, fakeSpawn, events };
}

describe("launcherSucceeded contract", () => {
 it("only succeeds on code 0 with null signal", () => {
  expect(launcherSucceeded(0, null)).toBe(true);
  expect(launcherSucceeded(1, null)).toBe(false);
  expect(launcherSucceeded(7, null)).toBe(false);
  expect(launcherSucceeded(null, "SIGPIPE")).toBe(false);
  expect(launcherSucceeded(null, "SIGKILL")).toBe(false);
  expect(launcherSucceeded(null, null)).toBe(false);
  expect(launcherSucceeded(0, "SIGPIPE")).toBe(false);
 });
});

describe("sandbox session lifecycle", () => {
 it("retries readiness and deletes after streaming exactly once", async () => {
  const fixture = await setup("retry");
  try {
   const result = await runSession(fixture.session, { input: Buffer.from("hello"), spawnChild: fixture.fakeSpawn });
   expect(result.error).toBeUndefined();
   expect(result.status).toBe(0);
   expect(result.stdout.toString()).toBe("hello");
   expect(result.readyAttempts).toBe(3);
   expect(await fixture.events()).toEqual(["run", "ready", "ready", "ready", "exec", "delete"]);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
 });
 it("rejects the parent root and still removes the sandbox", async () => {
  const fixture = await setup("parent");
  try {
   const result = await runSession(fixture.session, { spawnChild: fixture.fakeSpawn });
   expect(result.error?.message).toContain("root identity");
   expect(await fixture.events()).toEqual(["run", "ready", "delete"]);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
 });
 it("accepts a missing sandbox after the session child exits", async () => {
  const fixture = await setup("delete-missing");
  try {
   const result = await runSession(fixture.session, { input: Buffer.from("hello"), spawnChild: fixture.fakeSpawn });
   expect(result.error).toBeUndefined();
   expect(result.status).toBe(0);
   expect(result.stdout.toString()).toBe("hello");
   expect(await fixture.events()).toEqual(["run", "ready", "exec", "delete"]);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
 });
 it("still reports a failed start when cleanup finds no sandbox", async () => {
  const fixture = await setup("fail-start,delete-missing");
  try {
   const result = await runSession(fixture.session, { spawnChild: fixture.fakeSpawn });
   expect(result.error?.message).toContain("start failed");
   expect(await fixture.events()).toEqual(["run", "delete"]);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
 });
 it("reports other delete failures with their exit code and message", async () => {
  for (const [behavior, code, message] of [
   ["delete-denied", 1, "permission denied"],
   ["delete-missing,code-2", 2, "sandbox not found"],
  ] as const) {
   const fixture = await setup(behavior);
   try {
    const result = await runSession(fixture.session, { spawnChild: fixture.fakeSpawn });
    expect(result.error?.message).toContain(`code=${code}`);
    expect(result.error?.message).toContain(message);
    expect((await fixture.events()).at(-1)).toBe("delete");
   } finally { await rm(fixture.dir, { recursive: true, force: true }); }
  }
 });
 it("fails closed on start and deletion failures", async () => {
  for (const behavior of ["fail-start", "fail-delete", "fail-start,fail-delete"]) {
   const fixture = await setup(behavior);
   try {
    const result = await runSession(fixture.session, { spawnChild: fixture.fakeSpawn });
    expect(result.error?.message).toContain(behavior === "fail-start" ? "start failed" : "removal failed");
    expect((await fixture.events()).at(-1)).toBe("delete");
   } finally { await rm(fixture.dir, { recursive: true, force: true }); }
  }
 });
 it("waits for in-flight creation before removing once and refuses execution", async () => {
  const fixture = await setup("slow");
  try {
   const run = new SandboxRun(fixture.session, fixture.fakeSpawn);
   const starting = run.start();
   const closing = run.close();
   await expect(starting).rejects.toThrow();
   await Promise.all([closing, run.close()]);
   expect(() => run.exec()).toThrow();
   expect(await fixture.events()).toEqual(["run", "delete"]);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
 });
 it("handles sigpipe on exec without claiming success", async () => {
  const fixture = await setup("sigpipe-exec");
  try {
   const result = await runSession(fixture.session, { spawnChild: fixture.fakeSpawn });
   expect(result.error).toBeUndefined();
   expect(result.stdout.toString()).toBe("hello");
   expect(result.status).toBeNull();
   expect(result.signal).toBe("SIGPIPE");
   expect(launcherSucceeded(result.status, result.signal)).toBe(false);
   expect(await fixture.events()).toEqual(["run", "ready", "exec", "delete"]);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
 });
});
