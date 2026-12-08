import { describe, expect, test } from "bun:test";
import { studioEditorialRenderSchema, type StudioEditorialRender } from "../../../packages/core/src/studio/editorial-render.ts";
import { STUDIO_LOUDNESS_STANDARDS } from "../../../packages/core/src/studio/loudness-standards.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { chooseProgramLoudness } from "../../../packages/pipeline/src/hosted/studio/editorial/loudness.ts";
import { STUDIO_RENDER_FAILURE_WORDS, withEditorialRender } from "../../../packages/pipeline/src/hosted/studio/editorial/render-state.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioStageView, type StudioStageMade } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { testDeps } from "./support.ts";

const OWNER = "acct_loudness_view_owner", NOW = Date.UTC(2026, 10, 27, 12);
const address = { accountId: OWNER, productionId: "loudness-view" }, person = { kind: "person" as const, accountId: OWNER };

describe("the Mix stage view's loudness choice (L-EDIT 6.7)", () => {
  test("Mix carries every listed standard and no choice until the owner makes one, then the policy's standard; no other stage carries it", async () => {
    const db = new MemoryStateDatabase();
    await seedStudioStarter(db, address, person, { clock: () => NOW });
    await ensureStudioTitle(db, address, "Loudness view");
    const rt = studioRuntimeOf(testDeps({ db, clock: { now: () => NOW } }));
    const options = { hasPasskey: true, timeZone: "UTC", reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] } };
    const listed = STUDIO_LOUDNESS_STANDARDS.standards.map(({ id, name, targetLufs, maxTruePeakDbfs }) => ({ id, name, targetLufs, maxTruePeakDbfs }));
    const before = await readStudioStageView(rt, address, person, "mix", options);
    expect(before.loudness).toEqual({ standards: listed, chosen: null, canChoose: true });
    expect((await readStudioStageView(rt, address, person, "cut", options)).loudness).toBeUndefined();
    const second = STUDIO_LOUDNESS_STANDARDS.standards[1]!;
    await chooseProgramLoudness(rt, address, { person, viewDigest: before.viewDigest, standard: second.id });
    const after = await readStudioStageView(rt, address, person, "mix", options);
    expect(after.loudness).toEqual({ standards: listed, chosen: { id: second.id, name: second.name, targetLufs: second.targetLufs, maxTruePeakDbfs: second.maxTruePeakDbfs }, canChoose: true });
  });
});

describe("a made region that waits on an editorial render (L-EDIT 5.7, 6.11)", () => {
  const made: Extract<StudioStageMade, { kind: "player" }> = {
    kind: "player", madeBy: { maker: { kind: "unknown", label: "Maker not recorded" }, at: null }, blocks: [],
    player: { stageId: "cut", title: "The cut", focus: "picture", emphasize: [], shotDetails: false, range: null, current: 1, timelines: [], pins: [], state: "missing", line: "Preparing this for review.", records: ["rm_x"] },
  };
  const record = (state: StudioEditorialRender["state"], code: NonNullable<StudioEditorialRender["failure"]>["code"] | null = null) =>
    ({ renderId: `render_${"a".repeat(32)}`, state, failure: code === null ? null : { code, detail: "detail" } }) as unknown as StudioEditorialRender;

  test("every failure code a render record can carry has its words", () => {
    const codes = (studioEditorialRenderSchema.innerType().shape.failure.unwrap().shape.code.options as readonly string[]).slice().sort();
    expect(Object.keys(STUDIO_RENDER_FAILURE_WORDS).sort()).toEqual(codes);
  });

  test("failed is L-F's failed state with the words of 6.11; queued, running and missing name the render; finished leaves the region", () => {
    expect(withEditorialRender(made, record("failed", "source_missing"))).toEqual({
      ...made, player: { ...made.player, state: "failed", line: "The cut could not be rendered. A file this needs is missing.", records: [] },
      render: { renderId: `render_${"a".repeat(32)}`, state: "failed" },
    });
    expect(withEditorialRender(made, record("failed", "invalid_plan")).player.line).toBe("The cut could not be rendered. The render failed.");
    expect(withEditorialRender(made, record("running")).render).toEqual({ renderId: `render_${"a".repeat(32)}`, state: "running" });
    expect(withEditorialRender(made, record("queued")).player).toBe(made.player);
    expect(withEditorialRender(made, null).render).toEqual({ renderId: null, state: "missing" });
    expect(withEditorialRender(made, record("finished"))).toBe(made);
  });
});
