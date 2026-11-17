import type { StudioInvitedRole } from "../../../packages/core/src/studio/invitation.ts";
import { signInMail } from "./sign-in-mail.ts";

const SIGN_IN_INTRO = "Your Baklot Studio sign-in code is:";
const SIGN_IN_FOOTER = "This code expires in 10 minutes. If you did not ask for it, you can ignore this email.";
const INVITATION_FOOTER = "Sign in with this email address. Baklot Studio sends you a one-time code. Before you make a call you add a passkey. If you were not expecting this, you can ignore this email.";
const REVIEW_FOOTER = "You make the call with your passkey.";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

/** Use the sign-in mail's approved identity and inline images for both messages. */
function message(subject: string, intro: string, footer: string, url: string, label: string) {
  const source = signInMail("00000000");
  const html = source.html
    .replace("<title>Your Baklot Studio sign-in code</title>", () => `<title>${escapeHtml(intro)}</title>`)
    .replace(`>${SIGN_IN_INTRO}</td>`, () => `>${escapeHtml(intro)}</td>`)
    .replace(/<span class="bk-code"([^>]*)>00000000<\/span>/, (_match, attributes: string) =>
      `<a href="${escapeHtml(url)}" class="bk-code"${attributes}>${escapeHtml(label)}</a>`)
    .replace(`>${SIGN_IN_FOOTER}</td>`, () => `>${escapeHtml(footer)}</td>`);
  return { subject, text: `${intro}\n\n${label}: ${url}\n\n${footer}\n`, html, inline: source.inline };
}

export function invitationMail(input: { readonly ownerEmail: string; readonly title: string; readonly role: StudioInvitedRole; readonly signInUrl: string }) {
  const action: Readonly<Record<StudioInvitedRole, string>> = {
    approver: "make the calls on", screener: "screen", delegate: "answer notes on",
  };
  const intro = `${input.ownerEmail} invited you to ${action[input.role]} ${input.title} in Baklot Studio.`;
  return message(`${input.ownerEmail} invited you to review ${input.title}`, intro, INVITATION_FOOTER, input.signInUrl, "Sign in");
}

export function reviewReadyMail(input: { readonly ownerEmail: string; readonly title: string; readonly stageLabel: string; readonly stageUrl: string }) {
  const intro = `${input.ownerEmail} asked for your call on ${input.stageLabel} of ${input.title}.`;
  return message(`${input.stageLabel} of ${input.title} is ready for your call`, intro, REVIEW_FOOTER, input.stageUrl, "Open it");
}
