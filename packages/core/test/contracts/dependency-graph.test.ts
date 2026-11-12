import { describe, expect, test } from "bun:test";
import { expectRejected, readJson, runFixtureDirectory, schemaIdOf, type Mirror, type MirrorResult } from "./harness";

/**
 * Phase B slice F: the studio dependency graph (02-contracts section 4; dispatch section 4, slice F).
 * The schema checks structure. The mirror below checks the rules that span items, which JSON Schema cannot express:
 * declared types, projections and qualifiers; cycles; gate coverage; decision bindings; and the still-first walk.
 * Each rule has a named rejection over a mutated copy of the committed graph.
 */

const SCHEMA = "contracts/studio-dependency-graph.schema.json";
const DATA = "contracts/studio-dependency-graph.json";
const COMMON = "contracts/studio/common.schema.json";

interface InputRef {
  selector: string;
  edge: string;
}
interface ArtifactTypeNode {
  idPatterns: string[];
  class: string;
  form: string;
  scopes: string[];
  schema: string | null;
  inputs: InputRef[];
}
interface EvidenceNode {
  station: string;
  unitKind: string;
  unit: string;
  gate: string;
  instrument: string;
  authority: string;
  media: string[];
  inputs: InputRef[];
}
interface DecisionNode {
  stage: string;
  gate: string;
  subject: string;
  inputs: InputRef[];
  voidedBy: string[];
}
interface ProjectionNode {
  source: string;
  args: string;
  description: string;
}
interface Graph {
  schemaVersion: number;
  artifactTypes: Record<string, ArtifactTypeNode>;
  evidence: EvidenceNode[];
  decisions: DecisionNode[];
  projections: Record<string, ProjectionNode>;
  qualifiers: Record<string, { description: string }>;
  findings: unknown[];
}
interface CommonShape {
  $defs: { artifactType: { enum: string[] } };
}
interface GateSchemaShape {
  properties: { evidence: { items: { properties: { gate: { enum: string[] } } } } };
}
type Failure = { field: string; reason: string };

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function loadGraph(): Graph {
  // Unchecked cast: a committed file that the schema test validates first, in runFixtureDirectory below.
  return readJson(DATA) as Graph;
}

function artifactTypeEnum(): string[] {
  // Unchecked cast: the common schema is a committed file whose shape the convention walker checks.
  const common = readJson(COMMON) as CommonShape;
  return common.$defs.artifactType.enum;
}

function engineGates(): string[] {
  // Unchecked cast: the graph schema is a committed file; its gate enum is the set of engine gates.
  const schema = readJson(SCHEMA) as GateSchemaShape;
  return schema.properties.evidence.items.properties.gate.enum;
}

function mutated(edit: (graph: Graph) => void): Graph {
  const graph = structuredClone(loadGraph());
  edit(graph);
  return graph;
}

