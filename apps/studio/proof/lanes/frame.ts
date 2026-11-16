import type { StudioHomeView, StudioProductionFrameView, StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../measure.ts";
import type { LaneStack } from "../lanes.ts";

export const name = "frame";

function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const { page } = stack.session;
  const { origin } = stack.local;
  const pid = encodeURIComponent(stack.productionId);
  const root = `${origin}/studio/${pid}`;
  const api = `/api/studio/productions/${pid}`;
  const get = async <T>(path: string): Promise<T> => page.evaluate(async (target) => {
    const response = await fetch(target, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`${target}: http ${response.status}`);
    return response.json();
  }, path) as Promise<T>;
  const visit = async (stage: string) => {
    await page.goto(`${root}/${stage}`, { waitUntil: "load" });
    await page.waitForSelector(`main[data-screen="${stage}"][data-ready="true"]`, { timeout: 20_000 });
  };

  await page.goto(`${origin}/studio`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="studio"][data-ready="true"]');
  const home = await get<StudioHomeView>("/api/studio/home");
  requireThat(home.items.length === 1 && home.items[0]?.productionId === stack.productionId && home.items[0].waiting.id === "brief", "home does not list the starter opening on Brief");
  const row = page.locator(".project-row");
  requireThat(await row.count() === 1 && await row.getAttribute("href") === `/studio/${pid}/brief`, "the production row does not open Brief");
  requireThat(await row.locator(".spend-line").textContent() === home.items[0].spend.line, "home spend line disagrees with the server");
  await row.click();
  await page.waitForURL(`${root}/brief`);
  await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
  const frame = await get<StudioProductionFrameView>(api);
  const stages = frame.phases.flatMap((phase) => phase.stages);
  requireThat(frame.phases.length === 10 && stages.length === 44, `frame has ${frame.phases.length} phases and ${stages.length} stages`);
  const phaseCount = await page.locator("#rail .phase-list > .rail-links").count();
  const stageCount = await page.locator("#rail .phase-list > .rail-links a").count();
  requireThat(phaseCount === 10 && stageCount === 44, `the rail renders ${phaseCount} phases and ${stageCount} stages`);
  await page.getByRole("button", { name: "All stages" }).click();
  requireThat(await page.locator("dialog[open] .map-row").count() === 44, "All stages does not list 44 stages");
  await page.fill("#stage-search", "Script");
  requireThat(await page.locator(`dialog[open] a[href="/studio/${pid}/pages"]:visible`).count() === 1, "All stages does not find Script");
  await page.keyboard.press("Escape");

  await visit("audience");
  requireThat((await page.locator(".stage-call").innerText()).includes("This stage starts when Brief is accepted."), "Audience does not wait for Brief");

  await visit("brief");
  await page.click('button[data-action="send-back"]');
  requireThat((await page.locator("[data-composer]").innerText()).includes("Add a note first: say what should change."), "Brief did not ask for a note");
  await page.fill("[data-note-field]", "Clarify the brief before accepting it.");
  await page.click('button[data-action="note-pin"]');
  await page.waitForSelector('[data-note-state="open"]');
  requireThat(await page.isDisabled('button[data-action="accept"]'), "Brief accept is not held by the open note");
  requireThat((await page.locator(".stage-call").innerText()).includes("Each open note needs an answer, or withdraw it, before you accept."), "Brief does not explain the open note hold");
  await page.click('button[data-action="note-withdraw"]');
  await page.waitForSelector('[data-note-state="withdrawn"]');
  requireThat(!(await page.isDisabled('button[data-action="accept"]')), "Brief accept is still held after withdrawal");
  await page.click('button[data-action="accept"]');
  await page.waitForFunction(() => document.querySelector(".stage-call")?.textContent?.includes("You accepted this on") === true);

  await visit("audience");
  requireThat((await page.locator(".stage-call").innerText()).includes("The studio cannot make this stage yet."), "Audience does not show its maker is unavailable after Brief");

  await visit("constraints");
  const constraints = await get<StudioStageView>(`${api}/stages/constraints`);
  const refused = await page.evaluate(async ({ target, digest }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch(target, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify({ viewDigest: digest, call: "send_back" }) });
    return { status: response.status, body: await response.json() as { error?: string } };
  }, { target: `${api}/stages/constraints/calls`, digest: constraints.viewDigest });
  requireThat(refused.status === 400 && refused.body.error === "note_required", `send back without a note returned ${refused.status} ${refused.body.error}`);
  await page.click('button[data-action="send-back"]');
  requireThat((await page.locator("[data-composer]").innerText()).includes("Add a note first: say what should change."), "Send back does not ask for a note");
  await page.fill("[data-note-field]", "Clarify this constraint.");
  await page.click('button[data-action="note-pin"]');
  await page.waitForSelector('[data-note-state="open"]');
  await page.click('button[data-action="send-back"]');
  await page.waitForSelector('[data-note-state="sent"]');
  requireThat((await page.locator(".stage-call").innerText()).includes("You sent this back on"), "Constraints did not record send back");

  await page.goto(`${root}/not-a-stage`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="not-found"][data-ready="true"]');
  requireThat((await page.locator("main").innerText()).includes("There is no stage at this address. Every stage is listed here."), "unknown stage did not show the stage index");
  requireThat(await page.locator(".route-index a").count() === 44, "unknown stage index does not list 44 stages");
  await page.getByRole("button", { name: "About", exact: true }).click();
  const licences = page.locator("dialog[open] .licences a");
  requireThat(await licences.count() === 3, "About does not list three licences");
  for (const file of ["OFL-atkinson-hyperlegible-next.txt", "OFL-atkinson-hyperlegible-mono.txt", "OFL-source-serif-4.txt"]) {
    requireThat(await page.locator(`dialog[open] a[href="/assets/fonts/${file}"]`).count() === 1, `About does not link ${file}`);
  }
  await page.keyboard.press("Escape");

  const misses: string[] = [];
  for (const viewport of STUDIO_VIEWPORTS) {
    await page.setViewportSize(viewport);
    for (const stage of stages) {
      await visit(stage.id);
      const result = await measureStudioPage(page, { primary: true, keyboard: true });
      for (const failure of result.failures) misses.push(`${stage.id} ${viewport.width}x${viewport.height}: ${failure}`);
    }
  }
  if (misses.length !== 0) throw new Error(`stage measurements failed:\n${misses.join("\n")}`);
  return [
    "home lists 1 production, opens on brief",
    "rail has 10 phases and 44 stages; All stages finds Script",
    "44 stage pages rendered and measured at 5 viewports",
    "audience waits: This stage starts when Brief is accepted.",
    "brief accept held by an open note; accepted after withdraw",
    "audience after Brief: The studio cannot make this stage yet.",
    "constraints send back refused without a note; sent back with a note",
    "unknown stage shows the stage index",
    "About lists 3 licences",
  ];
}
