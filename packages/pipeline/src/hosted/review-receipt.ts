export interface ParsedOpenAIReviewReceipt { id: string; model: string; body: string | null; usage: unknown; status: string }
/** Preserve usage even when a response is incomplete, refused or has invalid review content. */
export function parseOpenAIReviewReceipt(raw: Uint8Array): ParsedOpenAIReviewReceipt {
 const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
 if (!value || typeof value !== "object" || Array.isArray(value) || !("id" in value) || typeof value.id !== "string" || !value.id || value.id.length > 500 || !("model" in value) || typeof value.model !== "string" || !value.model) throw new Error("invalid OpenAI response identity");
 const root = value as Record<string, unknown>;
 if (Array.isArray(root.output)) {
  const text: string[] = []; let refusal = false;
  for (const item of root.output) {
   if (!item || typeof item !== "object" || Array.isArray(item)) { refusal = true; continue; }
   const row = item as Record<string, unknown>;
   if (row.type === "reasoning") continue;
   if (row.type !== "message" || !Array.isArray(row.content)) { refusal = true; continue; }
   for (const part of row.content) {
    if (!part || typeof part !== "object" || Array.isArray(part)) { refusal = true; continue; }
    const content = part as Record<string, unknown>;
    if (content.type === "output_text" && typeof content.text === "string") text.push(content.text);
    else refusal = true;
   }
  }
  const status = typeof root.status === "string" ? root.status : "unknown";
  return { id: value.id, model: value.model, body: status === "completed" && !refusal && text.length === 1 ? text[0]! : null, usage: root.usage, status };
 }
 if (Array.isArray(root.choices) && root.choices.length === 1) {
  const choice = root.choices[0];
  if (choice && typeof choice === "object" && !Array.isArray(choice) && "message" in choice && choice.message && typeof choice.message === "object" && !Array.isArray(choice.message) && "content" in choice.message) {
   const body = choice.message.content, complete = "finish_reason" in choice && choice.finish_reason === "stop" && typeof body === "string";
   return { id: value.id, model: value.model, body: complete ? body : null, usage: root.usage, status: complete ? "completed" : "incomplete" };
  }
 }
 return { id: value.id, model: value.model, body: null, usage: root.usage, status: "unknown" };
}
