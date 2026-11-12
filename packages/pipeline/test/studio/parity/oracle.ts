/**
 * The declared-input oracle for the studio dependency graph (Phase C1, slice S9).
 *
 * Independence: this file has no imports. It does not import graph.ts, dependency-graph.ts, contract.ts or
 * plan-compile.ts, and it reads no engine output. Its inputs are the parsed contents of
 * contracts/studio-dependency-graph.json and contracts/studio/plan-compile-map.json (the parity harness reads both from
 * disk) and the fixture state a parity run supplies. This module only interprets those inputs.
 *
 * One rule is in neither JSON file: the pointers a compiled shot contract inherits (DISPATCH section 4, L5). The oracle
 * keeps that table itself. The parity run checks it against the engine, so a wrong entry surfaces as a disagreement row.
 *
 * Declared sets are pointer prefixes. An entry {artifact, pointer} declares every leaf of that artifact at or under the
 * pointer; an empty pointer declares the whole artifact. A media artifact declares its digest at "/digest".
 */

export type GraphInput = { readonly selector: string; readonly edge: string };

export type OracleEvidence = {
  readonly unitKind: string;
  readonly gate: string;
  readonly instrument: string;
  readonly authority: string;
  readonly media: readonly string[];
  readonly inputs: readonly GraphInput[];
};

export type OracleGraph = {
  readonly artifactTypes: Readonly<Record<string, { readonly idPatterns: readonly string[]; readonly form: string; readonly inputs: readonly GraphInput[] }>>;
  readonly evidence: readonly OracleEvidence[];
  readonly projections: Readonly<Record<string, { readonly source: string }>>;
};

export type OracleCompileMap = {
  readonly fields: readonly { readonly from: readonly { readonly document: string }[] }[];
};

/** One artifact of the state. `content` is null for media. */
export type OracleArtifact = { readonly artifactId: string; readonly type: string; readonly content: unknown };

export type OracleInput = {
  readonly graph: OracleGraph;
  readonly compileMap: OracleCompileMap;
  readonly artifacts: readonly OracleArtifact[];
  readonly policy: unknown;
  readonly release: unknown;
};

export type Entry = { readonly artifact: string; readonly pointer: string };
export type DeclaredSelector = { readonly name: string; readonly entries: readonly Entry[] };
export type Declaration = { readonly selectors: readonly DeclaredSelector[] };

/** DISPATCH section 4, L5: the pointers a compiled shot contract inherits. Not present in the graph or the compile map. */
export const SHOT_CONTRACT_INHERITS_L5: Readonly<Record<string, readonly string[]>> = {
  "direction-book": ["/shotDefaults"],
  constraints: ["/timebase/aspect", "/timebase/resolution", "/timebase/fps", "/prohibitions"],
};

/** The picture format of constraints#picture: aspect, resolution and fps (graph projection description). */
export const PICTURE_FORMAT_POINTERS: readonly string[] = ["/timebase/aspect", "/timebase/resolution", "/timebase/fps"];

/** Every gate record's own slots (DISPATCH section 4, correction 4 and L3). Identity is declared because the lookup reads it. The implementation and control slots are release slots (L19), declared by declareRelease. */
const POLICY_SLOTS: readonly { readonly name: string; readonly pointers: readonly string[] }[] = [
  { name: "policy:identity", pointers: ["/station", "/unitKind", "/gate"] },
  { name: "policy:rubric", pointers: ["/rubricDigest"] },
  { name: "policy:config", pointers: ["/configDigest"] },
];

