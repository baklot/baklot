import { createRequire } from "node:module";
import { AGENT_SCOPE, listAgentGrants } from "../../apps/studio/server/oauth.ts";
import { FirestoreStateDatabase } from "../../packages/pipeline/src/hosted/firestore-state.ts";
import type { StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";

export async function assistantGrantReport(db: StateDatabase, owner: string): Promise<{ line: string; ok: boolean }> {
  const grants = (await listAgentGrants({ db }, owner)).filter((grant) => grant.revokedAt === null && grant.scope.split(/\s+/).includes(AGENT_SCOPE));
  return { line: `STUDIO ASSISTANTS ${owner}: ${grants.length} active studio:work grants (${grants.map((grant) => grant.clientName).join(", ")})`, ok: grants.length > 0 };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!flag || !["--project", "--database", "--owner"].includes(flag) || !value || value.startsWith("--") || values[flag]) throw new Error("expected --project, --database and --owner");
    values[flag] = value;
  }
  const projectId = values["--project"], databaseId = values["--database"], owner = values["--owner"]?.trim().toLowerCase();
  if (!projectId || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) || !databaseId || !/^(?:\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/.test(databaseId) || !owner || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner)) throw new Error("valid --project, --database and --owner are required");
  const requirePipeline = createRequire(new URL("../../packages/pipeline/package.json", import.meta.url));
  const { Firestore } = requirePipeline("@google-cloud/firestore") as { Firestore: new (options: { projectId: string; databaseId: string }) => ConstructorParameters<typeof FirestoreStateDatabase>[0] };
  const firestore = new Firestore({ projectId, databaseId });
  try {
    const report = await assistantGrantReport(new FirestoreStateDatabase(firestore), owner);
    console.log(report.line);
    if (!report.ok) process.exitCode = 1;
  } finally { await firestore.terminate(); }
}

if (import.meta.main) main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "assistant grants failed"); process.exitCode = 1; });
