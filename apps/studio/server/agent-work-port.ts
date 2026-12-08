import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";

export type StudioAgentAuthorityFence = (tx: StateTransaction) => Promise<void>;
export interface StudioAgentPrincipal { readonly kind: "agent"; readonly clientId: string; readonly onBehalfOf: string }
export const AGENT_WORK_REFUSAL_CODES = ["not_found", "claimed", "not_claimed", "lease_expired", "stale_challenge", "binding_moved", "wrong_tool", "context_too_large", "review_not_ready", "media_unusable", "busy"] as const;
export type StudioAgentWorkRefusalCode = (typeof AGENT_WORK_REFUSAL_CODES)[number];
export function isAgentWorkRefusalCode(code: string): code is StudioAgentWorkRefusalCode { return (AGENT_WORK_REFUSAL_CODES as readonly string[]).includes(code); }
/** The only error the MCP layer passes on, as { error: code }. Any other error is internal_error. */
export class StudioAgentWorkRefused extends Error { readonly code: StudioAgentWorkRefusalCode; constructor(code: StudioAgentWorkRefusalCode) { super(code); this.code = code; this.name = "StudioAgentWorkRefused"; } }
export type StudioWorkKind = "make" | "revise" | "read";
export interface StudioWorkListItem { readonly workId: string; readonly productionId: string; readonly productionTitle: string | null; readonly stageId: string; readonly stageLabel: string; readonly role: string; readonly roleLabel: string; readonly kind: StudioWorkKind; readonly startedBy: { readonly kind: string; readonly at: string }; readonly claimed: boolean }
export interface StudioWorkMedia { readonly id: string; readonly digest: string; readonly kind: "image" | "audio"; readonly mimeType: string; /** content block index; the JSON text block is 0 */ readonly block: number; /** exact bytes with sha256 = digest; base64 into the block, never into the JSON */ readonly bytes: Uint8Array }
export interface StudioWorkRead { readonly workId: string; readonly challengeId: string; readonly kind: StudioWorkKind; readonly stage: { readonly id: string; readonly label: string; readonly purpose: string; readonly question: string }; readonly role: { readonly id: string; readonly label: string; readonly does: string }; readonly rules: readonly string[]; readonly charter: readonly string[]; readonly task: string; readonly answerSchema: unknown; readonly material: { readonly items: readonly unknown[]; readonly digest: string }; readonly notes: readonly { readonly noteId: string; readonly body: string; readonly anchor: unknown }[]; readonly media: readonly StudioWorkMedia[] }
/** As the closed envelope parsed it: present keys only, nothing below the envelope validated or normalized. */
export type StudioWorkAnswer = { readonly kind: "made"; readonly documents: unknown; readonly expectedEffects: unknown; readonly answers: unknown } | { readonly kind: "generation"; readonly generation: Readonly<Record<string, unknown>>; readonly answers: unknown };
export interface StudioReadAnswer { readonly outcome: unknown; readonly text: unknown; readonly evidence: unknown }
export interface StudioAnswerRefusal { readonly code: "invalid_answer" | "work_unusable"; readonly detail: string }
export interface StudioWorkSubmitted { readonly workId: string; readonly result: "candidate" | "refused"; readonly refusal?: StudioAnswerRefusal }
export interface StudioReadSubmitted { readonly workId: string; readonly result: "recorded" | "pass" | "fail" | "held" | "refused"; readonly refusal?: StudioAnswerRefusal }
export interface StudioAgentWorkPort {
  list(input: { readonly principal: StudioAgentPrincipal; readonly productionId?: string }): Promise<{ readonly items: readonly StudioWorkListItem[] }>;
  read(input: { readonly principal: StudioAgentPrincipal; readonly workId: string; readonly authority: StudioAgentAuthorityFence }): Promise<StudioWorkRead>;
  submitWork(input: { readonly principal: StudioAgentPrincipal; readonly workId: string; readonly challengeId: string; readonly answer: StudioWorkAnswer; readonly authority: StudioAgentAuthorityFence }): Promise<StudioWorkSubmitted>;
  submitRead(input: { readonly principal: StudioAgentPrincipal; readonly workId: string; readonly challengeId: string; readonly answer: StudioReadAnswer; readonly authority: StudioAgentAuthorityFence }): Promise<StudioReadSubmitted>;
}
