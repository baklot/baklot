import { describe, expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { composedHouseGraph } from "../house-pack";
import { expectRejected, readJson, runFixtureDirectory, schemaIdOf, validatorFor, type Mirror, type MirrorResult } from "./harness";

/**
 * Phase B slice F: the studio dependency graph (02-contracts section 4; dispatch section 4, slice F).
 * The schema checks structure. The mirror below checks the rules that span items, which JSON Schema cannot express:
 * declared types, projections and qualifiers; cycles; gate coverage; decision bindings; and the still-first walk.
 * Each rule has a named rejection over a mutated copy of the committed graph.
 */

const SCHEMA = "contracts/studio-dependency-graph.schema.json";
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
  decides: string;
  media: string[];
  inputs: InputRef[];
  requiredFor?: string[];
  requiredForMedium?: string[];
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
  qualifiers: Record<string, { description: string; resolvedBy: { artifactType: string; unitKind: string; gates: string[] }[] }>;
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
  // Unchecked cast: the base file joined to the house evidence, which the schema test validates first, in runFixtureDirectory below.
  return composedHouseGraph() as Graph;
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
  { stage: "take", gate: "review", subject: "shot", binds: ["take/{shotId}/{n}", "shot-contract/{shotId}", "shot-still/{shotId}@approved"] },
  { stage: "escalation", gate: "review", subject: "shot", binds: ["shot-contract/{shotId}", "shot-still/{shotId}/{n}", "take/{shotId}/{n}"] },
  { stage: "cut", gate: "cut_lock", subject: "production", binds: ["edit-decision"] },
  { stage: "package", gate: "package", subject: "production", binds: ["delivery-manifest", "master/{deliverable}", "master-spec/{deliverable}", "master-spec/{deliverable}#revision", "deliverables", "edit-decision", "finished-cut", "program-mix", "captions", "script"] },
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

/** The pointers each inherited projection reads (C1 L5). constraints#picture is the timebase's aspect, resolution and fps. */
const PROJECTION_POINTERS: Readonly<Record<string, readonly string[]>> = {
  "direction-book#shot-defaults": ["/shotDefaults"],
  "constraints#picture": ["/timebase/aspect", "/timebase/resolution", "/timebase/fps"],
  "constraints#prohibitions": ["/prohibitions"],
};

/** The pointers a compiled shot contract inherits, by document (C1 L5, decision basis 02 section 7.3). */
const SHOT_CONTRACT_INHERITS: Readonly<Record<string, readonly string[]>> = {
  "direction-book": ["/shotDefaults"],
  constraints: ["/timebase/aspect", "/timebase/resolution", "/timebase/fps", "/prohibitions"],
};

/** Finishing renders: each derives the edit decision under cut lock, so a master is built from a locked cut. */
const FINISHING_RENDER_TYPES = ["master"];

/**
 * The produce gates of each unit kind (the studio unit table, STUDIO_UNIT_GATES). Every unit kind of 03 section 1.2 except
 * passage and bridge has an evidence node for each gate listed here.
 */
const STUDIO_UNIT_GATES: Readonly<Record<string, readonly string[]>> = {
  shot: ["still", "technical", "review"],
  audio: ["technical", "review"],
  cut: ["cut_lock", "assembly"],
  deliver: ["package"],
};

/** The shot contract inherits exactly the C1 L5 pointers, through projections, and no whole document it does not name. */
function shotContractInheritanceFailures(graph: Graph): Failure[] {
  const field = "/artifactTypes/shot-contract/inputs";
  const failures: Failure[] = [];
  const pointers = new Map<string, string[]>();
  for (const input of graph.artifactTypes["shot-contract"]?.inputs ?? []) {
    const type = parseSelector(input.selector)?.type ?? "";
    if (!Object.hasOwn(PROJECTION_POINTERS, input.selector)) {
      if (Object.hasOwn(SHOT_CONTRACT_INHERITS, type)) failures.push({ field, reason: `${input.selector} is not an inherited projection (C1 L5)` });
      continue;
    }
    pointers.set(type, [...(pointers.get(type) ?? []), ...(PROJECTION_POINTERS[input.selector] ?? [])]);
  }
  for (const [type, expected] of Object.entries(SHOT_CONTRACT_INHERITS)) {
    const actual = [...(pointers.get(type) ?? [])].sort();
    const wanted = [...expected].sort();
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) failures.push({ field, reason: `${type} pointers ${JSON.stringify(actual)}, C1 L5 says ${JSON.stringify(wanted)}` });
  }
  return failures;
}

