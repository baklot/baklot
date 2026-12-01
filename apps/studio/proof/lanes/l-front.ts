import type { Page } from "playwright";
import type { LaneStack } from "../lanes.ts";

/**
 * W1-FRONT: the visitor's way to the commission form, on the local stack, signed in. A film is made under a new client and
 * a new campaign and is seen in the production list. A podcast is made under a new series, and its Recording plan waits for
 * the transcript and interview plan. Once that series holds the podcast, the place decides the defaults: with no place a new production
 * starts at Fiction and Picture and sound, and one opened in the series starts at that episode's story and Sound only. The
 * label gaps and top alignment on both screens are measured by the PATH runner.
 */
export const name = "l-front";

const CLIENT = "Harbor Lamps";
const CAMPAIGN = "Launch week";
const CAMPAIGN_TITLE = "Harbor launch film";
const SHOW = "Night desk";
const PODCAST_TITLE = "Night desk pilot";
const PODCAST_STORY = "factual essay";
const FICTION = "scripted fiction";
const RECORDING_PLAN_LINE = "This stage starts when Transcript & interview plan is accepted.";

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function openNew(page: Page, origin: string, query = ""): Promise<void> {
  await page.goto(`${origin}/studio/new${query}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
}

/** The story and medium the form holds now, as the page's own fields show them. */
async function defaultsShown(page: Page): Promise<{ readonly story: string; readonly medium: string }> {
  const story = await page.inputValue("#new-story");
  const medium = await page.inputValue("#new-medium");
  return { story, medium };
}

/** Create answers by opening the new production on its brief; the production id is the brief's path segment. */
async function sendAndOpenBrief(page: Page): Promise<string> {
  await page.click('form[data-action="create"] button[type="submit"]');
  await page.waitForURL(/\/studio\/[^/]+\/brief$/, { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  return decodeURIComponent(new URL(page.url()).pathname.split("/")[2] ?? "");
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const { page } = stack.session;
  const origin = stack.local.origin;
  const lines: string[] = [];

  await openNew(page, origin);
  await page.fill("#new-title", CAMPAIGN_TITLE);
  await page.selectOption("#new-for", { label: "A new client" });
  await page.fill("#new-client-name", CLIENT);
  await page.getByLabel("A new project").check();
  await page.selectOption("#new-part-kind", "campaign");
  await page.fill("#new-part-name", CAMPAIGN);
  await page.selectOption("#new-form", "commercial");
  await page.fill("#new-ask", "Make a short film for the harbor launch.");
  const film = await sendAndOpenBrief(page);
  lines.push(`new production: ${CAMPAIGN_TITLE} under a new client and a new campaign opens on its brief`);

  await page.goto(`${origin}/studio`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="studio"][data-ready="true"]');
  const listed = await page.locator(`.project-row[href="/studio/${encodeURIComponent(film)}/brief"]`).count();
  requireThat(listed === 1, `the production list shows ${CAMPAIGN_TITLE} ${listed} time(s), not once`);
  lines.push(`home: the production list shows ${CAMPAIGN_TITLE} once`);

  await openNew(page, origin);
  await page.fill("#new-title", PODCAST_TITLE);
  await page.getByLabel("A new project").check();
  await page.selectOption("#new-part-kind", "series");
  await page.fill("#new-part-name", SHOW);
  await page.selectOption("#new-form", "podcast");
  requireThat(await page.locator("#new-medium").isDisabled(), "choosing Podcast did not disable Picture or sound");
  requireThat(await page.inputValue("#new-medium") === "audio", "choosing Podcast did not set Sound only");
  await page.selectOption("#new-story", PODCAST_STORY);
  await page.fill("#new-ask", "Make the first episode of the podcast.");
  const podcast = await sendAndOpenBrief(page);
  await page.goto(`${origin}/studio/${encodeURIComponent(podcast)}/shot-plan`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="shot-plan"][data-ready="true"]');
  const line = (await page.locator(".stage-call .call-question").first().innerText()).trim();
  requireThat(line === RECORDING_PLAN_LINE, `the podcast's Recording plan says "${line}", not "${RECORDING_PLAN_LINE}"`);
  lines.push(`podcast: ${PODCAST_TITLE} under a new series opens on its brief; its Recording plan says "${RECORDING_PLAN_LINE}"`);

  // The series now holds an episode, so the place has a sibling to offer. The control is the pair: with no place the page
  // starts at the defaults, and opened in the series it starts at that episode's story and medium.
  await openNew(page, origin);
  const none = await defaultsShown(page);
  requireThat(none.story === FICTION && none.medium === "picture", `with no place a new production starts at story "${none.story}" and medium "${none.medium}", not Fiction and Picture and sound`);
  lines.push("defaults: with no place, a new production starts at Fiction and Picture and sound");
  const choices = await page.evaluate(async () => {
    const response = await fetch("/api/studio/new", { credentials: "same-origin", headers: { accept: "application/json" } });
    return await response.json() as { projects: { projectId: string; title: string }[] };
  });
  const series = choices.projects.find((project) => project.title === SHOW)?.projectId ?? null;
  if (series === null) throw new Error(`the choices do not list ${SHOW}`);
  await openNew(page, origin, `?part=${encodeURIComponent(series)}`);
  const sibling = await defaultsShown(page);
  requireThat(sibling.story === PODCAST_STORY && sibling.medium === "audio", `a new production in ${SHOW} starts at story "${sibling.story}" and medium "${sibling.medium}", not factual essay and Sound only`);
  lines.push(`defaults: in ${SHOW}, a new production starts at its episode's story (${PODCAST_STORY}) and Sound only`);
  const external = stack.session.nonLoopbackRequests().length + stack.local.vendor.refused();
  requireThat(external === 0, `the lane made ${external} non-loopback requests`);
  lines.push(`network: ${external} non-loopback requests`);
  return lines;
}
