import type { Page } from "playwright";
import type { StudioInvitedRole } from "../../../packages/core/src/studio/invitation.ts";
import { openBrowserSession, type BrowserSession } from "./browser.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import type { LaneStack } from "./lanes.ts";
import { ensureFreshSignIn } from "./fresh-sign-in.ts";

export interface InvitedReviewer {
  readonly email: string;
  readonly accountId: string;
  /** The caller owns and closes the session and includes its network count in its proof. */
  readonly session: BrowserSession;
}

async function capturedMail(stack: LaneStack, email: string, subject: string, after: number): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const message = stack.local.resend.messages().slice(after).find((item) => item.to === email && item.subject.includes(subject));
    if (message !== undefined) return message.text;
    const pause = Promise.withResolvers<void>();
    setTimeout(pause.resolve, 10);
    await pause.promise;
  }
  throw new Error(`no ${subject} mail captured for ${email}`);
}

/** Invite through the owner's page and sign the invitee in with the code delivered to the local mail capture. */
export async function inviteAndSignIn(stack: LaneStack, role: StudioInvitedRole): Promise<InvitedReviewer> {
  const prior = stack.local.resend.messages().filter((message) =>
    message.to.startsWith(`${role}`) && message.to.endsWith("@baklot.test")
      && message.subject === "Your Baklot Studio sign-in code").length;
  const email = prior === 0 ? `${role}@baklot.test` : `${role}+${prior}@baklot.test`;
  const { page } = stack.session;
  // Inviting hands out access, so it needs a fresh sign-in: a lane that has been running a while signs in again first.
  await ensureFreshSignIn(page);
  const root = `${stack.local.origin}/studio/${encodeURIComponent(stack.productionId)}`;
  const beforeInvite = stack.local.resend.messages().length;
  await page.goto(`${root}/invite?role=${role}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="invite"][data-ready="true"]');
  if (!(await page.locator(`#invite-role-${role}`).isChecked())) throw new Error(`invitation did not select ${role}`);
  await page.fill("#invite-email", email);
  await page.click('form[data-action="invite"] button[type="submit"]');
  await page.waitForFunction((text) => document.querySelector("#invite-status")?.textContent === text,
    `Invitation sent to ${email}. They can sign in now.`);
  const invitation = await capturedMail(stack, email, "invited you", beforeInvite);
  if (!invitation.includes(stack.local.origin)) throw new Error("invitation mail has no local studio link");

  const session = await openBrowserSession();
  try {
    const member = session.page;
    const beforeCode = stack.local.resend.messages().length;
    await member.goto(`${stack.local.origin}/signin`, { waitUntil: "load" });
    await member.waitForSelector('main[data-screen="signin"][data-ready="true"]');
    await member.fill("#email", email);
    const requested = member.waitForResponse((response) => new URL(response.url()).pathname === "/auth/code" && response.request().method() === "POST");
    await member.click('form[data-action="send-code"] button[type="submit"]');
    const codeResponse = await requested;
    if (codeResponse.status() !== 202) throw new Error(`invitee sign-in code refused: HTTP ${codeResponse.status()} ${await codeResponse.text()}`);
    await member.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    const message = await capturedMail(stack, email, "Your Baklot Studio sign-in code", beforeCode);
    const code = /\b(\d{8})\b/.exec(message)?.[1];
    if (code === undefined) throw new Error("captured sign-in mail has no code");
    await member.fill("#code", code);
    await member.click('form[data-action="sign-in"] button[type="submit"]');
    await member.waitForURL(/\/account\/passkey(?:\?.*)?$/, { timeout: 20_000 });
    const accountId = await member.evaluate(async () => {
      const response = await fetch("/auth/session");
      if (!response.ok) throw new Error(`member session: http ${response.status}`);
      const body = await response.json() as { accountId?: unknown };
      if (typeof body.accountId !== "string") throw new Error("member session has no account id");
      return body.accountId;
    });
    return { email, accountId, session };
  } catch (error) {
    await session.close();
    throw error;
  }
}

/** What signing in again reads from a stack: the capture that holds the sign-in code the studio emails. */
export type SignInMail = Pick<StudioLocalStack, "resend">;

/** What the passkey screen says, in place of its button, when the sign-in is older than the fresh window (L71). */
const SIGN_IN_AGAIN = "Sign in again to add a passkey.";

/**
 * Signs the page's account out and in again with a new emailed code, as a person does when the passkey screen asks. The
 * screen's own "Sign in again" link cannot do it: a session that is still valid is carried on to the page the link names,
 * with no sign-in. Only a message that arrived after this send is read, so the code typed is always the new one.
 */
async function signInAgain(page: Page, mail: SignInMail): Promise<void> {
  const email = await page.evaluate(async () => {
    const response = await fetch("/auth/session");
    if (!response.ok) throw new Error(`session: http ${response.status}`);
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("email" in body) || typeof body.email !== "string") throw new Error("session has no email");
    return body.email;
  });
  await page.click('button[data-action="sign-out"]');
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  const before = mail.resend.messages().length;
  await page.fill("#email", email);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  const message = mail.resend.messages().slice(before).filter((entry) => entry.to === email).at(-1);
  const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
  if (code === undefined) throw new Error(`no sign-in code was mailed to ${email}`);
  await page.fill("#code", code);
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL(/\/account\/passkey(?:\?.*)?$/, { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
}

/**
 * Enroll the virtual authenticator already installed by openBrowserSession in this page's context.
 *
 * Enrollment needs a sign-in younger than ten minutes (L71, FRESH_WINDOW_MS). A page that signed in earlier in a long run, as
 * the shared lane stack's does, finds the passkey screen saying "Sign in again to add a passkey." and offering no button.
 * Given `mail`, the capture of the stack the page is on, this signs in again as a person does and then enrols. Without it a
 * page in that state stops here by name: nothing waits on a button the page does not offer.
 */
export async function addVirtualPasskey(page: Page, mail?: SignInMail): Promise<string> {
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/account/passkey`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
  // The page offers the button only on a fresh sign-in. A page that signed in earlier signs in again when it was given the mail
  // capture; without it, say so now: a click would wait out its own timeout, and the answer's timeout would fire first and read
  // as a request that never came.
  const add = page.getByRole("button", { name: "Add a passkey" });
  if (await add.count() === 0) {
    const said = (await page.locator("main").innerText()).replace(/\s+/g, " ").trim();
    if (!said.includes(SIGN_IN_AGAIN)) throw new Error(`the passkey screen has no Add a passkey button and does not ask to sign in again: ${said}`);
    if (mail === undefined) throw new Error(`the passkey screen asks to sign in again, and this page was given no mail capture to read the new code from: ${said}`);
    await signInAgain(page, mail);
  }
  const answer = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/passkeys/verify", { timeout: 20_000 });
  const settled = answer.then(() => undefined, () => undefined);
  await add.click();
  await settled;
  const response = await answer.catch(async (error: unknown) => {
    throw new Error(`no passkey verification was sent in 20s; the page says "${await page.locator("#passkey-status").innerText()}"`, { cause: error });
  });
  const body = await response.json() as { credentialId?: unknown; error?: unknown };
  if (response.status() !== 200 || typeof body.credentialId !== "string") throw new Error(`virtual passkey refused: ${response.status()} ${String(body.error ?? "")}`);
  await page.waitForSelector('#passkey-status:has-text("Passkey added.")');
  return body.credentialId;
}