/** Lock first: a finishing render derives edit-decision@locked, never the unlocked decision. */
function finishingLockFailures(graph: Graph): Failure[] {
  return FINISHING_RENDER_TYPES.flatMap((name) => {
    const node = graph.artifactTypes[name];
    if (node === undefined) return [{ field: `/artifactTypes/${name}`, reason: `finishing render ${name} is not an artifact type` }];
    return node.inputs.some((input) => input.selector === "edit-decision@locked") ? [] : [{ field: `/artifactTypes/${name}/inputs`, reason: `${name} does not derive edit-decision@locked` }];
  });
}

/**
 * Every qualified selector names a type its qualifier resolves. Each resolving record names a unit kind whose evidence
 * nodes carry its gates, and no resolving gate binds the qualified selector it resolves.
 */
function qualifierFailures(graph: Graph): Failure[] {
  const failures: Failure[] = [];
  const sites: { selector: string; field: string }[] = [];
  for (const [name, node] of Object.entries(graph.artifactTypes)) {
    node.inputs.forEach((input, j) => sites.push({ selector: input.selector, field: `/artifactTypes/${name}/inputs/${j}` }));
  }
  graph.evidence.forEach((evidence, i) => evidence.inputs.forEach((input, j) => sites.push({ selector: input.selector, field: `/evidence/${i}/inputs/${j}` })));
  graph.decisions.forEach((decision, i) => {
    decision.inputs.forEach((input, j) => sites.push({ selector: input.selector, field: `/decisions/${i}/inputs/${j}` }));
    decision.voidedBy.forEach((selector, k) => sites.push({ selector, field: `/decisions/${i}/voidedBy/${k}` }));
  });
  for (const { selector, field } of sites) {
    const parsed = parseSelector(selector);
    if (parsed?.qualifier === undefined) continue;
    const resolvers = graph.qualifiers[parsed.qualifier]?.resolvedBy ?? [];
    if (!resolvers.some((entry) => entry.artifactType === parsed.type)) {
      failures.push({ field, reason: `${selector} has no resolvedBy entry for ${parsed.type} under @${parsed.qualifier}` });
    }
  }
  for (const [qualifier, node] of Object.entries(graph.qualifiers)) {
    node.resolvedBy.forEach((entry, k) => {
      const field = `/qualifiers/${qualifier}/resolvedBy/${k}`;
      if (graph.artifactTypes[entry.artifactType] === undefined) failures.push({ field: `${field}/artifactType`, reason: `${entry.artifactType} is not an artifact type` });
      for (const gate of entry.gates) {
        if (!graph.evidence.some((evidence) => evidence.unitKind === entry.unitKind && evidence.gate === gate)) {
          failures.push({ field, reason: `no ${entry.unitKind} evidence node for gate ${gate}` });
        }
      }
      graph.evidence.forEach((evidence, i) => {
        if (evidence.unitKind !== entry.unitKind || !entry.gates.includes(evidence.gate)) return;
        evidence.inputs.forEach((input, j) => {
          const parsed = parseSelector(input.selector);
          if (parsed?.type === entry.artifactType && parsed.qualifier === qualifier) {
            failures.push({ field: `/evidence/${i}/inputs/${j}`, reason: `${evidence.gate} resolves @${qualifier} and binds it` });
          }
        });
      });
    });
  }
  return failures;
}

