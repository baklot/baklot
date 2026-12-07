import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { STUDIO_INSTRUMENTS } from "../../src/hosted/studio/instruments/index.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { loadStudioTechniqueRegistry, type StudioTechniqueControls, type StudioTechniqueRegistry } from "../../src/hosted/studio/techniques.ts";
import { readStudioTechniqueControls, studioTechniqueView, studioToolsView, studioToolView } from "../../src/hosted/studio/tool-views.ts";
import { fixtureCheckRun } from "./fixtures/check-run.ts";
import { studioCheckRunHeadPath } from "../../src/hosted/studio/control-sets.ts";

const registry = loadStudioTechniqueRegistry();
const stages = loadStudioStageRegistry();
const pending = "Its controls are not confirmed yet, so a person is the check.";
const noChecks: StudioTechniqueControls = { isRegistered: () => false, isArmed: () => true };
const unarmed: StudioTechniqueControls = { isRegistered: () => true, isArmed: () => false };
const armed: StudioTechniqueControls = { isRegistered: () => true, isArmed: () => true };

describe("tools and techniques views", () => {
  test("lists every shipped tool and technique with registry words and count grammar", () => {
    const view = studioToolsView(registry);
    expect(view.title).toBe("Tools");
    expect(view.lead).toBe("The software the studio runs on its own servers. When a tool can do the job, the studio uses it before any model.");
    expect(view.techniquesTitle).toBe("Techniques");
    expect(view.techniquesLead).toBe("Named ways of making a thing, chaining tools and models. Each says what it guarantees and how that is checked.");
    expect(view.tools.map((item) => item.name)).toEqual(registry.tools.tools.map((tool) => tool.name));
    expect(view.techniques.map((item) => item.name)).toEqual(registry.techniques.map((technique) => technique.name));
    for (const [i, tool] of registry.tools.tools.entries()) {
      const row = view.tools[i]!;
      expect(row.path).toBe(`/tools/${tool.id}`);
      expect(row.does).toBe(tool.does);
      expect(row.meta).toContain(tool.versionWords);
      if (tool.licence) expect(row.meta).toContain(tool.licence.words);
      else expect(row.meta.split(" · ")).toHaveLength(2);
      const n = tool.stages.length;
      expect(row.used).toBe(n === 0 ? tool.sharedLibrary ? "Used in the shared library" : "Not used on a stage yet"
        : `Used on ${n} ${n === 1 ? "stage" : "stages"}${tool.sharedLibrary ? " and the shared library" : ""}`);
    }
    for (const [i, technique] of registry.techniques.entries()) {
      expect(view.techniques[i]).toEqual({ name: technique.name, path: `/techniques/${technique.id}`, sentence: technique.sentence, tag: technique.kind === "tools_only" ? "Tools only" : "Tools and a model" });
    }
    expect(view.tools.find((row) => row.name === "Blender")?.used).toBe("Used on 3 stages and the shared library");
    expect(view.tools.find((row) => row.name === "The archive")?.used).toBe("Used on 1 stage");
  });

  test("each tool page reads its version, licence, source, commands, stages and technique links from the records", () => {
    for (const tool of registry.tools.tools) {
      const view = studioToolView(tool.id, { registry, stages });
      expect(view).not.toBeNull();
      if (!view) throw new Error("missing tool view");
      expect(view.title).toBe(tool.name);
      expect(view.lead).toBe(tool.does);
      expect(view.facts.find((fact) => fact.label === "Runs on")?.value).toBe(tool.runsOnWords);
      expect(view.facts.find((fact) => fact.label === "Version")?.value).toBe(tool.versionWords);
      expect(view.facts.find((fact) => fact.label === "Licence")?.value ?? null).toBe(tool.licence?.words ?? null);
      expect(view.facts.find((fact) => fact.label === "Commercial work")?.value).toBe(tool.commercialUse.value === "allowed" || tool.commercialUse.met === true ? "Allowed" : tool.commercialUse.value === "prohibited" ? "Not allowed" : `Not confirmed. ${tool.commercialUse.condition}`);
      expect(view.usedForTitle).toBe("What the studio uses it for");
      expect(view.usedFor).toEqual(tool.usedFor);
      expect(view.neverForTitle).toBe("What it is never used for");
      expect(view.neverFor).toEqual(tool.neverFor);
      expect(view.howItRunsTitle).toBe("How it runs");
      expect(view.howItRuns).toBe(tool.howItRuns);
      expect(view.commandsTitle).toBe("What the studio runs");
      expect(view.commands).toEqual(registry.tools.commands.filter((command) => command.tool === tool.id).map((command) => ({ command: command.argv.map((arg) => typeof arg === "string" ? arg : `<${arg.param}>`).join(" "), does: command.does })));
      expect(view.stagesTitle).toBe("Stages that use it");
      expect(view.stages).toEqual([...tool.stages.map((id) => stages.byId[id].label), ...(tool.sharedLibrary ? ["the shared library"] : [])]);
      expect(view.techniquesTitle).toBe("Techniques that use it");
      if (tool.licence) {
        const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${tool.licence.source.read}T00:00:00Z`));
        expect(view.detail.licence).toBe(`Licence: ${tool.licence.source.url}, read ${date}.`);
      } else expect(view.detail.licence).toBeNull();
    }
    const remotion = studioToolView("remotion", { registry, stages });
    expect(registry.tools.byId.remotion?.commercialUse).toMatchObject({
      value: "conditional", met: true, condition: "Jason confirmed Baklot qualifies for Remotion's free licence as a for-profit organization with up to three employees.",
    });
    expect(remotion?.facts.find((fact) => fact.label === "Commercial work")?.value).toBe("Allowed");
    expect(studioToolView("product-measure", { registry, stages })?.techniques.map((item) => item.name)).toContain("Stage the real product");
    expect(studioToolView("__proto__", { registry, stages })).toBeNull();
    expect(studioToolView("missing", { registry, stages })).toBeNull();
  });

  test("library-only and commercial permission states follow the supplied records", () => {
    const original = registry.tools.byId.remotion!;
    const libraryOnly = { ...original, stages: [], sharedLibrary: true };
    const prohibited = { ...libraryOnly, commercialUse: { value: "prohibited" as const, condition: null, met: null, source: original.commercialUse.source } };
    const permitted = { ...libraryOnly, commercialUse: { value: "conditional" as const, condition: "A licence is needed.", met: true, source: original.commercialUse.source } };
    const forTool = (tool: typeof libraryOnly): StudioTechniqueRegistry => ({
      ...registry, tools: { ...registry.tools, tools: [tool], byId: { ...registry.tools.byId, [tool.id]: tool } },
    });
    expect(studioToolsView(forTool(libraryOnly)).tools[0]?.used).toBe("Used in the shared library");
    expect(studioToolView(prohibited.id, { registry: forTool(prohibited), stages })?.facts.find((fact) => fact.label === "Commercial work")?.value).toBe("Not allowed");
    expect(studioToolView(permitted.id, { registry: forTool(permitted), stages })?.facts.find((fact) => fact.label === "Commercial work")?.value).toBe("Allowed");
  });

  test("each technique prints its steps, guarantees, pending state, linked tools and registered locations", () => {
    for (const technique of registry.techniques) {
      const view = studioTechniqueView(technique.id, { registry, stages, controls: noChecks });
      expect(view).not.toBeNull();
      if (!view) throw new Error("missing technique view");
      expect(view.title).toBe(technique.name);
      expect(view.lead).toBe(technique.sentence);
      expect(view.tag).toBe(technique.kind === "tools_only" ? "Tools only" : "Tools and a model");
      expect(view.availability).toBe(technique.implementation === null
        ? technique.id === "compose-the-intro" ? "This technique waits for the assembly service." : "The studio cannot use this technique yet."
        : null);
      expect(view.stepsTitle).toBe("How it works");
      expect(view.guaranteesTitle).toBe("What it guarantees");
      expect(view.stagesTitle).toBe("Where the studio uses it");
      expect(view.stages).toEqual(technique.stages.map((id) => id === "shared-library" ? "the shared library" : stages.byId[id].label));
      expect(view.neverForTitle).toBe("Never used for");
      expect(view.neverFor).toEqual(technique.neverFor);
      for (const [i, step] of technique.steps.entries()) {
        const shown = view.steps[i]!;
        if (step.person) expect(shown.line).toBe("You decide.");
        else expect(shown.line).toContain(step.does);
        for (const link of shown.links) {
          expect(shown.line.split(link.text)).toHaveLength(2);
          expect(link.path.startsWith("/tools/")).toBe(true);
        }
      }
      for (const [i, guarantee] of technique.guarantees.entries()) {
        const row = view.guarantees[i]!;
        const words = registry.guarantees.guarantees[guarantee.id];
        expect(row.says).toBe(words.says);
        expect(row.check.line).toBe(`Checked by: ${words.check}${/[.!?]$/.test(words.check) ? "" : "."}`);
        // Admission enforces its own guarantee (studioGuaranteeStatus), so it reads guaranteed with no control; every other guarantee waits for its armed check.
        const byAdmission = guarantee.checkedBy.kind === "admission";
        expect(row.state).toBe(byAdmission ? "guaranteed" : "pending");
        expect(row.notice).toBe(byAdmission ? null : pending);
        const withoutControls = studioTechniqueView(technique.id, { registry, stages, controls: unarmed })!.guarantees[i]!;
        expect(withoutControls.state).toBe(byAdmission ? "guaranteed" : "pending");
        expect(withoutControls.notice).toBe(byAdmission ? null : pending);
        const confirmed = studioTechniqueView(technique.id, { registry, stages, controls: armed })!.guarantees[i]!;
        expect(confirmed.state).toBe("guaranteed");
        expect(confirmed.notice).toBeNull();
      }
    }
    expect(studioTechniqueView("stage-real-product", { registry, stages })?.steps[3]?.line).toBe("You decide.");
    expect(studioTechniqueView("missing", { registry, stages })).toBeNull();
    expect(studioTechniqueView("constructor", { registry, stages })).toBeNull();
  });

  test("the assembly hold applies only while compose-the-intro lacks an implementation, and the registered one has none", () => {
    const compose = registry.byId["compose-the-intro"]!;
    expect(compose.implementation).not.toBeNull();
    expect(studioTechniqueView(compose.id, { registry, stages })?.availability).toBeNull();
    const withdrawn = { ...compose, implementation: null };
    const withoutImplementation: StudioTechniqueRegistry = { ...registry, byId: { ...registry.byId, [compose.id]: withdrawn } };
    expect(studioTechniqueView(compose.id, { registry: withoutImplementation, stages })?.availability).toBe("This technique waits for the assembly service.");
    // place-the-mark is built by the agents lane: its record names its implementation, so its view holds nothing back.
    const mark = registry.byId["place-the-mark"]!;
    expect(mark.implementation).toEqual({ module: "techniques/place-the-mark.ts", export: "run", asks: ["mark-place"] });
    expect(studioTechniqueView(mark.id, { registry, stages })?.availability).toBeNull();
    // A technique with no implementation says so in the generic words, whichever one it is: the same record, built without one.
    const unbuilt: StudioTechniqueRegistry = { ...registry, byId: { ...registry.byId, [mark.id]: { ...mark, implementation: null } } };
    expect(studioTechniqueView(mark.id, { registry: unbuilt, stages })?.availability).toBe("The studio cannot use this technique yet.");
    expect(studioTechniqueView("place-the-mark", { registry, stages })?.stages).toContain("the shared library");
    expect(studioTechniqueView("turntable", { registry, stages })?.stages).toContain("the shared library");
  });

  test("admission is guaranteed without a control, but a substituted checker is pending", () => {
    const original = registry.byId["mechanical-fix"]!;
    const technique = { ...original, guarantees: [{ id: "still-approved-first" as const, checkedBy: { kind: "admission" as const } }] };
    const example: StudioTechniqueRegistry = { ...registry, byId: { ...registry.byId, [technique.id]: technique } };
    expect(studioTechniqueView(technique.id, { registry: example, stages, controls: noChecks })?.guarantees[0]).toEqual({ says: "No shot is made from words alone.", check: { line: "Checked by: the studio admits shot video only with an approved still.", links: [] }, state: "guaranteed", notice: null });
    const invalid = { ...technique, guarantees: [{ id: "starts-on-still" as const, checkedBy: { kind: "admission" as const } }] };
    const wrong: StudioTechniqueRegistry = { ...registry, byId: { ...registry.byId, [invalid.id]: invalid } };
    expect(studioTechniqueView(invalid.id, { registry: wrong, stages, controls: armed })?.guarantees[0]?.state).toBe("pending");
  });

  test("release arming requires a matching stored confirmation for every required medium", async () => {
    const db = new MemoryStateDatabase();
    const id = "board-index";
    const media = [...new Set(STUDIO_DEPENDENCY_GRAPH().evidence.filter((node) => node.instrument === id).flatMap((node) => node.media))];
    expect(media).toEqual(["document"]);
    const checks = Object.keys(STUDIO_INSTRUMENTS()[id]!.labels).sort();
    const manifestDigest = `sha256:${"a".repeat(64)}`;
    const runId = "run-one";
    const run = fixtureCheckRun(id, "document", manifestDigest, runId, checks, null);
    const runDigest = run.head.runDigest;
    const callId = `check-call-sha256:${"c".repeat(64)}`;
    const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument: id, medium: "document", manifestDigest, runId, runDigest, checks, judge: null });
    const entry = { implementationDigest: `sha256:${"d".repeat(64)}`, controls: { document: manifestDigest }, armed: { document: { confirmation: { callId, recordDigest }, checks, judge: null } } };
    const release: StudioGateRelease = { ...STUDIO_GATE_RELEASE(), instruments: { ...STUDIO_GATE_RELEASE().instruments, [id]: entry } };
    const path = `studioChecks/${id}~document/calls/${Buffer.from(callId).toString("base64url")}`;
    const record = { format: "studio-check-call-v1", call: "accept", callId, instrument: id, medium: "document", manifestDigest, recordDigest, runId, runDigest, checks, judge: null, actor: { kind: "person", accountId: "owner" }, at: 1 };
    expect((await readStudioTechniqueControls(db, release)).isArmed(id)).toBe(false);
    await db.transaction(async (tx) => { tx.set(path, { ...record, manifestDigest: `sha256:${"e".repeat(64)}` }); });
    expect((await readStudioTechniqueControls(db, release)).isArmed(id)).toBe(false);
    await db.transaction(async (tx) => { tx.set(path, record); for (const item of run.withCall(callId)) tx.set(item.path, item.value); });
    const controls = await readStudioTechniqueControls(db, release);
    expect(controls.isRegistered(id)).toBe(true);
    expect(controls.isArmed(id)).toBe(true);
    const headPath = studioCheckRunHeadPath(id, "document", manifestDigest, null);
    await db.transaction(async (tx) => { tx.set(headPath, { runId: "run-two", runDigest: studioDigest("run-two") }); });
    expect((await readStudioTechniqueControls(db, release)).isArmed(id)).toBe(false);
    await db.transaction(async (tx) => { tx.set(headPath, run.head); });
    expect((await readStudioTechniqueControls(db, release)).isArmed(id)).toBe(true);
    expect(controls.isRegistered("unknown")).toBe(false);
    const staleGraph: StudioGateRelease = { ...release, graphSha256: "0".repeat(64) };
    expect((await readStudioTechniqueControls(db, staleGraph)).isArmed(id)).toBe(false);
    const missingImplementation: StudioGateRelease = { ...release, instruments: { ...release.instruments, [id]: { ...entry, implementationDigest: null } } };
    expect((await readStudioTechniqueControls(db, missingImplementation)).isArmed(id)).toBe(false);
    const partial: StudioGateRelease = { ...release, instruments: { ...release.instruments, [id]: { ...entry, armed: { document: { ...entry.armed.document, checks: [] } } } } };
    expect((await readStudioTechniqueControls(db, partial)).isArmed(id)).toBe(false);
  });
});