/** `[series:]pattern[@qualifier][#[projection][(args)]]`, as the schema's description states it. */
const SELECTOR_SHAPE = /^(series:)?([^@#()]+)(?:@([a-z]+))?(?:#([a-z-]*)(?:\(([^()]*)\))?)?$/;

interface Selector {
  series: boolean;
  type: string;
  qualifier: string | undefined;
  hash: boolean;
  projection: string;
  args: string | undefined;
}

function parseSelector(text: string): Selector | undefined {
  const match = SELECTOR_SHAPE.exec(text);
  if (match === null) return undefined;
  const pattern = match[2] ?? "";
  return {
    series: match[1] !== undefined,
    type: pattern.split(/[/~]/)[0] ?? "",
    qualifier: match[3],
    hash: text.includes("#"),
    projection: match[4] ?? "",
    args: match[5],
  };
}

/**
 * Output types of a paid video or lip-sync operation (03-station-map section 2, row 27: take, spend shot-video and
 * lip-sync). The graph's artifactTypes carry no operation class, so this list is the one hand-maintained input.
 */
const VIDEO_OUTPUT_TYPES = ["take"];

/** The decisions 02-contracts section 7.3 requires, with the Binds column as the binding set (the readout is retired). */
const EXPECTED_DECISIONS: { stage: string; gate: string; subject: string; binds: string[] }[] = [
  { stage: "board", gate: "greenlight", subject: "production", binds: ["production-plan", "board"] },
  { stage: "plan", gate: "greenlight", subject: "production", binds: ["production-plan"] },
  { stage: "screening", gate: "screening", subject: "production", binds: ["animatic", "production-plan"] },
  {
    stage: "still",
    gate: "still",
    subject: "shot",
    binds: ["shot-still/{shotId}/{n}", "shot-contract/{shotId}", "canon#refs(shot-contract/{shotId})"],
  },
  { stage: "escalation", gate: "review", subject: "shot", binds: ["shot-contract/{shotId}", "take/{shotId}/{n}"] },
  { stage: "cut", gate: "cut_lock", subject: "production", binds: ["edit-decision"] },
  { stage: "package", gate: "package", subject: "production", binds: ["delivery-manifest", "master/{deliverable}"] },
];

function approvedStillInput(node: ArtifactTypeNode | undefined): boolean {
  return (node?.inputs ?? []).some((input) => {
    const parsed = parseSelector(input.selector);
    return parsed?.type === "shot-still" && parsed.qualifier === "approved";
  });
}

/** Every artifact type reachable from these selectors through artifact inputs, the selectors' own types included. */
function reachableTypes(types: Map<string, ArtifactTypeNode>, selectors: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = selectors.map((selector) => parseSelector(selector)?.type ?? "");
  while (queue.length > 0) {
    const name = queue.shift() ?? "";
    const node = types.get(name);
    if (seen.has(name) || node === undefined) continue;
    seen.add(name);
    for (const input of node.inputs) queue.push(parseSelector(input.selector)?.type ?? "");
  }
  return seen;
}

/**
 * The still-first rule (03-station-map section 4; decision 0015). Two checks:
 * - each video output type has a direct input on shot-still with the approved qualifier;
 * - every technical or review evidence node on a shot unit reaches an approved still through a video output.
 */
function stillFirstFailures(graph: Graph): Failure[] {
  const types = new Map(Object.entries(graph.artifactTypes));
  const failures: Failure[] = [];
  for (const video of VIDEO_OUTPUT_TYPES) {
    const node = types.get(video);
    if (node === undefined) {
      failures.push({ field: `/artifactTypes/${video}`, reason: `video output ${video} is not an artifact type` });
    } else if (!approvedStillInput(node)) {
      failures.push({ field: `/artifactTypes/${video}/inputs`, reason: `${video} has no input on shot-still with the approved qualifier` });
    }
  }
  graph.evidence.forEach((evidence, i) => {
    if (evidence.unitKind !== "shot" || (evidence.gate !== "technical" && evidence.gate !== "review")) return;
    const reached = reachableTypes(types, evidence.inputs.map((input) => input.selector));
    const throughVideo = VIDEO_OUTPUT_TYPES.some((video) => reached.has(video) && approvedStillInput(types.get(video)));
    if (!throughVideo) {
      failures.push({ field: `/evidence/${i}/inputs`, reason: `${evidence.instrument} does not reach an approved still through a video output` });
    }
  });
  return failures;
}

/** The mirror for this schema: the cross-item rules. Field names are JSON pointers into the graph. */
const graphMirror: Mirror = (value, target): MirrorResult => {
  if (target !== undefined) return { valid: false, failures: [{ field: target, reason: "the graph has no $defs records" }] };
  const graph = value as Graph;
  const failures: Failure[] = [];
  const types = new Map(Object.entries(graph.artifactTypes));
  const projections = new Map(Object.entries(graph.projections));
  const qualifiers = new Set(Object.keys(graph.qualifiers));
  const enumTypes = artifactTypeEnum();

  for (const name of enumTypes) {
    if (!types.has(name)) failures.push({ field: "/artifactTypes", reason: `no entry for artifact type ${name}` });
  }
  for (const name of types.keys()) {
    if (!enumTypes.includes(name)) failures.push({ field: "/artifactTypes", reason: `${name} is not an artifactType` });
  }
  for (const [name, node] of types) {
    if ((node.schema === null) !== (node.form === "media")) {
      failures.push({ field: `/artifactTypes/${name}/form`, reason: "form is media exactly when schema is null" });
    }
  }

  const selectorIssues = (selector: string, field: string): void => {
    const parsed = parseSelector(selector);
    if (parsed === undefined) {
      failures.push({ field, reason: `selector ${selector} does not parse` });
      return;
    }
    const node = types.get(parsed.type);
    if (!parsed.hash) {
      if (node === undefined && (projections.get(parsed.type)?.source ?? "artifact") === "artifact") {
        failures.push({ field, reason: `type ${parsed.type} is not declared` });
      }
    } else {
      const key = `${parsed.type}#${parsed.projection}`;
      const projection = projections.get(key);
      if (projection === undefined) {
        failures.push({ field, reason: `projection ${key} is not declared` });
      } else {
        if (node === undefined && projection.source === "artifact") failures.push({ field, reason: `type ${parsed.type} is not declared` });
        if (projection.args === "none" && parsed.args !== undefined) failures.push({ field, reason: `${key} takes no arguments` });
        if (projection.args !== "none" && parsed.args === undefined) failures.push({ field, reason: `${key} needs arguments` });
        if (projection.args === "names" && parsed.args !== undefined && !/^[a-z]+(,[a-z]+)*$/.test(parsed.args)) {
          failures.push({ field, reason: `${key} takes a list of names` });
        }
        if (projection.args === "selector" && parsed.args !== undefined) {
          const inner = parseSelector(parsed.args);
          if (inner === undefined || !types.has(inner.type)) failures.push({ field, reason: `${key} takes an artifact selector` });
        }
      }
    }
    if (parsed.series && (node === undefined || !node.scopes.includes("series"))) {
      failures.push({ field, reason: `series: prefix on ${parsed.type}, which has no series scope` });
    }
    if (parsed.qualifier !== undefined && !qualifiers.has(parsed.qualifier)) {
      failures.push({ field, reason: `qualifier ${parsed.qualifier} is not declared` });
    }
    if (parsed.type === "poc-study") {
      failures.push({ field, reason: "poc-study is an input; a study never counts (03 section 9, phase 2)" });
    }
  };

  for (const [name, node] of types) {
    node.inputs.forEach((input, j) => selectorIssues(input.selector, `/artifactTypes/${name}/inputs/${j}`));
  }
  const evidenceSelectorIssues = (input: InputRef, field: string): void => {
    selectorIssues(input.selector, field);
    if (input.edge !== "binds" && input.edge !== "references") {
      failures.push({ field: `${field}/edge`, reason: `${input.edge} is not legal on evidence or a decision` });
    }
  };
  graph.evidence.forEach((evidence, i) => {
    evidence.inputs.forEach((input, j) => evidenceSelectorIssues(input, `/evidence/${i}/inputs/${j}`));
  });
  graph.decisions.forEach((decision, i) => {
    decision.inputs.forEach((input, j) => evidenceSelectorIssues(input, `/decisions/${i}/inputs/${j}`));
    const bound = new Set(decision.inputs.map((input) => input.selector));
    decision.voidedBy.forEach((selector, k) => {
      const field = `/decisions/${i}/voidedBy/${k}`;
      selectorIssues(selector, field);
      if (!bound.has(selector)) failures.push({ field, reason: `${selector} is voidedBy but is not an input` });
    });
  });

  const done = new Set<string>();
  const visit = (name: string, stack: string[]): void => {
    if (done.has(name)) return;
    if (stack.includes(name)) {
      failures.push({
        field: `/artifactTypes/${name}/inputs`,
        reason: `dependency cycle: ${[...stack.slice(stack.indexOf(name)), name].join(" -> ")}`,
      });
      return;
    }
    const node = types.get(name);
    if (node === undefined) return;
    for (const input of node.inputs) {
      const dependency = parseSelector(input.selector)?.type;
      if (dependency !== undefined && types.has(dependency)) visit(dependency, [...stack, name]);
    }
    done.add(name);
  };
  for (const name of types.keys()) visit(name, []);

  const evidenceGates = new Set(graph.evidence.map((evidence) => evidence.gate));
  for (const gate of engineGates()) {
    if (!evidenceGates.has(gate)) failures.push({ field: "/evidence", reason: `engine gate ${gate} has no evidence node` });
  }
  // L17: a human node judges no media, every other node judges at least one, and one instrument id has one media set.
  const mediaByInstrument = new Map<string, string>();
  graph.evidence.forEach((evidence, i) => {
    const media = [...evidence.media].sort().join(",");
    if (evidence.authority === "human" && evidence.media.length > 0) failures.push({ field: `/evidence/${i}/media`, reason: "a human node judges no media" });
    if (evidence.authority !== "human" && evidence.media.length === 0) failures.push({ field: `/evidence/${i}/media`, reason: `${evidence.instrument} judges no media` });
    const earlier = mediaByInstrument.get(evidence.instrument);
    if (earlier === undefined) mediaByInstrument.set(evidence.instrument, media);
    else if (earlier !== media) failures.push({ field: `/evidence/${i}/media`, reason: `${evidence.instrument} lists ${media}, an earlier node lists ${earlier}` });
  });

  if (graph.decisions.length !== EXPECTED_DECISIONS.length) {
    failures.push({ field: "/decisions", reason: `${graph.decisions.length} decision nodes, expected ${EXPECTED_DECISIONS.length}` });
  }
  for (const expected of EXPECTED_DECISIONS) {
    const matches = graph.decisions
      .map((decision, i) => ({ decision, i }))
      .filter(({ decision }) => decision.stage === expected.stage && decision.gate === expected.gate && decision.subject === expected.subject);
    const match = matches.length === 1 ? matches[0] : undefined;
    if (match === undefined) {
      failures.push({ field: "/decisions", reason: `expected one ${expected.stage} decision on ${expected.gate}, found ${matches.length}` });
      continue;
    }
    const binds = match.decision.inputs.filter((input) => input.edge === "binds").map((input) => input.selector).sort();
    if (JSON.stringify(binds) !== JSON.stringify([...expected.binds].sort())) {
      failures.push({ field: `/decisions/${match.i}/inputs`, reason: `binds ${JSON.stringify(binds)}, Binds column says ${JSON.stringify(expected.binds)}` });
    }
  }

  failures.push(...stillFirstFailures(graph));

  return failures.length === 0 ? { valid: true } : { valid: false, failures };
};

function expectFailureAt(graph: Graph, field: string): void {
  const result = graphMirror(graph, undefined);
  check(!result.valid, `expected the mirror to reject the graph at ${field}, but it accepted it`);
  check(
    result.failures.some((failure) => failure.field === field),
    `expected a failure at ${field}; got ${JSON.stringify(result.failures)}`,
  );
}

function evidenceIndex(instrument: string): number {
  const index = loadGraph().evidence.findIndex((evidence) => evidence.instrument === instrument);
  check(index >= 0, `no evidence node named ${instrument}`);
  return index;
}

function decisionIndex(stage: string): number {
  const index = loadGraph().decisions.findIndex((decision) => decision.stage === stage);
  check(index >= 0, `no ${stage} decision`);
  return index;
}

// The schema-layer fixture: contracts/studio-dependency-graph/ holds the invalid evidence edge.
runFixtureDirectory(SCHEMA, { mirror: graphMirror });

describe("the committed graph and its contract checks", () => {
  test("the committed graph passes the mirror", () => {
    expect(graphMirror(loadGraph(), undefined)).toStrictEqual({ valid: true });
  });

  test("artifactTypes keys equal the common artifactType enum, in both directions", () => {
    expect(Object.keys(loadGraph().artifactTypes).sort()).toStrictEqual([...artifactTypeEnum()].sort());
  });

  test("each artifact type matches section 3.9 for ids, class, scope and schema path", () => {
    const spec: [type: string, ids: string, cls: string, scopes: string, schema: string | null][] = [
      ["brief", "brief", "C", "production", "studio/documents/brief"],
      ["audience", "audience", "W", "production", "studio/documents/audience"],
      ["constraints", "constraints", "C", "production", "studio/documents/constraints"],
      ["deliverables", "deliverables", "C", "production", "studio/documents/deliverables"],
      ["premise", "premise", "W", "production", "studio/documents/premise"],
      ["directions", "directions", "W", "production", "studio/documents/directions"],
      ["poc-study", "poc-study/{n}", "W", "production", null],
      ["canon", "canon", "C", "production,series", "studio/documents/canon"],
      ["cast", "cast", "C", "production", "studio/documents/cast"],
      ["references", "references", "C", "production", "studio/documents/references"],
      ["series-state", "series-state", "C", "production,series", "studio/documents/series-state"],
      ["synopsis", "synopsis", "W", "production", "studio/documents/synopsis"],
      ["beats", "beats", "C", "production", "studio/documents/beats"],
      ["treatment", "treatment", "W", "production", "studio/documents/treatment"],
      ["episode-arc", "episode-arc", "W", "production", "studio/documents/episode-arc"],
      ["script", "script", "C", "production", "studio/documents/script"],
      ["voice-direction", "voice-direction", "C", "production", "studio/documents/voice-direction"],
      ["claims", "claims", "C", "production", "studio/documents/claims"],
      ["direction-book", "direction-book", "C", "production", "studio/documents/direction-book"],
      ["shot-contract", "shot-contract/{shotId}", "C", "production", "studio/documents/shot-contract"],
      ["routing", "routing/class/{operationClass} | routing/shot/{shotId}", "R", "production", "studio/routing"],
      ["transition", "transition/{from}~{to}", "C", "production", "studio/documents/transition"],
      ["transition-intent", "transition-intent/{from}~{to}", "W", "production", "studio/documents/transition-intent"],
      ["passage", "passage/{id}", "C", "production", "studio/documents/passage"],
      ["production-plan", "production-plan", "D", "production", "production-plan-v3"],
      ["board-study", "board-study/{shotId}", "P", "production", null],
      ["board", "board", "D", "production", null],
      ["animatic", "animatic", "D", "production", null],
      ["source", "source/{id}", "P", "production", null],
      ["shot-still", "shot-still/{shotId}/{n}", "P", "production", null],
      ["take", "take/{shotId}/{n}", "P", "production", null],
      ["voice-take", "voice-take/{cueId}/{n}", "P", "production", null],
      ["score-take", "score-take/{n}", "P", "production", null],
      ["sound", "sound/{id}/{n}", "P", "production", null],
      ["cut-proxy", "cut-proxy", "D", "production", null],
      ["master", "master/{deliverable}", "D", "production", null],
      ["timeline", "timeline", "P", "production", "studio/documents/timeline"],
      ["sound-edit", "sound-edit", "P", "production", "studio/documents/sound-edit"],
      ["edit-decision", "edit-decision", "P", "production", "studio/documents/edit-decision"],
      ["picture-treatment", "picture-treatment", "P", "production", "studio/documents/picture-treatment"],
      ["mix", "mix", "P", "production", "studio/documents/mix"],
      ["titles", "titles", "P", "production", "studio/documents/titles"],
      ["captions", "captions", "P", "production", "studio/documents/captions"],
      ["master-spec", "master-spec/{deliverable}", "P", "production", "studio/documents/master-spec"],
      ["delivery-manifest", "delivery-manifest", "D", "production", "studio/documents/delivery-manifest"],
    ];
    const types = loadGraph().artifactTypes;
    for (const [type, ids, cls, scopes, schema] of spec) {
      const node = types[type];
      check(node !== undefined, `${type} is missing`);
      expect(node.idPatterns).toStrictEqual(ids.split(" | "));
      expect(node.class).toBe(cls);
      expect([...node.scopes].sort()).toStrictEqual(scopes.split(",").sort());
      expect(node.schema).toBe(schema === null ? null : `contracts/${schema}.schema.json`);
    }
    expect(spec.length).toBe(Object.keys(types).length);
  });

  test("still first: every video output takes an approved still, and every shot technical or review node reaches it through the take", () => {
    expect(stillFirstFailures(loadGraph())).toStrictEqual([]);
  });

  test("the example shot-inspection node of section 4.1 is representable: same unit and inputs, as objects", () => {
    const node = loadGraph().evidence[evidenceIndex("shot-inspection")];
    check(node !== undefined, "shot-inspection is missing");
    expect(node.unit).toBe("shot/{shotId}");
    expect(node.inputs.map((input) => input.selector)).toStrictEqual([
      "take/{shotId}/{n}",
      "shot-contract/{shotId}",
      "shot-still/{shotId}@approved",
      "cast#present(shot-contract/{shotId})",
      "voice-direction#cues(shot-contract/{shotId})",
      "constraints#picture",
      "canon#refs(shot-contract/{shotId})",
      "rubric",
      "controls#(gate,medium)",
      "implementation#(gate)",
    ]);
  });
});

describe("schema rejections (inline mutations of the committed graph)", () => {
  const schemaId = schemaIdOf(SCHEMA);

  test("a generated_from edge on a decision is rejected at the edge", () => {
    const graph = mutated((g) => {
      const first = g.decisions[0]?.inputs[0];
      check(first !== undefined, "no decision input");
      first.edge = "generated_from";
    });
    expectRejected(schemaId, graph, { instancePath: "/decisions/0/inputs/0/edge", keyword: "enum" });
  });

  test("a selector with an unknown qualifier is rejected at the selector", () => {
    const graph = mutated((g) => {
      const first = g.artifactTypes["take"]?.inputs[0];
      check(first !== undefined, "no take input");
      first.selector = "shot-still/{shotId}@final";
    });
    expectRejected(schemaId, graph, { instancePath: "/artifactTypes/take/inputs/0/selector", keyword: "pattern" });
  });

  test("a schema path without the .schema.json suffix is rejected", () => {
    const graph = mutated((g) => {
      const brief = g.artifactTypes["brief"];
      check(brief !== undefined, "no brief");
      brief.schema = "contracts/studio/documents/brief";
    });
    expectRejected(schemaId, graph, { instancePath: "/artifactTypes/brief/schema", keyword: "anyOf" });
  });

  test("a form outside document and media is rejected", () => {
    const graph = mutated((g) => {
      const board = g.artifactTypes["board"];
      check(board !== undefined, "no board");
      board.form = "video";
    });
    expectRejected(schemaId, graph, { instancePath: "/artifactTypes/board/form", keyword: "enum" });
  });

  test("an artifact type key outside the enum is rejected", () => {
    const graph = mutated((g) => {
      const brief = g.artifactTypes["brief"];
      check(brief !== undefined, "no brief");
      g.artifactTypes["rubric"] = structuredClone(brief);
    });
    expectRejected(schemaId, graph, { instancePath: "/artifactTypes", keyword: "enum" });
  });

  test("a qualifier other than approved, accepted or locked is rejected", () => {
    const graph = mutated((g) => {
      g.qualifiers["final"] = { description: "not a qualifier" };
    });
    expectRejected(schemaId, graph, { instancePath: "/qualifiers", keyword: "enum" });
  });

  test("a schemaVersion other than 1 is rejected", () => {
    const graph = mutated((g) => {
      g.schemaVersion = 2;
    });
    expectRejected(schemaId, graph, { instancePath: "/schemaVersion", keyword: "const" });
  });

  test("an unknown top-level key is rejected", () => {
    const graph = mutated((g) => {
      Object.assign(g, { cache: {} });
    });
    expectRejected(schemaId, graph, { instancePath: "", keyword: "additionalProperties" });
  });
});

describe("mirror rejections over mutated copies of the committed graph", () => {
  test("an undeclared projection is rejected at the input that names it", () => {
    const index = evidenceIndex("shot-inspection");
    const graph = mutated((g) => {
      const input = g.evidence[index]?.inputs[3];
      check(input !== undefined, "no cast input");
      input.selector = "cast#missing(shot-contract/{shotId})";
    });
    expectFailureAt(graph, `/evidence/${index}/inputs/3`);
  });

  test("an undeclared qualifier is rejected at the selector that names it", () => {
    const graph = mutated((g) => {
      delete g.qualifiers["accepted"];
    });
    expectFailureAt(graph, "/artifactTypes/timeline/inputs/0");
  });

  test("an undeclared artifact type in an input is rejected", () => {
    const graph = mutated((g) => {
      const input = g.artifactTypes["captions"]?.inputs[0];
      check(input !== undefined, "no captions input");
      input.selector = "storyboard";
    });
    expectFailureAt(graph, "/artifactTypes/captions/inputs/0");
  });

  test("a projection that takes no arguments rejects arguments", () => {
    const index = loadGraph().artifactTypes["take"]?.inputs.findIndex((input) => input.selector === "constraints#picture") ?? -1;
    const graph = mutated((g) => {
      const input = g.artifactTypes["take"]?.inputs[index];
      check(input !== undefined, "no picture input");
      input.selector = "constraints#picture(all)";
    });
    expectFailureAt(graph, `/artifactTypes/take/inputs/${index}`);
  });

  test("a series: prefix on a type without series scope is rejected", () => {
    const index = loadGraph().artifactTypes["production-plan"]?.inputs.findIndex((input) => input.selector === "series:series-state") ?? -1;
    const graph = mutated((g) => {
      const input = g.artifactTypes["production-plan"]?.inputs[index];
      check(input !== undefined, "no series input");
      input.selector = "series:brief";
    });
    expectFailureAt(graph, `/artifactTypes/production-plan/inputs/${index}`);
  });

  test("a dependency cycle is rejected", () => {
    const graph = mutated((g) => {
      g.artifactTypes["direction-book"]?.inputs.push({ selector: "production-plan", edge: "derives" });
    });
    const result = graphMirror(graph, undefined);
    check(!result.valid, "a cycle was accepted");
    check(
      result.failures.some((failure) => failure.reason.startsWith("dependency cycle:")),
      `expected a cycle failure; got ${JSON.stringify(result.failures)}`,
    );
  });

  test("poc-study as an input is rejected", () => {
    const index = evidenceIndex("shot-inspection");
    const graph = mutated((g) => {
      g.evidence[index]?.inputs.push({ selector: "poc-study/{n}", edge: "binds" });
    });
    expectFailureAt(graph, `/evidence/${index}/inputs/10`);
  });

  test("a take without an approved still input is rejected by the still-first walk", () => {
    const graph = mutated((g) => {
      const take = g.artifactTypes["take"];
      check(take !== undefined, "no take");
      take.inputs = take.inputs.filter((input) => input.selector !== "shot-still/{shotId}@approved");
    });
    expectFailureAt(graph, "/artifactTypes/take/inputs");
    expect(stillFirstFailures(graph).some((failure) => failure.field === "/artifactTypes/take/inputs")).toBe(true);
  });

  test("a shot technical node that bypasses the take is rejected by the walk", () => {
    const index = evidenceIndex("container-facts-ffprobe");
    const graph = mutated((g) => {
      const node = g.evidence[index];
      check(node !== undefined, "no container facts node");
      node.inputs = [{ selector: "shot-contract/{shotId}", edge: "binds" }];
    });
    expect(stillFirstFailures(graph)).toStrictEqual([
      { field: `/evidence/${index}/inputs`, reason: "container-facts-ffprobe does not reach an approved still through a video output" },
    ]);
  });

  test("a generated_from edge on evidence is rejected by the mirror as well as the schema", () => {
    const index = evidenceIndex("shot-semantic-review");
    const graph = mutated((g) => {
      const input = g.evidence[index]?.inputs[0];
      check(input !== undefined, "no review input");
      input.edge = "generated_from";
    });
    expectFailureAt(graph, `/evidence/${index}/inputs/0/edge`);
  });

  test("an engine gate with no evidence node is rejected", () => {
    const graph = mutated((g) => {
      g.evidence = g.evidence.filter((node) => node.gate !== "package");
    });
    expectFailureAt(graph, "/evidence");
  });

  test("a human node that judges media is rejected at its media", () => {
    const index = evidenceIndex("greenlight-decision");
    const graph = mutated((g) => {
      const node = g.evidence[index];
      check(node !== undefined, "no greenlight-decision node");
      node.media = ["document"];
    });
    expectFailureAt(graph, `/evidence/${index}/media`);
  });

  test("a non-human node that judges no media is rejected at its media", () => {
    const index = evidenceIndex("plan-preflight");
    const graph = mutated((g) => {
      const node = g.evidence[index];
      check(node !== undefined, "no plan-preflight node");
      node.media = [];
    });
    expectFailureAt(graph, `/evidence/${index}/media`);
  });

  test("an instrument whose nodes list two media sets is rejected at the later node", () => {
    const later = loadGraph()
      .evidence.map((node, i) => (node.instrument === "join-review-agent" ? i : -1))
      .filter((i) => i >= 0)
      .at(-1);
    check(later !== undefined, "no join-review-agent node");
    const graph = mutated((g) => {
      const node = g.evidence[later];
      check(node !== undefined, "no later join-review-agent node");
      node.media = ["audio"];
    });
    expectFailureAt(graph, `/evidence/${later}/media`);
  });

  test("a decision whose binds differ from the Binds column is rejected", () => {
    const index = decisionIndex("board");
    const graph = mutated((g) => {
      const decision = g.decisions[index];
      check(decision !== undefined, "no board decision");
      decision.inputs = decision.inputs.filter((input) => input.selector !== "board");
    });
    expectFailureAt(graph, `/decisions/${index}/inputs`);
  });

  test("a voidedBy entry that is not an input is rejected", () => {
    const index = decisionIndex("plan");
    const graph = mutated((g) => {
      const decision = g.decisions[index];
      check(decision !== undefined, "no plan decision");
      decision.voidedBy.push("brief");
    });
    expectFailureAt(graph, `/decisions/${index}/voidedBy/1`);
  });

  test("a missing artifact type key is rejected", () => {
    const graph = mutated((g) => {
      delete g.artifactTypes["poc-study"];
    });
    expectFailureAt(graph, "/artifactTypes");
  });

  test("a media form on a document schema is rejected", () => {
    const graph = mutated((g) => {
      const brief = g.artifactTypes["brief"];
      check(brief !== undefined, "no brief");
      brief.form = "media";
    });
    expectFailureAt(graph, "/artifactTypes/brief/form");
  });
});
