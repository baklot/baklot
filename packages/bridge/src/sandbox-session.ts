import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { PARENT_ROOT_MARKER, type SandboxLaunch, type SandboxSession } from "./sandbox-launch.ts";

export const SANDBOX_CONTROL_TIMEOUT_MS = 30_000;
export const SANDBOX_READY_DEADLINE_MS = 5_000;


/**
 * The only success a launcher process can report. The deployed launcher does
 * not propagate the child's exit code: a zero child gives (0, null); a nonzero
 * or signalled child gives (1, null) on pipe or file stdio and (null, "SIGPIPE")
 * on Bun's socketpair stdio, where the launcher's own error line meets sockets
 * the sandbox runtime shut down when the child exited. A launch failure is
 * nonzero too. Never derive a child status from launcher stderr: the child
 * writes to the same stream and can print any line.
 */
export function launcherSucceeded(code: number | null, signal: NodeJS.Signals | null): boolean {
 return code === 0 && signal === null;
}
type SpawnChild = typeof spawn;
type ControlResult = { code: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer; error?: Error };

async function control(launch: SandboxLaunch, spawnChild: SpawnChild, timeoutMs = SANDBOX_CONTROL_TIMEOUT_MS): Promise<ControlResult> {
 const child = spawnChild(launch.command, [...launch.args], { stdio: ["ignore", "pipe", "pipe"], env: launch.env });
 const stdout: Buffer[] = [], stderr: Buffer[] = [];
 let size = 0, error: Error | undefined;
 const done = Promise.withResolvers<ControlResult>();
 const timer = setTimeout(() => {
  error = new Error("Sandbox control timed out");
  child.kill("SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
  done.resolve({ code: null, signal: "SIGKILL", stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), error });
 }, timeoutMs);
 for (const [stream, sink] of [[child.stdout, stdout], [child.stderr, stderr]] as const) stream?.on("data", (chunk: Buffer) => {
  size += chunk.length;
  if (size > 65_536) { error = new Error("Sandbox control output exceeded limit"); child.kill("SIGKILL"); }
  else sink.push(Buffer.from(chunk));
 });
 child.once("error", cause => { error = cause; });
 child.once("close", (code, signal) => { clearTimeout(timer); done.resolve({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), ...(error ? { error } : {}) }); });
 return done.promise;
}

export class SandboxRun {
 readonly name: string;
 readyAttempts = 0;
 private state: "idle" | "creating" | "failed" | "created" | "verified" = "idle";
 private closed = false;
 private starting?: Promise<void>;
 private closing?: Promise<void>;
 private child?: ChildProcessWithoutNullStreams;
 constructor(private readonly session: SandboxSession, private readonly spawnChild: SpawnChild = spawn) { this.name = session.name; }
 start(): Promise<void> {
  if (this.state !== "idle" || this.closed) throw new Error("Sandbox session is not idle");
  this.state = "creating";
  this.starting = this.create();
  return this.starting;
 }
 private async create(): Promise<void> {
  const started = await control(this.session.start, this.spawnChild);
  if (started.error || !launcherSucceeded(started.code, started.signal)) { this.state = "failed"; throw new Error(`Sandbox start failed: ${started.error?.message ?? started.stderr.toString().slice(-1024)}`); }
  this.state = "created";
  const deadline = Date.now() + SANDBOX_READY_DEADLINE_MS;
  while (!this.closed && Date.now() < deadline) {
   this.readyAttempts++;
   const ready = await control(this.session.ready, this.spawnChild, Math.max(1, deadline - Date.now()));
   if (this.closed) break;
   const value = ready.stdout.toString();
   if (launcherSucceeded(ready.code, ready.signal) && value === PARENT_ROOT_MARKER) throw new Error("Sandbox root identity refused");
   if (launcherSucceeded(ready.code, ready.signal) && value === this.session.nonce) { this.state = "verified"; return; }
   const pause = Promise.withResolvers<void>();
   setTimeout(pause.resolve, 100);
   await pause.promise;
  }
  throw new Error(this.closed ? "Sandbox session closed" : "Sandbox readiness failed");
 }
 exec(): ChildProcessWithoutNullStreams {
  if (this.state !== "verified" || this.closed || this.child) throw new Error("Sandbox session is not ready");
  this.child = this.spawnChild(this.session.exec.command, [...this.session.exec.args], { stdio: ["pipe", "pipe", "pipe"], env: this.session.exec.env });
  return this.child;
 }
 close(): Promise<void> {
  if (this.closing) return this.closing;
  this.closed = true;
  this.child?.kill("SIGKILL");
  this.closing = this.remove();
  return this.closing;
 }
 private async remove(): Promise<void> {
  try { await this.starting; } catch { /* Failed starts may still have created a sandbox. */ }
  if (this.state === "idle") return;
  const removed = await control(this.session.remove, this.spawnChild);
  if (removed.error || !launcherSucceeded(removed.code, removed.signal)) throw new Error(`Sandbox removal failed: ${removed.error?.message ?? removed.stderr.toString().slice(-1024)}`);
 }
}

/**
 * Executes a sandboxed session and returns the launcher process result.
 * Note: `status` and `signal` describe the launcher process, never the child.
 */
export async function runSession(session: SandboxSession, options: { input?: Buffer; maxBuffer?: number; timeoutMs?: number; spawnChild?: SpawnChild } = {}): Promise<{ name: string; status: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer; error?: Error; readyAttempts: number }> {
 const run = new SandboxRun(session, options.spawnChild);
 let status: number | null = null, signal: NodeJS.Signals | null = null, error: Error | undefined;
 const stdout: Buffer[] = [], stderr: Buffer[] = [];
 let size = 0;
 const timer = setTimeout(() => { error = new Error("Sandbox session timed out"); void run.close().catch(() => { }); }, options.timeoutMs ?? 60_000);
 try {
  await run.start();
  const child = run.exec();
  for (const [stream, sink] of [[child.stdout, stdout], [child.stderr, stderr]] as const) stream.on("data", (chunk: Buffer) => {
   size += chunk.length;
   if (size > (options.maxBuffer ?? 8 * 1024 * 1024)) { error = new Error("Sandbox output exceeded limit"); child.kill("SIGKILL"); }
   else sink.push(Buffer.from(chunk));
  });
  const done = Promise.withResolvers<void>();
  child.once("error", done.reject);
  child.stdin.once("error", done.reject);
  child.once("close", (code, sig) => { status = code; signal = sig; done.resolve(); });
  child.stdin.end(options.input);
  await done.promise;
 } catch (cause) { error = cause instanceof Error ? cause : new Error(String(cause)); }
 finally {
  clearTimeout(timer);
  try { await run.close(); } catch (cause) { error = cause instanceof Error ? cause : new Error(String(cause)); status = null; }
 }
 return { name: run.name, status, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), ...(error ? { error } : {}), readyAttempts: run.readyAttempts };
}