/** The accepted bridge take: its type takes the accepted take at each end, and every bridge node binds it first. */
function bridgeFailures(graph: Graph): Failure[] {
  const bridgeTake = graph.artifactTypes["bridge-take"];
  if (bridgeTake === undefined) return [{ field: "/artifactTypes/bridge-take", reason: "the accepted bridge take has no artifact type" }];
  const failures: Failure[] = [];
  for (const end of ["from", "to"]) {
    const selector = `take/{${end}}@accepted`;
    if (!bridgeTake.inputs.some((input) => input.selector === selector)) failures.push({ field: "/artifactTypes/bridge-take/inputs", reason: `bridge-take does not take ${selector}` });
  }
  graph.evidence.forEach((evidence, i) => {
    if (evidence.unitKind !== "bridge") return;
    const first = evidence.inputs.find((input) => input.edge === "binds");
    if (first?.selector !== "bridge-take/{from}~{to}/{n}") failures.push({ field: `/evidence/${i}/inputs`, reason: `${evidence.instrument} does not bind bridge-take first` });
  });
  return failures;
}

/** Every produce gate of STUDIO_UNIT_GATES has an evidence node on its unit kind. */
function unitGateFailures(graph: Graph): Failure[] {
  return Object.entries(STUDIO_UNIT_GATES).flatMap(([unitKind, gates]) =>
    gates
      .filter((gate) => !graph.evidence.some((evidence) => evidence.unitKind === unitKind && evidence.gate === gate))
      .map((gate) => ({ field: "/evidence", reason: `${unitKind} unit has no evidence node for gate ${gate}` })),
  );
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
          if (key === "script#line" || key === "voice-direction#line") {
            if (!/^(?:\{[A-Za-z]+\}|[A-Za-z0-9][A-Za-z0-9._-]*)$/.test(parsed.args)) failures.push({ field, reason: `${key} takes a line id` });
          } else {
            const inner = parseSelector(parsed.args);
            if (inner === undefined || !types.has(inner.type)) failures.push({ field, reason: `${key} takes an artifact selector` });
          }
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
  failures.push(...shotContractInheritanceFailures(graph), ...finishingLockFailures(graph), ...qualifierFailures(graph), ...bridgeFailures(graph), ...unitGateFailures(graph));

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
// The file at contracts/studio-dependency-graph.json is the engine's base graph. Its instrument evidence comes from a pack, so the rules
// that span items (every gate has an evidence node) hold only for the base joined to the house pack's evidence, and the mirror judges that.
const BASE_GRAPH = readJson("contracts/studio-dependency-graph.json");
runFixtureDirectory(SCHEMA, { mirror: (value, target) => graphMirror(isDeepStrictEqual(value, BASE_GRAPH) ? composedHouseGraph() : value, target) });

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
      ["series-state", "series-state | series-state/{episodeNumber}", "C", "production,series", "studio/documents/series-state"],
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
      ["recording-plan", "recording-plan", "C", "production", "studio/documents/recording-plan"],
      ["audio-relation", "audio-relation/{from}~{to}", "W", "production", "studio/documents/audio-relation"],
      ["recording", "recording/{recordingId}/{n}", "P", "production", null],
      ["recording-set", "recording-set", "D", "production", "studio/documents/recording-set"],
      ["transcript", "transcript/{recordingId}/{n}", "D", "production", "studio/documents/transcript"],
      ["bridge-frame", "bridge-frame/{from}~{to}/{edge}", "D", "production", null],
      ["production-plan", "production-plan", "D", "production", "production-plan"],
      ["board-study", "board-study/{shotId}", "P", "production", null],
      ["board", "board", "D", "production", null],
      ["scratch-narration", "scratch-narration/{lineId}", "P", "production", null],
      ["temp-score", "temp-score", "P", "production", null],
      ["animatic", "animatic", "D", "production", null],
      ["source", "source/{id}", "P", "production", null],
      ["shot-still", "shot-still/{shotId}/{n}", "P", "production", null],
      ["take", "take/{shotId}/{n}", "P", "production", null],
      ["bridge-take", "bridge-take/{from}~{to}/{n}", "P", "production", null],
      ["voice-take", "voice-take/{cueId}/{n}", "P", "production", null],
      ["score-take", "score-take/{n}", "P", "production", null],
      ["sound", "sound/{id}/{n}", "P", "production", null],
      ["takes-reel", "reel/takes", "D", "production", null],
      ["voice-reel", "reel/voice", "D", "production", null],
      ["score-reel", "reel/score", "D", "production", null],
      ["sound-reel", "reel/sound", "D", "production", null],
      ["cut-proxy", "cut-proxy", "D", "production", null],
      ["program-mix", "program-mix", "D", "production", null],
      ["finished-cut", "finished-cut", "D", "production", null],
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
      ["destinations", "destinations", "P", "production", "studio/documents/destinations"],
      ["brand", "brand", "C", "client", "studio/documents/brand"],
      ["product", "product/{productId}", "C", "client,campaign,production", "studio/documents/product"],
      ["ident", "ident/{identId}", "C", "client,campaign", "studio/documents/ident"],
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

  test("editorial artifacts and checks bind the cut and finished media", () => {
    const graph = loadGraph();
    const selectors = (type: string) => graph.artifactTypes[type]?.inputs.map((input) => [input.selector, input.edge]);
    expect(selectors("program-mix")).toStrictEqual([["edit-decision@locked", "derives"], ["mix", "derives"]]);
    expect(selectors("finished-cut")).toStrictEqual([
      ["edit-decision@locked", "derives"], ["picture-treatment", "derives"], ["titles", "derives"], ["program-mix", "derives"],
    ]);
    expect(selectors("picture-treatment")).toStrictEqual([["direction-book", "derives"]]);
    expect(selectors("mix")).toStrictEqual([["edit-decision@locked", "derives"], ["sound-edit", "derives"]]);
    expect(selectors("titles")).toStrictEqual([["edit-decision@locked", "derives"], ["brief", "derives"], ["cast", "derives"]]);
    expect(selectors("captions")).toStrictEqual([["sound-edit", "derives"], ["script", "derives"], ["edit-decision@locked", "derives"], ["transcript", "derives"]]);

    const evidence = (instrument: string) => {
      const node = graph.evidence.find((entry) => entry.instrument === instrument);
      check(node !== undefined, `no ${instrument} evidence`);
      return { station: node.station, gate: node.gate, inputs: node.inputs.map((input) => [input.selector, input.edge]) };
    };
    expect(evidence("inspect-cut-windows")).toStrictEqual({
      station: "continuity", gate: "cut_lock", inputs: [["cut-proxy", "binds"], ["timeline", "binds"]],
    });
    expect(evidence("audio-cohesion-rendered-mix")).toStrictEqual({
      station: "mix", gate: "assembly", inputs: [["program-mix", "binds"], ["sound-edit", "binds"]],
    });
    expect(evidence("loudness-measured").inputs).toStrictEqual([["program-mix", "binds"], ["mix", "binds"]]);
    expect(evidence("text-integrity-titled-windows").inputs).toStrictEqual([["titles", "binds"], ["finished-cut", "binds"]]);
    expect(evidence("conformance-to-locked-edit").inputs).toStrictEqual([["finished-cut", "binds"], ["edit-decision", "binds"]]);
    expect(evidence("caption-timing-vs-narration-cues").inputs).toStrictEqual([["captions", "binds"], ["sound-edit", "binds"], ["timeline", "binds"]]);
    expect(evidence("archive-matches-request").inputs).toStrictEqual([["finished-cut", "binds"]]);
    expect(graph.evidence.some((entry) => entry.instrument === "final-evaluation-report")).toBe(false);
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

  test("evidence must say when it decides", () => {
    const missing = mutated((graph) => {
      const node = graph.evidence[0];
      check(node !== undefined, "no evidence");
      Reflect.deleteProperty(node, "decides");
    });
    expectRejected(schemaId, missing, { instancePath: "/evidence/0", keyword: "required" });

    const unknown = mutated((graph) => {
      const node = graph.evidence[0];
      check(node !== undefined, "no evidence");
      node.decides = "always";
    });
    expectRejected(schemaId, unknown, { instancePath: "/evidence/0/decides", keyword: "enum" });
  });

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

  test("a requiredFor form outside the four production forms is rejected", () => {
    const index = evidenceIndex("claim-integrity");
    const graph = mutated((g) => {
      const node = g.evidence[index];
      check(node !== undefined, "no claim-integrity node");
      node.requiredFor = ["podcast-series"];
    });
    expectRejected(schemaId, graph, { instancePath: `/evidence/${index}/requiredFor/0`, keyword: "enum" });
  });

  test("an empty requiredFor list is rejected", () => {
    const index = evidenceIndex("claim-integrity");
    const graph = mutated((g) => {
      const node = g.evidence[index];
      check(node !== undefined, "no claim-integrity node");
      node.requiredFor = [];
    });
    expectRejected(schemaId, graph, { instancePath: `/evidence/${index}/requiredFor`, keyword: "minItems" });
  });

  test("the committed graph validates against the schema, requiredFor included", () => {
    expect(validatorFor(schemaId)(loadGraph())).toBe(true);
  });

  test("the bound-layer projection has the binding source and rejects an unknown source", () => {
    expect(loadGraph().projections["production-plan#shared-layers"]).toEqual({
      source: "binding", args: "none",
      description: "The placement and normalized effective shared content used by the inheritance check.",
    });
    const graph = mutated((g) => {
      const projection = g.projections["production-plan#shared-layers"];
      check(projection !== undefined, "no shared layers projection");
      projection.source = "external";
    });
    expectRejected(schemaId, graph, { instancePath: "/projections/production-plan#shared-layers/source", keyword: "enum" });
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
      g.qualifiers["final"] = { description: "not a qualifier", resolvedBy: [] };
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
  test("line projections reject an argument that is not a line id", () => {
    for (const [index, type] of [[0, "script"], [1, "voice-direction"]] as const) {
      const graph = mutated((g) => {
        const input = g.artifactTypes["scratch-narration"]?.inputs[index];
        check(input !== undefined, "no narration line input");
        input.selector = `${type}#line(shot-contract/SH01)`;
      });
      expectFailureAt(graph, `/artifactTypes/scratch-narration/inputs/${index}`);
    }
  });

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

describe("the C3 and C4 graph rules, each rejected on a mutated copy of the committed graph", () => {
  const schemaId = schemaIdOf(SCHEMA);

  test("a shot contract that takes a whole constraints document is rejected, since it inherits pointers only", () => {
    const graph = mutated((g) => {
      const inputs = g.artifactTypes["shot-contract"]?.inputs;
      check(inputs !== undefined, "no shot-contract inputs");
      inputs.splice(inputs.findIndex((input) => input.selector === "constraints#prohibitions"), 1, { selector: "constraints", edge: "derives" });
    });
    expectFailureAt(graph, "/artifactTypes/shot-contract/inputs");
  });

  test("a shot contract that omits an inherited pointer is rejected", () => {
    const graph = mutated((g) => {
      const shotContract = g.artifactTypes["shot-contract"];
      check(shotContract !== undefined, "no shot contract");
      shotContract.inputs = shotContract.inputs.filter((input) => input.selector !== "constraints#prohibitions");
    });
    expectFailureAt(graph, "/artifactTypes/shot-contract/inputs");
  });

  test("a finishing render that derives the unlocked edit decision is rejected (lock first)", () => {
    const graph = mutated((g) => {
      const master = g.artifactTypes["master"];
      check(master !== undefined, "no master");
      master.inputs = master.inputs.map((input) => (input.selector === "edit-decision@locked" ? { selector: "edit-decision", edge: input.edge } : input));
    });
    expectFailureAt(graph, "/artifactTypes/master/inputs");
  });

  test("a qualified selector whose type has no resolving record under its qualifier is rejected at the selector", () => {
    const graph = mutated((g) => {
      const accepted = g.qualifiers["accepted"];
      check(accepted !== undefined, "no accepted qualifier");
      accepted.resolvedBy = [];
    });
    expectFailureAt(graph, "/artifactTypes/timeline/inputs/0");
  });

  test("a resolving record on a unit kind with no such gate is rejected at the record", () => {
    const graph = mutated((g) => {
      const entry = g.qualifiers["approved"]?.resolvedBy[0];
      check(entry !== undefined, "no approved record");
      entry.unitKind = "audio";
    });
    expectFailureAt(graph, "/qualifiers/approved/resolvedBy/0");
  });

  test("a resolving gate that binds its own qualified selector is rejected at the binding", () => {
    const index = evidenceIndex("still-decision");
    const graph = mutated((g) => {
      g.evidence[index]?.inputs.push({ selector: "shot-still/{shotId}@approved", edge: "binds" });
    });
    expectFailureAt(graph, `/evidence/${index}/inputs/${loadGraph().evidence[index]?.inputs.length ?? 0}`);
  });

  test("the accepted bridge take needs the accepted take at both ends", () => {
    const graph = mutated((g) => {
      const bridgeTake = g.artifactTypes["bridge-take"];
      check(bridgeTake !== undefined, "no bridge-take");
      bridgeTake.inputs = bridgeTake.inputs.filter((input) => input.selector !== "take/{to}@accepted");
    });
    expectFailureAt(graph, "/artifactTypes/bridge-take/inputs");
  });

  test("a bridge node that does not bind the bridge take first is rejected", () => {
    const index = evidenceIndex("bridge-continuity-composite");
    const graph = mutated((g) => {
      g.evidence[index]?.inputs.shift();
    });
    expectFailureAt(graph, `/evidence/${index}/inputs`);
  });

  test("a produce unit gate with no evidence node is rejected", () => {
    const graph = mutated((g) => {
      g.evidence = g.evidence.filter((evidence) => evidence.instrument !== "audio-review");
    });
    expectFailureAt(graph, "/evidence");
  });

  test("the escalation decision that drops the still it was made on is rejected at its inputs", () => {
    const index = decisionIndex("escalation");
    const graph = mutated((g) => {
      const decision = g.decisions[index];
      check(decision !== undefined, "no escalation decision");
      decision.inputs = decision.inputs.filter((input) => input.selector !== "shot-still/{shotId}/{n}");
    });
    expectFailureAt(graph, `/decisions/${index}/inputs`);
  });

  test("a bridge unit keyed by a single id is rejected by the schema: the unit is the transition", () => {
    const index = evidenceIndex("bridge-continuity-composite");
    const graph = mutated((g) => {
      const node = g.evidence[index];
      check(node !== undefined, "no bridge node");
      node.unit = "bridge/{id}";
    });
    expectRejected(schemaId, graph, { instancePath: `/evidence/${index}/unit`, keyword: "pattern" });
  });

  test("a qualifier without resolvedBy is rejected by the schema", () => {
    const graph = mutated((g) => {
      const locked = g.qualifiers["locked"];
      check(locked !== undefined, "no locked qualifier");
      Reflect.deleteProperty(locked, "resolvedBy");
    });
    expectRejected(schemaId, graph, { instancePath: "/qualifiers/locked", keyword: "required" });
  });
});

describe("the committed C3 and C4 graph", () => {
  test("the shot contract derives the two projections and the prohibitions, and no whole document", () => {
    const inputs = loadGraph().artifactTypes["shot-contract"]?.inputs.map((input) => input.selector) ?? [];
    expect(inputs).toStrictEqual(["direction-book#shot-defaults", "constraints#picture", "constraints#prohibitions"]);
  });

  test("the audio review gate judges the audio medium with agent authority, on the audio unit", () => {
    const node = loadGraph().evidence[evidenceIndex("audio-review")];
    check(node !== undefined, "audio-review is missing");
    expect({ unitKind: node.unitKind, unit: node.unit, gate: node.gate, authority: node.authority, media: node.media }).toStrictEqual({
      unitKind: "audio",
      unit: "audio",
      gate: "review",
      authority: "agent",
      media: ["audio"],
    });
  });

  test("the existing still decision binding remains valid while an unknown stage is rejected", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA) + "#/properties/decisions/items");
    const existing: DecisionNode = {
      stage: "still", gate: "still", subject: "shot",
      inputs: [
        { selector: "shot-still/{shotId}/{n}", edge: "binds" },
        { selector: "shot-contract/{shotId}", edge: "binds" },
        { selector: "canon#refs(shot-contract/{shotId})", edge: "binds" },
      ],
      voidedBy: ["shot-still/{shotId}/{n}", "shot-contract/{shotId}", "canon#refs(shot-contract/{shotId})"],
    };
    expect(loadGraph().decisions.find((decision) => decision.stage === "still")).toStrictEqual(existing);
    expect(validate(existing)).toBe(true);
    expect(validate({ ...existing, stage: "takes" })).toBe(false);
    const invalid = mutated((graph) => {
      const decision = graph.decisions.find((entry) => entry.stage === "take");
      check(decision !== undefined, "take decision is missing");
      decision.stage = "takes";
    });
    expect(validatorFor(schemaIdOf(SCHEMA))(invalid)).toBe(false);
    expect(graphMirror(invalid, undefined).valid).toBe(false);
  });

  test("production reels, line bindings and audio checks stay on their owning stage", () => {
    const graph = loadGraph();
    for (const [type, source] of [["takes-reel", "take"], ["voice-reel", "voice-take"], ["score-reel", "score-take"], ["sound-reel", "sound"]] as const) {
      expect(graph.artifactTypes[type]?.inputs).toStrictEqual([
        { selector: source, edge: "derives" },
        { selector: "production-plan", edge: "derives" },
      ]);
    }
    expect(graph.artifactTypes["voice-take"]?.inputs).toStrictEqual([
      { selector: "script#line({cueId})", edge: "generated_from" },
      { selector: "voice-direction#line({cueId})", edge: "generated_from" },
      { selector: "cast", edge: "generated_from" },
    ]);
    const inputs = (instrument: string) => graph.evidence.find((node) => node.instrument === instrument);
    // The voice check requires a take of each narration line the compiled plan voices and measures each take against its line's words, and requires the recordings the recording plan lists, so it binds those lines (production-plan#voice-lines, not the whole plan, so a shot added does not stale an audio pass) and the recording plan beside the takes and the recordings.
    expect(inputs("audio-duration-transcript-continuity")?.inputs).toStrictEqual([
      { selector: "voice-take", edge: "binds" }, { selector: "recording", edge: "binds" },
      { selector: "production-plan#voice-lines", edge: "binds" }, { selector: "recording-plan", edge: "binds" },
    ]);
    expect(inputs("audio-review")?.inputs).toStrictEqual([{ selector: "voice-take", edge: "binds" }, { selector: "recording", edge: "binds" }, { selector: "rubric", edge: "binds" }]);
    for (const [instrument, station, medium, bound] of [
      ["score-duration-continuity", "score", "audio", ["score-take"]],
      ["sound-duration-continuity", "sound", "audio", ["sound"]],
      ["voice-continuity", "voice", "document", ["voice-take", "cast"]],
    ] as const) {
      const node = inputs(instrument);
      expect(node).toMatchObject({
        station, unitKind: "audio", unit: "audio", gate: "technical", authority: "instrument",
        decides: "when_armed", media: [medium], inputs: bound.map((selector) => ({ selector, edge: "binds" })),
      });
    }
    expect(graph.decisions.find((decision) => decision.stage === "take")?.voidedBy)
      .toStrictEqual(["take/{shotId}/{n}", "shot-contract/{shotId}"]);
  });

  test("the escalation decision is voided by the two attempt selectors, its still and its take", () => {
    const voidedBy = loadGraph().decisions[decisionIndex("escalation")]?.voidedBy ?? [];
    expect([...voidedBy].sort()).toStrictEqual(["shot-still/{shotId}/{n}", "take/{shotId}/{n}"]);
  });

  test("the bridge unit is keyed by its transition, and both bridge nodes bind the bridge take first", () => {
    const bridges = loadGraph().evidence.filter((evidence) => evidence.unitKind === "bridge");
    expect(bridges.map((node) => node.unit)).toStrictEqual(["bridge/{from}~{to}", "bridge/{from}~{to}"]);
    expect(bridges.map((node) => node.inputs.find((input) => input.edge === "binds")?.selector)).toStrictEqual([
      "bridge-take/{from}~{to}/{n}",
      "bridge-take/{from}~{to}/{n}",
    ]);
  });
});

describe("audio and passage graph contracts", () => {
  test("medium restrictions are optional, nonempty, unique and closed", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA) + "#/properties/evidence/items");
    const node = structuredClone(loadGraph().evidence[0]!);
    expect(validate(node)).toBe(true);
    delete node.requiredForMedium;
    expect(validate(node)).toBe(true);
    const restricted = structuredClone(loadGraph().evidence.find((item) => item.instrument === "board-index")!);
    restricted.requiredForMedium = ["picture"];
    expect(validate(restricted)).toBe(true);
    node.requiredForMedium = [];
    expect(validate(node)).toBe(false);
    node.requiredForMedium = ["picture", "picture"];
    expect(validate(node)).toBe(false);
    node.requiredForMedium = ["other"];
    expect(validate(node)).toBe(false);
  });

  test("the audio check and frame checks carry their exact medium and decision markings", () => {
    const graph = loadGraph();
    const audio = graph.evidence.find((node) => node.instrument === "audio-plan-preflight");
    expect(audio?.requiredForMedium).toEqual(["audio"]);
    expect(audio?.decides).toBe("required");
    const frames = graph.evidence.filter((node) => node.instrument === "technique-starts-on-still");
    // The passage unit has no node of its own for this check: each segment is a shot unit, frame-matched at its own take.
    expect(frames.map((node) => [node.station, node.unitKind, node.decides, node.requiredForMedium])).toEqual([
      ["takes", "shot", "when_armed", ["picture"]],
    ]);
    expect(graph.evidence.find((node) => node.instrument === "passage-join-instruments")?.decides).toBe("required");
    expect(graph.evidence.find((node) => node.instrument === "bridge-continuity-composite")?.decides).toBe("required");
  });
});