/** Wait for the actual mounted player, not only the stage's loading shell. */
export async function waitForPlayer(page: Page, stageId: string): Promise<void> {
  await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`, { timeout: 120_000 });
  await page.waitForSelector(".made-player .player video", { state: "attached", timeout: 120_000 });
  await page.waitForFunction(() => {
    const player = document.querySelector<HTMLElement>(".made-player .player");
    return player !== null && player.dataset.state !== "loading" && player.dataset.state !== "error";
  }, undefined, { timeout: 120_000 });
}

export interface PresentedFrame {
  readonly frame: number;
  readonly mediaTime: number;
  readonly center: readonly number[];
  readonly background: readonly number[];
}

/** Seek via the transport, then read the decoded frame and pixels in its requestVideoFrameCallback. */
export async function stepAndRead(page: Page, frame: number): Promise<PresentedFrame> {
  await page.waitForFunction(() => {
    const root = document.querySelector<HTMLElement>(".made-player .player");
    const video = root?.querySelector<HTMLVideoElement>(".player-screen:first-child video");
    return (root?.dataset.state === "ready" || root?.dataset.state === "paused") && video !== null && video !== undefined
      && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking;
  }, undefined, { timeout: 20_000 });
  return page.evaluate(async (target) => {
    const video = document.querySelector<HTMLVideoElement>(".made-player .player-screen:first-child video");
    const slider = document.querySelector<HTMLInputElement>(".made-player .player-scrub");
    if (video === null || slider === null || typeof video.requestVideoFrameCallback !== "function") throw new Error("player cannot present measured frames");
    const label = document.querySelector(".made-player .player-timeline")?.getAttribute("aria-label") ?? "";
    const rate = Number(/^Timeline, (\d+) frames a second$/.exec(label)?.[1]);
    if (!Number.isSafeInteger(rate) || rate < 1) throw new Error("the player did not expose its frame rate");
    if (!Number.isInteger(target) || target < 0 || target > Number(slider.max)) throw new Error(`frame ${target} is outside the player`);
    if (!video.paused) throw new Error("pause before frame stepping");
    const seek = (value: number): void => { slider.value = String(value); slider.dispatchEvent(new Event("input", { bubbles: true })); };
    if (Math.floor(video.currentTime * rate) === target) {
      const moved = Promise.withResolvers<void>();
      const timer = setTimeout(() => moved.reject(new Error("pre-seek timed out")), 10_000);
      video.addEventListener("seeked", () => { clearTimeout(timer); moved.resolve(); }, { once: true });
      seek(target === 0 ? 1 : target - 1);
      await moved.promise;
    }
    const result = Promise.withResolvers<PresentedFrame>();
    const timer = setTimeout(() => result.reject(new Error(`frame ${target} was not presented`)), 15_000);
    const presented: VideoFrameRequestCallback = (_now, metadata) => {
      const shown = Math.floor(metadata.mediaTime * rate + 0.0001);
      if (shown !== target) { video.requestVideoFrameCallback(presented); return; }
      try {
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth; canvas.height = video.videoHeight;
        const context = canvas.getContext("2d");
        if (context === null || canvas.width === 0 || canvas.height === 0) throw new Error("decoded picture has no canvas");
        context.drawImage(video, 0, 0);
        const center = Array.from(context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data).slice(0, 3);
        const background = Array.from(context.getImageData(Math.floor(canvas.width / 16), Math.floor(canvas.height / 9), 1, 1).data).slice(0, 3);
        clearTimeout(timer);
        result.resolve({ frame: shown, mediaTime: metadata.mediaTime, center, background });
      } catch (error) { clearTimeout(timer); result.reject(error); }
    };
    video.requestVideoFrameCallback(presented);
    seek(target);
    return result.promise;
  }, frame);
}

/** Switch versions without moving the playhead, then return the decoded frames on either side of the switch. */
export async function compareReviewVersions(page: Page, frame: number, targetVersion: number): Promise<{ before: PresentedFrame; after: PresentedFrame }> {
  const before = await stepAndRead(page, frame);
  await page.locator(`.player [data-version="${targetVersion}"]`).click();
  await page.waitForFunction((wanted) => {
    const root = document.querySelector<HTMLElement>(".made-player .player");
    const video = root?.querySelector<HTMLVideoElement>(".player-screen:first-child video");
    const slider = root?.querySelector<HTMLInputElement>(".player-scrub");
    const label = root?.querySelector(".player-timeline")?.getAttribute("aria-label") ?? "";
    const rate = Number(/^Timeline, (\d+) frames a second$/.exec(label)?.[1]);
    return Number.isSafeInteger(rate) && rate > 0
      && (root?.dataset.state === "ready" || root?.dataset.state === "paused")
      && slider?.value === String(wanted) && video !== null && video !== undefined && !video.seeking
      && Math.floor(video.currentTime * rate) === wanted;
  }, frame, { timeout: 20_000 });
  return { before, after: await stepAndRead(page, frame) };
}

/** Loop a real join with decoded sound, then show and advance the other version alongside it. */
export async function loopReviewJoin(page: Page, input: { readonly index: number; readonly frame: number; readonly sideVersion: number }): Promise<void> {
  const root = page.locator(".made-player .player");
  await root.locator(`[data-player="join"][data-join="${input.index}"]`).first().click();
  if (await root.locator(".player-scrub").inputValue() !== String(input.frame)) throw new Error(`join ${input.index} was not at frame ${input.frame}`);
  await root.locator('[data-player="loop"]').click();
  await page.waitForFunction(() => {
    const player = document.querySelector<HTMLElement>(".made-player .player");
    const video = player?.querySelector<HTMLVideoElement>(".player-screen:first-child video");
    return video?.loop === true && player?.dataset.state === "playing" && !video.paused;
  }, undefined, { timeout: 20_000 });
  const sound = await page.evaluate(async () => {
    const video = document.querySelector<HTMLVideoElement>(".made-player .player-screen:first-child video");
    if (video === null) throw new Error("loop video is missing");
    const measured = video as HTMLVideoElement & { webkitAudioDecodedByteCount?: number };
    const firstAudio = measured.webkitAudioDecodedByteCount ?? null;
    let previous = video.currentTime, wraps = 0;
    const done = Promise.withResolvers<void>();
    const started = performance.now();
    const timer = setInterval(() => {
      const now = video.currentTime;
      if (now + 0.5 < previous) wraps++;
      previous = now;
      if (wraps >= 3 || performance.now() - started > 30_000) { clearInterval(timer); done.resolve(); }
    }, 50);
    await done.promise;
    return { wraps, firstAudio, lastAudio: measured.webkitAudioDecodedByteCount ?? null, muted: video.muted, paused: video.paused };
  });
  if (sound.wraps < 3 || sound.firstAudio === null || sound.lastAudio === null || sound.lastAudio <= sound.firstAudio || sound.muted || sound.paused) {
    throw new Error(`join did not loop three times with decoded sound: ${JSON.stringify(sound)}`);
  }
  const side = root.locator('[data-player="side"]');
  if (!(await side.innerText()).includes(`version ${input.sideVersion}`) || await side.isDisabled()) throw new Error(`version ${input.sideVersion} is not offered beside the loop`);
  await side.click();
  await page.waitForFunction(() => {
    const videos = Array.from(document.querySelectorAll<HTMLVideoElement>(".made-player .player-screen video"));
    return videos.length === 2 && videos.every((video) => !video.paused && video.loop) && videos[1]?.muted === true;
  }, undefined, { timeout: 20_000 });
  const before = await root.locator(".player-screen video").evaluateAll((videos) => videos.map((video) => (video as HTMLVideoElement).currentTime));
  await page.waitForTimeout(500);
  const after = await root.locator(".player-screen video").evaluateAll((videos) => videos.map((video) => (video as HTMLVideoElement).currentTime));
  if (before.length !== 2 || after.length !== 2 || after.some((time, index) => time === before[index])) throw new Error("both loop pictures did not advance");
  await root.locator('[data-player="loop"]').click();
}

/** Press the visible transport and wait until the browser is actually advancing the media. */
export async function playUntilPlaying(page: Page): Promise<void> {
  await page.locator('.made-player .player [data-player="play"]').click();
  await page.waitForFunction(() => {
    const root = document.querySelector<HTMLElement>(".made-player .player");
    const video = root?.querySelector<HTMLVideoElement>(".player-screen:first-child video");
    return root?.dataset.state === "playing" && video !== null && video !== undefined && !video.paused;
  }, undefined, { timeout: 20_000 });
  const start = await page.locator(".made-player .player-screen:first-child video").evaluate((element) => (element as HTMLVideoElement).currentTime);
  await page.waitForFunction((at) => {
    const video = document.querySelector<HTMLVideoElement>(".made-player .player-screen:first-child video");
    return video !== null && !video.paused && video.currentTime > at;
  }, start, { timeout: 5_000 });
}
