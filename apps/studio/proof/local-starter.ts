import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { studioRuntimeOf } from "../server/app.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";

/**
 * The starter production seeded into a local stack's in-memory store for one of its accounts, through the one starter
 * fixture writer. It takes the stack started in this process, so it reaches no deployed stack and no route a person could
 * call. Ordinary creation is the New production form and its own proof, never this.
 */
export function seedLocalStarterProduction(stack: StudioLocalStack, accountId: string, title: string, createToken?: string): Promise<string> {
  return seedStarterFixture(studioRuntimeOf(stack.deps), accountId, title, createToken);
}