describe("PG0: applicability (L84) and series inputs (L95) in the committed graph", () => {
  test("commercial and episodic checks name their applicable forms", () => {
    const required = loadGraph()
      .evidence.filter((node) => node.requiredFor !== undefined)
      .map((node) => ({ instrument: node.instrument, requiredFor: node.requiredFor }));
    expect(required).toStrictEqual([
      { instrument: "claim-integrity", requiredFor: ["commercial"] },
      { instrument: "series-inheritance-digest", requiredFor: ["episodic"] },
      { instrument: "intro-conformance", requiredFor: ["episodic"] },
      { instrument: "intro-cut-conformance", requiredFor: ["episodic"] },
    ]);
  });

  test("series-inheritance-digest binds production-plan, series-state, series:series-state and series:series-state/{episodeNumber}, in that order", () => {
    const node = loadGraph().evidence.find((candidate) => candidate.instrument === "series-inheritance-digest");
    check(node !== undefined, "series-inheritance-digest is missing");
    expect(node.inputs).toStrictEqual([
      { selector: "production-plan", edge: "binds" },
      { selector: "series-state", edge: "binds" },
      { selector: "series:series-state", edge: "binds" },
      { selector: "series:series-state/{episodeNumber}", edge: "binds" },
    ]);
  });

  test("series-state's idPatterns are series-state and series-state/{episodeNumber}", () => {
    expect(loadGraph().artifactTypes["series-state"]?.idPatterns).toStrictEqual(["series-state", "series-state/{episodeNumber}"]);
  });
});

