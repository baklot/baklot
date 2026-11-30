import { executeRenderJob, RenderRefusal, RenderTimeout } from "../../../../packages/bridge/render-worker/execute.ts";
import { RENDER_METADATA_LIMIT, writeRenderFiles, writeRenderOutcome } from "../../../../packages/bridge/render-worker/framing.ts";
import { loadStudioToolRegistry } from "../../../../packages/pipeline/src/hosted/studio/tools.ts";

/**
 * The local proof stack's render worker child: render-worker/worker.ts, built with the one option the proof stack passes, the
 * interpreter a declared python3 starts (argv[3]). It exists only under apps/studio/proof: the deployed worker file takes no such option.
 */
async function main(): Promise<void> {
  const header = process.argv[2];
  const interpreter = process.argv[3];
  if (!header || header.length > RENDER_METADATA_LIMIT || !/^[A-Za-z0-9_-]+$/.test(header)) throw new RenderRefusal("invalid job header");
  let job: unknown;
  try { job = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as unknown; }
  catch { throw new RenderRefusal("invalid job header"); }
  const execution = await executeRenderJob(job, process.stdin, loadStudioToolRegistry(), undefined, interpreter === undefined ? {} : { pythonInterpreter: interpreter });
  try {
    process.stderr.write("RENDER_STATUS ok\n");
    writeRenderOutcome(execution.outcome, process.stdout);
    await writeRenderFiles(execution.files, process.stdout);
  } finally { await execution.dispose(); }
}

try { await main(); }
catch (error) {
  const status = error instanceof RenderRefusal ? "refused" : error instanceof RenderTimeout ? "timeout" : "failed";
  process.stderr.write(`RENDER_STATUS ${status}\n`);
  process.exitCode = 1;
}
