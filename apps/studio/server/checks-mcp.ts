import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ControlMedium } from "../../../packages/core/src/studio/common.ts";
import { checkJudgeSchema } from "../../../packages/core/src/studio/gate-release.ts";
import { checkConfirmationSchema, hasStudioReleaseOrderedChecks } from "../../../packages/core/src/studio/check-confirmation.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioCheckView, studioCheckRunMet, StudioCheckRefused, studioCheckCallHeadPath, studioCheckCallPath, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckCandidate, type StudioCheckCall, type StudioCheckRun, type StudioCheckSources } from "../../../packages/pipeline/src/hosted/studio/control-sets.ts";
import { studioCheckLatestReadPath } from "../../../packages/pipeline/src/hosted/studio/control-runs.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../../packages/pipeline/src/hosted/studio/dependency-graph.ts";
import type { StudioSharedAgent } from "./mcp-shared.ts";
import { accountPath, type StudioAccountRecord } from "./identity.ts";
import { AgentAccessLost } from "./oauth.ts";

const tools: readonly Tool[] = [{
 name: "studio_checks_confirmations",
 description: "Reads the current example-set runs and person calls. It changes nothing.",
 inputSchema: { type: "object", properties: {}, additionalProperties: false },
 annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}];
function failure(error: string): CallToolResult { return { isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }] }; }
async function visible(db: StateDatabase, sources: StudioCheckSources, agent: StudioSharedAgent): Promise<boolean> {
 return db.transaction(async tx => {
  await agent.fence(tx);
  return sources.allowed({ kind: "person", accountId: agent.principal.onBehalfOf }, tx);
 });
}
async function call(db: StateDatabase, sources: StudioCheckSources, agent: StudioSharedAgent, name: string, args: unknown): Promise<CallToolResult> {
 if (name !== "studio_checks_confirmations") return failure("unknown_tool");
 try {
  if (!await visible(db, sources, agent)) return failure("unknown_tool");
  if (typeof args !== "object" || args === null || Array.isArray(args) || Object.keys(args).length !== 0) return failure("invalid_arguments");
  const seen = new Set<string>();
  const sets: { instrument: string; medium: ControlMedium; manifestDigest: string; runId: string | null; runDigest: string | null; callId: string | null; recordDigest: string | null; call: StudioCheckCall | null; candidate: StudioCheckCandidate }[] = [];
  for (const node of STUDIO_DEPENDENCY_GRAPH().evidence) {
   if (node.authority === "human") continue;
   for (const medium of node.media) {
    const key = `${node.instrument}\u0000${medium}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
     const person = { kind: "person" as const, accountId: agent.principal.onBehalfOf };
     let view = await readStudioCheckView(db, sources, node.instrument, medium, person);
     if (view.candidate.manifest.kind === "read") {
      const pointer = await db.get<{ manifestDigest?: unknown; judge?: unknown }>(studioCheckLatestReadPath(node.instrument, medium));
      const judge = checkJudgeSchema.safeParse(pointer?.judge);
      if (pointer?.manifestDigest === view.candidate.manifestDigest && judge.success) view = await readStudioCheckView(db, sources, node.instrument, medium, person, judge.data);
     }
     sets.push({ instrument: node.instrument, medium, manifestDigest: view.candidate.manifestDigest, runId: view.run?.runId ?? null, runDigest: view.run ? studioDigest(view.run) : null, callId: view.latestCall?.callId ?? null, recordDigest: view.latestCall?.recordDigest ?? null, call: view.latestCall, candidate: view.candidate });
    } catch (error) {
     if (!(error instanceof StudioCheckRefused) || error.code !== "not_found") throw error;
    }
   }
  }
  return await db.transaction(async tx => {
   await agent.fence(tx);
   if (!await sources.allowed({ kind: "person", accountId: agent.principal.onBehalfOf }, tx)) return failure("unknown_tool");
   const output = [];
   for (const set of sets) {
    const call = set.call;
    let confirmation = null;
    if (call?.call === "accept" && call.instrument === set.instrument && call.medium === set.medium && call.manifestDigest === set.manifestDigest && await sources.allowed(call.actor, tx)) {
     const account = await tx.get<StudioAccountRecord>(accountPath(call.actor.accountId));
     const digest = studioDigest({ schema: "studio-check-confirmation-v1", instrument: call.instrument, medium: call.medium, manifestDigest: call.manifestDigest, runId: call.runId, runDigest: call.runDigest, checks: call.checks, judge: call.judge });
     const storedCall = await tx.get<StudioCheckCall>(studioCheckCallPath(call.instrument, call.medium, call.callId));
     const run = await tx.get<StudioCheckRun>(studioCheckRunPath(call.instrument, call.medium, call.runId));
     const head = await tx.get<{ runId: string; runDigest: string }>(studioCheckRunHeadPath(call.instrument, call.medium, call.manifestDigest, call.judge));
     const callHead = await tx.get<{ callId: string }>(studioCheckCallHeadPath(call.instrument, call.medium, call.manifestDigest, call.judge));
     if (account?.format === "studio-account-v1" && digest === call.recordDigest && Number.isFinite(new Date(call.at).getTime())
      && storedCall !== null && studioDigest(storedCall) === studioDigest(call) && run !== null && studioDigest(run) === call.runDigest
      && head?.runId === call.runId && head.runDigest === call.runDigest && callHead?.callId === call.callId
      && studioCheckRunMet(set.candidate, run) && studioDigest(run.checks) === studioDigest(call.checks) && studioDigest(run.judge) === studioDigest(call.judge)) {
      const value = {
       schemaVersion: 1, instrument: call.instrument, medium: call.medium, callId: call.callId, recordDigest: call.recordDigest,
       manifestDigest: call.manifestDigest, runId: call.runId, runDigest: call.runDigest, confirmedAt: new Date(call.at).toISOString(),
       confirmedBy: account.email, checks: call.checks, judge: call.judge,
       ...(call.goodCount === undefined ? {} : { goodCount: call.goodCount }), ...(call.badCount === undefined ? {} : { badCount: call.badCount }),
      };
      if (checkConfirmationSchema.safeParse(value).success && hasStudioReleaseOrderedChecks(value)) confirmation = value;
     }
    }
    const { candidate: _candidate, ...publicSet } = set;
    const staleAccept = call?.call === "accept" && confirmation === null;
    output.push(staleAccept ? { ...publicSet, call: null, callId: null, recordDigest: null, runId: null, runDigest: null, confirmation } : { ...publicSet, confirmation });
   }
   return { content: [{ type: "text", text: JSON.stringify({ sets: output }) }] };
  });
 } catch (error) {
  if (error instanceof AgentAccessLost) return failure("invalid_token");
  throw error;
 }
}
export const MCP_CHECKS_TOOLS = { tools, visible, call };