describe("evidence decision policy", () => {
  test("every evidence node has its specified decision policy", () => {
    const whenArmed: Record<string, true> = {
      "source-capture-citation-assessment": true, "still-forbidden-text": true, "still-plate-state": true, "shot-inspection": true,
      "audio-review": true, "inspect-cut-windows": true, "text-integrity-titled-windows": true, "final-evaluation-report": true,
      "join-review-agent": true, "identity-garment-continuity": true,
      "score-duration-continuity": true, "sound-duration-continuity": true, "voice-continuity": true,
      "shared-inheritance-digest": true, "intro-conformance": true, "intro-cut-conformance": true,
      "join-sound-timing": true, "technique-starts-on-still": true,
    };
    for (const node of loadGraph().evidence) {
      expect(node.decides).toBe(node.instrument === "shot-semantic-review" ? "never" : whenArmed[node.instrument] ? "when_armed" : "required");
    }
  });

  test("identity continuity binds the unlocked cut, timeline and cast at cut lock", () => {
    const nodes = loadGraph().evidence.filter((node) => node.instrument === "identity-garment-continuity");
    expect(nodes).toStrictEqual([{
      station: "continuity",
      unitKind: "cut",
      unit: "cut",
      gate: "cut_lock",
      instrument: "identity-garment-continuity",
      authority: "agent",
      decides: "when_armed",
      requiredForMedium: ["picture"],
      media: ["cel_animation", "photoreal"],
      inputs: [
        { selector: "cut-proxy", edge: "binds" },
        { selector: "timeline", edge: "binds" },
        { selector: "cast", edge: "binds" },
      ],
    }]);
  });
});
