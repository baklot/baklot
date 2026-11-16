import type { StudioInvitedRole } from "../../../../packages/core/src/studio/invitation.ts";
import { StudioAccessRefused, studioAccessOf, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { inviteToStudioProduction, listStudioInvitations, StudioInvitationRefused, withdrawStudioInvitation } from "../../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { readStudioTitle } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { accountPath, digestOf, resolveAccount, type StudioAccountRecord } from "../identity.ts";
import { invitationMail } from "../invitation-mail.ts";
import { createResendSender, ResendRefusal } from "../mail.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";
import { studioStandingOf } from "../standing.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const INVITATION_ID = /^inv_[A-Za-z0-9_-]{1,128}$/;
const STATUS: Readonly<Record<string, number>> = {
  invalid_email: 400, own_address: 400, invalid_role: 400, not_found: 404,
  too_many_invitations: 409, already_member: 409, screener_conflict: 409, policy_busy: 409,
};

async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (error instanceof StudioAccessRefused || error instanceof StudioInvitationRefused) {
      throw new HttpError(STATUS[error.code] ?? 404, error.code);
    }
    throw error;
  }
}

async function ownerAccess(rt: StudioRuntime, ctx: StudioContext, accountId: string, email: string): Promise<StudioAccess> {
  if (studioStandingOf(ctx.deps.config, email) !== "owner") throw new HttpError(403, "not_an_owner");
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  const access = await studioAccessOf(rt.db, { accountId, email }, productionId);
  if (access.viewer.kind !== "owner") throw new HttpError(404, "not_found");
  return access;
}

function objectBody(ctx: StudioContext, keys: readonly string[]): Record<string, unknown> {
  const body = ctx.readJson();
  if (body === null || typeof body !== "object" || Array.isArray(body)
    || Object.keys(body).some((key) => !keys.includes(key))) throw new HttpError(400, "invalid_body");
  return body as Record<string, unknown>;
}

function roleOf(value: unknown): StudioInvitedRole {
  if (value !== "approver" && value !== "screener" && value !== "delegate") throw new HttpError(400, "invalid_role");
  return value;
}

async function sendInvitation(ctx: StudioContext, email: string, ownerEmail: string, title: string,
  role: StudioInvitedRole, productionId: string): Promise<void> {
  const mail = ctx.deps.mail;
  try {
    if (mail === undefined) throw new Error("mail_not_configured");
    const sender = createResendSender({ apiKey: mail.apiKey, fetch: ctx.deps.vendorFetch });
    const signInUrl = `${ctx.deps.config.publicOrigin}/signin?next=/studio/${productionId}`;
    await sender.send({ from: mail.from, to: email, ...invitationMail({ ownerEmail, title, role, signInUrl }) });
  } catch (error) {
    const reason = error instanceof ResendRefusal ? error.resendName : error instanceof Error ? error.name : "unknown";
    console.log(JSON.stringify({ event: "invitation_mail_refused", reason, address: digestOf(email).slice(0, 16) }));
  }
}

/** Invitation records and grants are written only by the transactional engine. */
export function studioInvitationRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: StudioRouteModule = [
    {
      method: "POST", path: "/api/studio/productions/:id/invitations",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        await guarded(async () => {
          const access = await ownerAccess(rt, ctx, session.accountId, session.email);
          const body = objectBody(ctx, ["email", "role"]);
          const email = body["email"];
          if (typeof email !== "string") throw new HttpError(400, "invalid_email");
          const role = roleOf(body["role"]);
          const title = await readStudioTitle(rt.db, access.address);
          if (title === null) throw new Error("studio production has no title record");
          const invitation = await inviteToStudioProduction(rt, access.address, {
            owner: access.person, email, role, mintAccount: (value) => resolveAccount(rt.db, value, ctx.deps.clock.now()),
          });
          await sendInvitation(ctx, invitation.email, access.ownerEmail, title, invitation.role, access.address.productionId);
          ctx.json(200, { invitationId: invitation.id });
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/invitations",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx);
        const account = await ctx.deps.db.get<StudioAccountRecord>(accountPath(session.accountId));
        if (account === null) throw new HttpError(401, "unauthenticated");
        await guarded(async () => {
          const access = await ownerAccess(rt, ctx, session.accountId, account.email);
          const invitations = await listStudioInvitations(rt.db, access.address);
          ctx.json(200, { items: invitations.map(({ id, email, role, createdAt, withdrawn }) => ({ id, email, role, createdAt, withdrawn })) });
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/invitations/:invitationId/withdraw",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        await guarded(async () => {
          const access = await ownerAccess(rt, ctx, session.accountId, session.email);
          const invitationId = ctx.params["invitationId"] ?? "";
          if (!INVITATION_ID.test(invitationId)) throw new HttpError(404, "not_found");
          objectBody(ctx, []);
          await withdrawStudioInvitation(rt, access.address, { by: access.person, invitationId });
          ctx.json(200, { invitationId });
        });
      },
    },
  ];
  return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
