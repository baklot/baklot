import type { Page } from "playwright";
import type { LaneStack } from "../lanes.ts";

/**
 * W1-FRONT: the visitor's way to the commission form, on the local stack, signed in. A film is made under a new client and
 * a new campaign and is seen in the production list. A podcast is made under a new series, and its Shot list says the studio
 * cannot make it yet. A production opened in that series, through the real choices route, starts at its episode's medium and
 * story. The label gaps and top alignment on both screens are measured by the PATH runner.
 */
export const name = "l-front";

const CLIENT = "Harbor Lamps";
const CAMPAIGN = "Launch week";
const CAMPAIGN_TITLE = "Harbor launch film";
const SHOW = "Night desk";
const PODCAST_TITLE = "Night desk pilot";
const PODCAST_STORY = "factual essay";
const SHOT_LIST_LINE = "The studio cannot make this stage yet.";

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function openNew(page: Page, origin: string, query = ""): Promise<void> {
  await page.goto(`${origin}/studio/new${query}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
}

/** Create answers by opening the new production on its brief; the production id is the brief's path segment. */
async function sendAndOpenBrief(page: Page): Promise<string> {
  await page.click('form[data-action="create"] button[type="submit"]');
  await page.waitForURL(/\/studio\/[^/]+\/brief$/, { timeout: 20_000 });
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  return decodeURIComponent(new URL(page.url()).pathname.split("/")[2] ?? "");
}

/** The id of the person's project with this title, read from the choices route the page itself calls. */
async function projectIdTitled(page: Page, title: string): Promise<string | null> {
  return page.evaluate(async (wanted: string) => {
    const response = await fetch("/api/studio/new", { credentials: "same-origin", headers: { accept: "application/json" } });
    const choices = await response.json() as { projects: { projectId: string; title: string }[] };
    return choices.projects.find((project) => project.title === wanted)?.projectId ?? null;
  }, title);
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

  // The control: a production opened with no place starts at the defaults, not at a sibling's.
  await openNew(page, origin);
  requireThat(await page.inputValue("#new-story") === "scripted fiction", "a new production with no place did not start at Fiction");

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
  requireThat(line === SHOT_LIST_LINE, `the podcast's Shot list says "${line}", not "${SHOT_LIST_LINE}"`);
  lines.push(`podcast: ${PODCAST_TITLE} under a new series opens on its brief; its Shot list says "${SHOT_LIST_LINE}"`);

  // The sibling defaults on the real route: a production opened in that series starts at its episode's story and medium.
  const series = await projectIdTitled(page, SHOW);
  requireThat(series !== null, `the choices do not list ${SHOW}`);
  await openNew(page, origin, `?part=${encodeURIComponent(series)}`);
  const story = await page.inputValue("#new-story");
  const medium = await page.inputValue("#new-medium");
  requireThat(story === PODCAST_STORY, `a new production in ${SHOW} starts at story "${story}", not "${PODCAST_STORY}"`);
  requireThat(medium === "audio", `a new production in ${SHOW} starts at "${medium}", not Sound only`);
  lines.push(`siblings: a new production opened in ${SHOW} starts at its episode's story (${PODCAST_STORY}) and Sound only`);
  return lines;
}
