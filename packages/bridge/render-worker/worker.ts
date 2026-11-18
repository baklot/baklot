import { executeRenderJob, RenderRefusal, RenderTimeout } from "./execute.ts";
import { RENDER_METADATA_LIMIT, writeRenderFiles, writeRenderOutcome } from "./framing.ts";

async function main(): Promise<void> {
  const header = process.argv[2];
  if (!header || header.length > RENDER_METADATA_LIMIT || !/^[A-Za-z0-9_-]+$/.test(header)) throw new RenderRefusal("invalid job header");
  let job: unknown;
  try { job = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as unknown; }
  catch { throw new RenderRefusal("invalid job header"); }
  const execution = await executeRenderJob(job, process.stdin);
  try {
    process.stderr.write("RENDER_STATUS ok\n");
    writeRenderOutcome(execution.outcome, process.stdout);
    await writeRenderFiles(execution.files, process.stdout);
  } finally { await execution.dispose(); }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    const status = error instanceof RenderRefusal ? "refused" : error instanceof RenderTimeout ? "timeout" : "failed";
    process.stderr.write(`RENDER_STATUS ${status}\n`);
    process.exitCode = 1;
  }
}
