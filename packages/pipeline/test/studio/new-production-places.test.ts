import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioPerson } from "../../src/hosted/studio/contract.ts";
import { createStudioProduction, studioNewProductionChoices, type StudioRuntime } from "../../src/hosted/studio/front-door.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { createStudioProject, readStudioProjects, type StudioPlacementChoice } from "../../src/hosted/studio/projects.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";

/** New production's place-dependent answers: the podcast flag on a new series, sibling defaults, and the Recording plan. */
const ACCOUNT = "acct_new_places_owner";
const OTHER = "acct_new_places_other";
const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
const STRANGER: StudioPerson = { kind: "person", accountId: OTHER };
const CLOCK = Date.UTC(2026, 10, 23, 12);
const isProven = createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));
const OPTIONS: StudioStageViewOptions = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };

type Form = "film" | "episodic" | "commercial" | "podcast";
type Medium = "picture" | "audio";
type Story = "scripted fiction" | "factual essay" | "documentary/interview";

function runtime(db: StateDatabase): StudioRuntime {
 return { db, clock: () => CLOCK, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven, agentReadiness: fixedAgentReadiness(), interpreter: null };
}

/** A New production commission exactly as the form sends it, placed under the client's own work. */
function create(db: StateDatabase, token: string, form: Form, medium: Medium, story: Story, part: StudioPlacementChoice["part"]) {
 return createStudioProduction(runtime(db), {
  accountId: ACCOUNT, person: OWNER, from: "brief", title: `Title ${token}`, createToken: token, form, medium, story, ask: "Tell the story.",
  choice: { client: { projectId: "own" }, part },
 });
}

const newSeries = (title: string): StudioPlacementChoice["part"] => ({ newProject: { parent: "client", kind: "series", title } });
const newCampaign = (title: string): StudioPlacementChoice["part"] => ({ newProject: { parent: "client", kind: "campaign", title } });

async function projectNamed(db: StateDatabase, title: string) {
 const found = (await readStudioProjects(db, ACCOUNT)).projects.find((project) => project.title === title);
 if (found === undefined) throw new Error(`no project titled ${title}`);
 return found;
}

describe("New production's place answers", () => {
 test("a podcast under a new series marks that series; a film under a new series does not", async () => {
  const db = new MemoryStateDatabase();
  await create(db, "show", "podcast", "audio", "documentary/interview", newSeries("The show"));
  await create(db, "films", "film", "picture", "scripted fiction", newSeries("The films"));
  expect(await projectNamed(db, "The show")).toMatchObject({ kind: "series", podcast: true });
  expect(await projectNamed(db, "The films")).not.toHaveProperty("podcast");
  const choices = await studioNewProductionChoices(runtime(db), OWNER);
  expect(choices.projects.find((project) => project.title === "The show")?.kindWord).toBe("Podcast series");
  expect(choices.projects.find((project) => project.title === "The films")?.kindWord).toBe("Series");
 });

 test("a podcast's recording plan waits for its transcript and interview plan, and no later stage starts", async () => {
  const db = new MemoryStateDatabase();
  const { productionId } = await create(db, "show-shots", "podcast", "audio", "documentary/interview", newSeries("The show"));
  const address = { accountId: ACCOUNT, productionId };
  const shot = await readStudioStageView(runtime(db), address, OWNER, "shot-plan", OPTIONS);
  expect(shot.call).toMatchObject({
   kind: "waiting", line: "This stage starts when Transcript & interview plan is accepted.",
   question: "Is this the recording plan?", target: { id: "pages", label: "Transcript & interview plan" },
  });
  const order = loadStudioStageRegistry().inPhaseOrder.map((definition) => definition.id);
  const later = order.slice(order.indexOf("shot-plan") + 1);
  expect(later.length).toBeGreaterThan(0);
  for (const id of later) {
   expect((await readStudioStageView(runtime(db), address, OWNER, id, OPTIONS)).call.kind).not.toBe("running");
  }
 });

 test("sibling defaults come from the earliest listed production in the place's series, and never reach another account", async () => {
  const db = new MemoryStateDatabase();
  await create(db, "show-1", "podcast", "audio", "documentary/interview", newSeries("The show"));
  const show = (await projectNamed(db, "The show")).projectId;
  await create(db, "show-2", "episodic", "picture", "factual essay", { projectId: show });
  expect((await studioNewProductionChoices(runtime(db), OWNER, show)).siblingDefaults).toEqual({ picture: "audio", story: "documentary/interview" });
  expect((await studioNewProductionChoices(runtime(db), OWNER)).siblingDefaults).toBeNull();
  expect((await studioNewProductionChoices(runtime(db), OWNER, "own")).siblingDefaults).toBeNull();
  expect((await studioNewProductionChoices(runtime(db), OWNER, "p_zzzzzzzzzzzzzzzzzzzzzzzzzz")).siblingDefaults).toBeNull();
  expect((await studioNewProductionChoices(runtime(db), STRANGER, show)).siblingDefaults).toBeNull();
 });

 test("a film in a series is not an episode, and an archived episode is not a sibling", async () => {
  const db = new MemoryStateDatabase();
  await create(db, "show-film", "film", "picture", "scripted fiction", newSeries("The show"));
  const show = (await projectNamed(db, "The show")).projectId;
  const first = await create(db, "show-episode", "podcast", "audio", "documentary/interview", { projectId: show });
  await create(db, "show-episode-2", "episodic", "picture", "factual essay", { projectId: show });
  expect((await studioNewProductionChoices(runtime(db), OWNER, show)).siblingDefaults).toEqual({ picture: "audio", story: "documentary/interview" });
  // The archive record in its stored form. The listing reader hides every production it names, so the archived episode is no sibling.
  await db.transaction(async (tx) => {
   tx.create(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: first.productionId, archivedAt: new Date(CLOCK).toISOString(), archivedBy: OWNER }] });
  });
  expect((await studioNewProductionChoices(runtime(db), OWNER, show)).siblingDefaults).toEqual({ picture: "picture", story: "factual essay" });
 });

 test("a series with no production has no sibling, and a campaign's pieces are its siblings", async () => {
  const db = new MemoryStateDatabase();
  const empty = await createStudioProject(runtime(db), ACCOUNT, OWNER, { createToken: "empty-show", parent: "own", kind: "series", title: "Empty show" });
  expect((await studioNewProductionChoices(runtime(db), OWNER, empty.projectId)).siblingDefaults).toBeNull();
  await create(db, "launch-1", "commercial", "picture", "factual essay", newCampaign("Launch"));
  const launch = (await projectNamed(db, "Launch")).projectId;
  expect((await studioNewProductionChoices(runtime(db), OWNER, launch)).siblingDefaults).toEqual({ picture: "picture", story: "factual essay" });
 });
});