const PLACEHOLDER = /\{([A-Za-z]+)\}/g;
const SELECTOR_FORM = /^([^@#]+)(?:@[a-z]+)?(?:#([a-z-]*)(?:\((.*)\))?)?$/;

/** The document types the compile reads: every `from.document` in the compile map. */
export function compiledDocumentTypes(map: OracleCompileMap): Set<string> {
  const types = new Set<string>();
  for (const row of map.fields) for (const from of row.from) types.add(from.document);
  return types;
}

/** The artifact name the release slots' entries use. The release is not a document of the state. */
const RELEASE_ARTIFACT = "release";

/** The declaration of one (unit kind, gate) binding: its evidence nodes' binds inputs, its release slots and the gate record's own slots. */
export function declareGate(input: OracleInput, unitKind: string, gate: string): Declaration {
  const compiled = compiledDocumentTypes(input.compileMap);
  const found = new Map<string, Entry[]>();
  const add = (selector: DeclaredSelector | null): void => {
    if (selector === null) return;
    found.set(selector.name, [...(found.get(selector.name) ?? []), ...selector.entries]);
  };
  const judging: OracleEvidence[] = [];
  for (const node of input.graph.evidence) {
    if (node.unitKind !== unitKind || node.gate !== gate) continue;
    for (const edge of node.inputs) {
      if (edge.edge === "binds") add(declareSelector(input, edge.selector, {}, false, compiled));
    }
    if (node.authority !== "human") judging.push(node);
  }
  for (const selector of declareRelease(input, judging)) add(selector);
  const indexes = arrayOf(field(input.policy, "gates")).flatMap((record, index) =>
    field(record, "unitKind") === unitKind && field(record, "gate") === gate ? [index] : [],
  );
  for (const index of indexes) {
    for (const slot of POLICY_SLOTS) {
      add({ name: slot.name, entries: slot.pointers.map((pointer) => ({ artifact: "policy", pointer: `/gates/${index}${pointer}` })) });
    }
  }
  return { selectors: [...found].map(([name, entries]) => ({ name, entries })) };
}

/**
 * The release slots of one gate (DISPATCH section 4, L19, L21), declared from the graph's non-human evidence nodes and
 * the release value. Implementation: each instrument those nodes name. Controls: each medium a node judges that the
 * release holds a digest for. A release leaf the gate does not judge is declared by neither selector.
 */
function declareRelease(input: OracleInput, judging: readonly OracleEvidence[]): DeclaredSelector[] {
  const instruments = field(input.release, "instruments");
  const implementation: Entry[] = [];
  const controls: Entry[] = [];
  const seenInstrument = new Set<string>();
  const seenControl = new Set<string>();
  for (const node of judging) {
    const entry = field(instruments, node.instrument);
    if (entry === undefined) continue;
    if (!seenInstrument.has(node.instrument)) {
      seenInstrument.add(node.instrument);
      implementation.push({ artifact: RELEASE_ARTIFACT, pointer: `/instruments/${node.instrument}/implementationDigest` });
    }
    for (const medium of node.media) {
      const key = `${node.instrument}/${medium}`;
      if (seenControl.has(key) || typeof field(field(entry, "controls"), medium) !== "string") continue;
      seenControl.add(key);
      controls.push({ artifact: RELEASE_ARTIFACT, pointer: `/instruments/${node.instrument}/controls/${medium}` });
    }
  }
  const selectors: DeclaredSelector[] = [];
  if (implementation.length > 0) selectors.push({ name: "release:implementation", entries: implementation });
  if (controls.length > 0) selectors.push({ name: "release:controls", entries: controls });
  return selectors;
}

/** The declaration of one artifact's input digest: the inputs its graph type names, with the id's placeholders bound. */
export function declareArtifact(input: OracleInput, artifactId: string): Declaration {
  const compiled = compiledDocumentTypes(input.compileMap);
  if (artifactId === "production-plan") {
    const planNode = input.graph.artifactTypes["production-plan"];
    if (planNode === undefined) throw new Error("oracle: the graph has no production-plan type");
    const selectors = planNode.inputs.flatMap((edge) => {
      const selector = declareSelector(input, edge.selector, {}, true, compiled);
      return selector === null ? [] : [selector];
    });
    return { selectors };
  }
  const artifact = input.artifacts.find((candidate) => candidate.artifactId === artifactId);
  if (artifact === undefined) return { selectors: [] };
  const node = input.graph.artifactTypes[artifact.type];
  if (node === undefined) throw new Error(`oracle: the graph has no type ${artifact.type}`);
  const params = bindParams(node.idPatterns, artifactId);
  const selectors = node.inputs.flatMap((edge) => {
    const selector = declareSelector(input, edge.selector, params, false, compiled);
    return selector === null ? [] : [selector];
  });
  return { selectors };
}

/** The selector names whose declared entries cover one leaf. Empty when no selector declares it. */
export function selectorsDeclaring(declaration: Declaration, artifact: string, pointer: string): string[] {
  return declaration.selectors
    .filter((selector) => selector.entries.some((entry) => entry.artifact === artifact && covers(entry.pointer, pointer)))
    .map((selector) => selector.name);
}

function covers(declaredPointer: string, leafPointer: string): boolean {
  if (declaredPointer === "") return true;
  return leafPointer === declaredPointer || leafPointer.startsWith(`${declaredPointer}/`);
}

/**
 * One selector's declared entries. `wholeCompiled` is set for the production plan, which copies every compiled
 * document's digest (contractDocuments), so a shot contract is declared whole rather than by its inherited pointers.
 */
function declareSelector(
  input: OracleInput,
  text: string,
  params: Readonly<Record<string, string>>,
  wholeCompiled: boolean,
  compiled: ReadonlySet<string>,
): DeclaredSelector | null {
  const name = text.replace(PLACEHOLDER, (whole: string, bound: string) => params[bound] ?? whole);
  if (text.startsWith("series:")) return { name, entries: [] };
  const match = SELECTOR_FORM.exec(text);
  if (match === null) throw new Error(`oracle cannot read selector "${text}"`);
  const base = match[1] ?? "";
  const hash = match[2];
  const projectionKey = hash === undefined ? base : `${base}#${hash}`;
  const projection = input.graph.projections[projectionKey];
  if (projection !== undefined) {
    // A policy or release slot: declared by declareGate's policy and release rules, never by its projection (L21).
    if (projection.source !== "artifact") return null;
    return { name, entries: projectionEntries(input, projectionKey, match[3], params) };
  }
  if (base === "production-plan") {
    const entries = input.artifacts.filter((artifact) => compiled.has(artifact.type)).map((artifact) => ({ artifact: artifact.artifactId, pointer: "" }));
    return { name, entries };
  }
  const type = base.split("/")[0] ?? base;
  const node = input.graph.artifactTypes[type];
  if (node === undefined) throw new Error(`oracle: selector "${text}" names no artifact type`);
  const docs = input.artifacts.filter((artifact) => artifact.type === type && matchesSelector(base, type, artifact.artifactId, params));
  if (node.form === "media") return { name, entries: docs.map((artifact) => ({ artifact: artifact.artifactId, pointer: "/digest" })) };
  const entries: Entry[] = docs.map((artifact) => ({ artifact: artifact.artifactId, pointer: "" }));
  if (type === "shot-contract" && !wholeCompiled && docs.length > 0) {
    for (const [inheritedType, pointers] of Object.entries(SHOT_CONTRACT_INHERITS_L5)) {
      for (const source of input.artifacts.filter((artifact) => artifact.type === inheritedType)) {
        for (const pointer of pointers) entries.push({ artifact: source.artifactId, pointer });
      }
    }
  }
  return { name, entries };
}

function projectionEntries(input: OracleInput, key: string, args: string | undefined, params: Readonly<Record<string, string>>): Entry[] {
  if (key === "constraints#picture") {
    return input.artifacts.filter((artifact) => artifact.type === "constraints").flatMap((artifact) => PICTURE_FORMAT_POINTERS.map((pointer) => ({ artifact: artifact.artifactId, pointer })));
  }
  if (key === "cast#present" || key === "canon#refs") {
    const shotId = (args ?? "").replace(PLACEHOLDER, (whole: string, bound: string) => params[bound] ?? whole);
    if (shotId.includes("{")) throw new Error(`oracle: ${key}(${args}) names no single shot until its placeholders are bound`);
    const shot = input.artifacts.find((artifact) => artifact.artifactId === shotId && artifact.type === "shot-contract");
    if (shot === undefined) return [];
    if (key === "cast#present") {
      const characters = field(field(shot.content, "performance"), "characters");
      const ids = arrayOf(field(characters, "ids")).filter((item): item is string => typeof item === "string");
      const present = new Set(field(characters, "kind") === "present" ? ids : []);
      const cast = input.artifacts.find((artifact) => artifact.type === "cast");
      if (cast === undefined) return [];
      return arrayOf(field(cast.content, "members")).flatMap((member, index) => {
        const id = field(member, "id");
        return typeof id === "string" && present.has(id) ? [{ artifact: cast.artifactId, pointer: `/members/${index}` }] : [];
      });
    }
    const canon = input.artifacts.find((artifact) => artifact.type === "canon");
    if (canon === undefined) return [];
    const entries = arrayOf(field(canon.content, "entries"));
    const keys = arrayOf(field(shot.content, "canonKeys")).filter((item): item is string => typeof item === "string");
    return keys.flatMap((canonKey) => {
      const index = entries.findIndex((entry) => field(entry, "key") === canonKey);
      return index < 0 ? [] : [{ artifact: canon.artifactId, pointer: `/entries/${index}` }];
    });
  }
  if (key === "voice-direction#cues") {
    throw new Error("oracle: voice-direction#cues is not declared by the C1 oracle; no C1 intent gate reads it");
  }
  throw new Error(`oracle: projection ${key} has no declaration rule`);
}

function matchesSelector(base: string, type: string, artifactId: string, params: Readonly<Record<string, string>>): boolean {
  if (base === type) return true;
  return toRegex(base, params, false).test(artifactId);
}

/** Binds an artifact id's placeholders from the first id pattern that matches it. */
function bindParams(idPatterns: readonly string[], artifactId: string): Record<string, string> {
  for (const pattern of idPatterns) {
    const match = toRegex(pattern, {}, true).exec(artifactId);
    if (match !== null) {
      const groups: Record<string, string> = {};
      for (const [name, value] of Object.entries(match.groups ?? {})) if (value !== undefined) groups[name] = value;
      return groups;
    }
  }
  return {};
}

function toRegex(pattern: string, params: Readonly<Record<string, string>>, capture: boolean): RegExp {
  let out = "";
  let last = 0;
  for (const match of pattern.matchAll(PLACEHOLDER)) {
    const start = match.index ?? 0;
    out += escapeRegExp(pattern.slice(last, start));
    const name = match[1] ?? "";
    const bound = params[name];
    if (bound !== undefined) out += escapeRegExp(bound);
    else out += capture ? `(?<${name}>.+)` : "(.+)";
    last = start + match[0].length;
  }
  out += escapeRegExp(pattern.slice(last));
  return new RegExp(`^${out}$`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
