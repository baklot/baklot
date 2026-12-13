import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { get } from "node:http";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { inviteToStudioProduction, type StudioInvitedRole } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { studioMediaUrl } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { ADDRESS, person } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { identityPath, mintAccountId, writeIdentity } from "../server/identity.ts";
import { startStudioLocalStack, type StudioLocalStack, type StudioLocalStackOptions } from "../server/local-stack.ts";
import { passkeyCredentialPath, passkeySummaryPath } from "../server/passkeys.ts";
import { csrfTokenFor, openSession, sessionCookieName } from "../server/session.ts";
import type { StudioStageView } from "../web/api.ts";
import { testBundleDirectory } from "./bundle.ts";
import { enrollPasskey, send, type Session } from "./integration-change-support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";
import type { LoopbackResponse } from "./support.ts";

export interface MemberWorld {
  readonly stack: StudioLocalStack;
  readonly db: MemoryStateDatabase;
  readonly address: StudioAddress;
  readonly owner: Session;
  readonly ownerAuth: SoftwareAuthenticator;
  readonly member: Session;
  readonly memberAuth: SoftwareAuthenticator;
  readonly release: StudioGateRelease;
}

const stacks = new Set<StudioLocalStack>();
export async function closeMemberWorlds(): Promise<void> {
  for (const stack of stacks) {
    await stack.close();
    stacks.delete(stack);
  }
}

async function sessionOf(stack: StudioLocalStack, accountId: string, email: string): Promise<Session> {
  const token = await stack.deps.db.transaction(async (tx) => openSession(tx, {
    accountId, email, origin: "email_code", now: stack.deps.clock.now(), fresh: true,
  }));
  return { cookie: `${sessionCookieName(stack.deps.config)}=${token}`, csrf: csrfTokenFor(token), accountId };
}

/** Invite before opening a version so the real roster and the signed-in account agree. */
export async function serveMemberWorld(db: StateDatabase, release: StudioGateRelease, options: {
  readonly address?: StudioAddress;
  readonly ownerEmail?: string;
  readonly role?: StudioInvitedRole;
  readonly now?: () => number;
  readonly catalog?: StudioLocalStackOptions["catalog"];
  readonly seed?: (memberId: string) => Promise<void>;
} = {}): Promise<MemberWorld> {
  if (!(db instanceof MemoryStateDatabase)) throw new Error("the fixture world is in memory");
  const address = options.address ?? ADDRESS;
  const { accountId } = address;
  const ownerEmail = options.ownerEmail ?? "owner@example.test";
  const memberEmail = "approver@example.test";
  const now = options.now ?? (() => Date.UTC(2026, 10, 12, 9));
  const memberId = mintAccountId();
  await db.transaction(async (tx) => {
    tx.create(identityPath(ownerEmail), { format: "studio-identity-v1", accountId, email: ownerEmail, createdAt: now() });
    tx.create(passkeySummaryPath(accountId), { format: "studio-passkey-summary-v1", active: 0, complete: true });
    writeIdentity(tx, memberEmail, memberId, now());
  });
  await inviteToStudioProduction({ db, clock: now }, address, { owner: person(accountId), email: memberEmail, role: options.role ?? "approver", mintAccount: async () => memberId });
  await options.seed?.(memberId);
  const stack = await startStudioLocalStack({ db, accounts: [ownerEmail], release, clock: { now }, bundleDir: await testBundleDirectory(), ...(options.catalog === undefined ? {} : { catalog: options.catalog }) });
  stacks.add(stack);
  const owner = await sessionOf(stack, accountId, ownerEmail);
  const member = await sessionOf(stack, memberId, memberEmail);
  return { stack, db, address, release, owner, ownerAuth: await enrollPasskey(stack, owner), member, memberAuth: await enrollPasskey(stack, member) };
}

export const stagePath = (world: MemberWorld, stageId: string, tail = "") => `/api/studio/productions/${world.address.productionId}/stages/${stageId}${tail}`;

export async function viewOf(world: MemberWorld, session: Session, stageId: string): Promise<StudioStageView> {
  const reply = await send(world.stack, "GET", stagePath(world, stageId), { cookie: session.cookie });
  expect(reply.status, reply.body).toBe(200);
  return JSON.parse(reply.body) as StudioStageView;
}

export const prepareCall = (world: MemberWorld, session: Session, stageId: string, json: unknown) => send(world.stack, "POST", stagePath(world, stageId, "/calls/prepare"), { ...session, json });
export const recordCall = (world: MemberWorld, session: Session, stageId: string, challengeId: string, response: unknown) => send(world.stack, "POST", stagePath(world, stageId, "/calls/record"), { ...session, json: { challengeId, response } });

export async function ownerConfirmsPrice(world: MemberWorld, stageId: string): Promise<void> {
  const view = await viewOf(world, world.owner, stageId);
  if (!("startsDigest" in view.call) || !view.call.startsDigest) throw new Error(`${stageId} shows the owner no priced accept to confirm`);
  const confirmed = await send(world.stack, "POST", stagePath(world, stageId, "/price"), { ...world.owner, json: { viewDigest: view.viewDigest, startsDigest: view.call.startsDigest, call: "accept" } });
  expect(confirmed.status, confirmed.body).toBe(200);
}

export function errorOf(reply: LoopbackResponse): string {
  const body: unknown = JSON.parse(reply.body);
  if (typeof body !== "object" || body === null || !("error" in body) || typeof body.error !== "string") throw new Error(`no refusal in ${reply.body}`);
  return body.error;
}

export function storeOf(db: MemoryStateDatabase): Map<string, string> {
  return new Map([...db.exportDocuments()].map(([path, value]) => [path, studioDigest(value)]));
}

export function changedBetween(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
}

export async function counterOf(world: MemberWorld, session: Session, auth: SoftwareAuthenticator): Promise<number> {
  const stored = await world.db.get<{ readonly counter: number }>(passkeyCredentialPath(session.accountId, auth.credentialId));
  if (stored === null) throw new Error("the passkey is not enrolled");
  return stored.counter;
}

/** Read the URLs served to this member, including the actual video bytes, without following redirects. */
export async function fetchCurrentPlayerMedia(world: MemberWorld, session: Session, view: StudioStageView): Promise<string[]> {
  if (view.made.kind !== "player") throw new Error(`${view.stage.id} has no player`);
  const { player } = view.made;
  const timeline = player.timelines.find((item) => item.version === player.current);
  if (!timeline || !Object.keys(timeline.media).length) throw new Error(`${view.stage.id} has no current media`);
  const digests = new Set<string>();
  for (const ref of [timeline.otio, ...Object.values(timeline.media)]) {
    expect(ref.url).toBe(studioMediaUrl(world.address.productionId, player.stageId, ref.digest));
    if (digests.has(ref.digest)) continue;
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    get({ host: "127.0.0.1", port: world.stack.port, path: ref.url, headers: { cookie: session.cookie }, agent: false }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`${view.stage.id} ${ref.kind} returned HTTP ${response.statusCode}`));
        return;
      }
      const hash = createHash("sha256");
      response.on("data", (chunk: Buffer) => hash.update(chunk));
      response.on("error", reject);
      response.on("end", () => resolve(`sha256:${hash.digest("hex")}`));
    }).on("error", reject);
    const digest = await promise;
    expect(digest).toBe(ref.digest);
    digests.add(digest);
  }
  return [...digests].sort();
}
