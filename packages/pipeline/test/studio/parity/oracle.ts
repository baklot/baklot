/**
 * The declared-input oracle for the studio dependency graph (Phase C1 slice S9, extended in Phase C3 and C4).
 *
 * Independence: this file has no imports. It does not import graph.ts, dependency-graph.ts, contract.ts or
 * plan-compile.ts, and it reads no engine output. The harness supplies the composed dependency graph,
 * the plan compile map, the raw shot element contracts and the fixture state. This module only interprets those inputs.
 *
 * The oracle keeps two rules that the contracts do not specify:
 *   - the pointer each projection reads from its source document (PROJECTION_POINTERS). The graph names a projection
 *     and its source, not the pointer. A parity test checks that the inheritance derived from these pointers equals the
 *     engine's SHOT_CONTRACT_INHERITS, so a wrong pointer surfaces as a failed test rather than a silent row.
 *   - the narration projection voice-direction#cues, declared from the documents that drive it (see declareCues).
 *
 * Declared sets are pointer prefixes. An entry {artifact, pointer} declares every leaf of that artifact at or under the
 * pointer; an empty pointer declares the whole artifact. A media artifact declares its digest at "/digest".
 *
 * A qualified selector (`shot-still/{shotId}@approved`, `take@accepted`, `edit-decision@locked`) declares, recursively:
 * the candidate's digest, the candidate artifact's own input declaration, each resolving gate's declaration, and each
 * resolving gate record's `authorities` (always), and its `minimumHumanApprovals` and `humanStage` only when its
 * authorities include human. When a resolving gate has human authority, the selector also declares the owner membership
 * the review reads (role, scope, scopeId and revocation: the account or production the owner is granted over). A gate's
 * own binding reads none of this, so a plain gate declares no owner membership. A human decision's currency is its four
 * digests (artifactDigest, inputDigest, rubricDigest, configDigest); evaluateStudio gives a current human review the live
 * release digests, so the release's controls and implementation digests are not declared for a human decision. The
 * release slots a qualifier reads come only from its resolving gate's instrument evidence (DISPATCH section 7, S9).
 */

export type GraphInput = { readonly selector: string; readonly edge: string };

export type OracleEvidence = {
  readonly unitKind: string;
  readonly gate: string;
  readonly instrument: string;
  readonly authority: string;
  readonly decides?: "required" | "when_armed" | "never";
  readonly media: readonly string[];
  readonly inputs: readonly GraphInput[];
  readonly requiredForMedium?: readonly string[];
};

export type OracleResolvedBy = { readonly artifactType: string; readonly unitKind: string; readonly gates: readonly string[] };

export type OracleGraph = {
  readonly artifactTypes: Readonly<Record<string, { readonly idPatterns: readonly string[]; readonly form: string; readonly inputs: readonly GraphInput[] }>>;
  readonly evidence: readonly OracleEvidence[];
  readonly projections: Readonly<Record<string, { readonly source: string }>>;
  readonly qualifiers: Readonly<Record<string, { readonly resolvedBy: readonly OracleResolvedBy[] }>>;
};

export type OracleCompileMap = {
  readonly fields: readonly { readonly from: readonly { readonly document: string }[] }[];
};

/** One artifact of the state. `content` is null for media. */
export type OracleArtifact = { readonly artifactId: string; readonly type: string; readonly content: unknown };

export type OracleShotElement = {
  readonly id: string;
  readonly data: { readonly kind: "params" | "none" } | { readonly kind: "contract"; readonly pointers: readonly string[] };
  readonly binds: readonly { readonly reader: string; readonly fields: readonly string[] }[];
};

export type OracleInput = {
  readonly graph: OracleGraph;
  readonly compileMap: OracleCompileMap;
  readonly shotElements: readonly OracleShotElement[];
  readonly artifacts: readonly OracleArtifact[];
  readonly policy: unknown;
  readonly release: unknown;
  readonly medium?: "picture" | "audio";
};

export type Entry = { readonly artifact: string; readonly pointer: string };
export type DeclaredSelector = { readonly name: string; readonly entries: readonly Entry[] };
export type Declaration = {
  readonly selectors: readonly DeclaredSelector[];
  readonly passages: readonly OracleArtifact[];
  readonly predecessors: readonly { readonly selector: string; readonly shotId: string; readonly before: string }[];
};

/** The pointer(s) each artifact projection reads from its source document. The graph names projections, not pointers. */
export const PROJECTION_POINTERS: Readonly<Record<string, readonly string[]>> = {
  "direction-book#shot-defaults": ["/shotDefaults"],
  "constraints#picture": ["/timebase/aspect", "/timebase/resolution", "/timebase/fps"],
  "constraints#prohibitions": ["/prohibitions"],
};

/** L-ASSETS S7: the checks' declared inputs, independently stated from the shared-assets specification and rulings. */
export const SHARED_ASSET_GATE_INPUTS: Readonly<Record<string, readonly string[]>> = {
  "intent/plan/shared-inheritance-digest": [
    "production-plan", "production-plan#shared-layers", "cast", "canon", "references", "direction-book",
    "series-state", "brand", "product/{productId}", "ident/{identId}",
  ],
  "intent/plan/intro-conformance": ["production-plan", "series-state", "series:series-state", "script", "shot-contract/{shotId}"],
};

/** Ruling 115: the cut binds its timeline, placement, declaration and compiled intro shots. */
export const INTRO_CUT_GATE_INPUTS: Readonly<Record<string, readonly string[]>> = {
  "cut/cut_lock/intro-cut-conformance": ["timeline", "production-plan#shared-layers", "series-state", "series:series-state", "shot-contract/{shotId}"],
};

/** The picture format of constraints#picture: aspect, resolution and fps. */
export const PICTURE_FORMAT_POINTERS: readonly string[] = PROJECTION_POINTERS["constraints#picture"] ?? [];

/**
 * The pointers a compiled shot contract inherits, read from the shot-contract type's derives inputs and their projections
 * (DISPATCH section 7, S9). Keyed by the source document type. The parity test asserts this equals the engine's constant.
 */
export function derivedShotContractInherits(graph: OracleGraph): Record<string, string[]> {
  const node = graph.artifactTypes["shot-contract"];
  if (node === undefined) throw new Error("oracle: the graph has no shot-contract type");
  const inherits: Record<string, string[]> = {};
  for (const edge of node.inputs) {
    if (edge.edge !== "derives") continue;
    const key = edge.selector.replace(/\(.*$/, "");
    const projection = graph.projections[key];
    if (projection === undefined || projection.source !== "artifact") throw new Error(`oracle: shot-contract derives ${edge.selector}, which is not an artifact projection`);
    const pointers = PROJECTION_POINTERS[key];
    if (pointers === undefined) throw new Error(`oracle: projection ${key} has no pointer declaration`);
    const type = key.split("#")[0] ?? key;
    inherits[type] = [...(inherits[type] ?? []), ...pointers];
  }
  return inherits;
}

/** Every gate record's own slots (DISPATCH section 4, correction 4 and L3). Identity is declared because the lookup reads it. */
const POLICY_SLOTS: readonly { readonly name: string; readonly pointers: readonly string[] }[] = [
  { name: "policy:identity", pointers: ["/station", "/unitKind", "/gate"] },
  { name: "policy:rubric", pointers: ["/rubricDigest"] },
  { name: "policy:config", pointers: ["/configDigest"] },
];

/** A resolving gate record's approval fields (DISPATCH section 7, S9): authorities always; the approval count and stage only when a human can approve. Read by a qualifier's stratum, never by a binding. */
const APPROVAL_POINTERS: readonly string[] = ["/authorities"];
/** A gate record's human approval fields, declared only when its authorities include human (DISPATCH section 7, S9). */
const HUMAN_APPROVAL_POINTERS: readonly string[] = ["/minimumHumanApprovals", "/humanStage"];
/**
 * The owner membership leaves that move a qualified table (review.ts studioHumanAuthority, S1): role, scope, scopeId and
 * revocation decide whether an owner exists and which account or production it is for. The principal
 * is not declared: a recorded decision keeps the principal it was made by, so no binding moves with it (measured: the
 * principal leaves of the owner are read by the review but move no target). grantedBy and grantedAt are never read.
 */
const OWNER_POINTERS: readonly string[] = ["/role", "/scope", "/scopeId", "/revokedAt"];

const PLACEHOLDER = /\{([A-Za-z]+)\}/g;
const SELECTOR_FORM = /^([^@#]+)(?:@([a-z]+))?(?:#([a-z-]*)(?:\((.*)\))?)?$/;
const CANONICAL_N = /^(0|[1-9][0-9]*)$/;
/** The release artifact the release slots' entries use. The release is not a document of the state. */
const RELEASE_ARTIFACT = "release";

/** The document types the compile reads: every `from.document` in the compile map. */
export function compiledDocumentTypes(map: OracleCompileMap): Set<string> {
  const types = new Set<string>();
  for (const row of map.fields) for (const from of row.from) types.add(from.document);
  return types;
}

type Acc = Map<string, Entry[]>;
type Ctx = { readonly input: OracleInput; readonly compiled: ReadonlySet<string>; readonly acc: Acc; readonly stack: string[]; readonly predecessors: Map<string, string> };

function put(acc: Acc, name: string, entries: readonly Entry[]): void {
  acc.set(name, [...(acc.get(name) ?? []), ...entries]);
}


/** The declaration of one (unit kind, gate) binding for the given placeholder values (for example `{ shotId: "SH02" }`). */
export function declareGate(input: OracleInput, unitKind: string, gate: string, params: Readonly<Record<string, string>> = {}): Declaration {
  const ctx: Ctx = { input, compiled: compiledDocumentTypes(input.compileMap), acc: new Map(), stack: [], predecessors: new Map() };
  declareGateInto(ctx, unitKind, gate, params);
  return declarationOf(ctx);
}

/** The declaration of one artifact's input digest: the inputs its graph type names, with the id's placeholders bound. */
export function declareArtifact(input: OracleInput, artifactId: string): Declaration {
  const ctx: Ctx = { input, compiled: compiledDocumentTypes(input.compileMap), acc: new Map(), stack: [], predecessors: new Map() };
  declareArtifactInto(ctx, artifactId);
  return declarationOf(ctx);
}

/** The selectors that declare this mutation; a changed passage is needed for predecessor selection. */
export function selectorsDeclaring(declaration: Declaration, artifact: string, pointer: string, replacement: OracleArtifact | undefined): string[] {
  return indexDeclaration(declaration).namesFor(artifact, pointer, replacement);
}

/**
 * The same answer as selectorsDeclaring, from an index built once per declaration: the entries of each artifact, with the
 * index of their selector. For a passage document mutation, pass its changed snapshot to compare predecessor selection.
 */
export type DeclarationIndex = { readonly namesFor: (artifact: string, pointer: string, replacement: OracleArtifact | undefined) => string[] };
export function indexDeclaration(declaration: Declaration): DeclarationIndex {
  const byArtifact = new Map<string, { readonly selector: number; readonly pointer: string }[]>();
  declaration.selectors.forEach((selector, selectorIndex) => {
    for (const entry of selector.entries) {
      const items = byArtifact.get(entry.artifact) ?? [];
      items.push({ selector: selectorIndex, pointer: entry.pointer });
      byArtifact.set(entry.artifact, items);
    }
  });
  const predecessorWatches = declaration.predecessors.map((watch) => ({
    ...watch, selectorIndex: declaration.selectors.findIndex((selector) => selector.name === watch.selector),
  }));
  return {
    namesFor: (artifact, pointer, replacement) => {
      const hits = new Set<number>();
      for (const item of byArtifact.get(artifact) ?? []) if (covers(item.pointer, pointer)) hits.add(item.selector);
      if (replacement !== undefined && replacement.artifactId === artifact && replacement.type === "passage") {
        for (const watch of predecessorWatches) {
          if (watch.selectorIndex >= 0 && predecessorChoice(declaration.passages, watch.shotId, replacement) !== watch.before) {
            hits.add(watch.selectorIndex);
          }
        }
      }
      return [...hits].sort((a, b) => a - b).map((selectorIndex) => declaration.selectors[selectorIndex]?.name ?? "");
    },
  };
}

function covers(declaredPointer: string, leafPointer: string): boolean {
  if (declaredPointer === "") return true;
  return leafPointer === declaredPointer || leafPointer.startsWith(`${declaredPointer}/`);
}

/**
 * A predecessor selector depends on a passage mutation exactly when the target changes between no predecessor,
 * a particular predecessor, and conflicting stitched passages. A first segment has no predecessor; a second
 * stitched passage containing the target is a conflict even when the target is its first segment.
 */
function predecessorChoice(passages: readonly OracleArtifact[], shotId: string, replacement?: OracleArtifact): string {
  let count = 0;
  let choice = "none";
  let replaced = false;
  const consider = (passage: OracleArtifact): void => {
    if (passage.type !== "passage" || field(passage.content, "construction") !== "stitched") return;
    const segments = arrayOf(field(passage.content, "segments"));
    const index = segments.indexOf(shotId);
    if (index < 0) return;
    count++;
    if (index > 0 && typeof segments[index - 1] === "string") choice = `predecessor:${segments[index - 1]}`;
  };
  for (const passage of passages) {
    if (replacement !== undefined && replacement.artifactId === passage.artifactId) {
      replaced = true;
      consider(replacement);
    } else consider(passage);
  }
  if (replacement !== undefined && !replaced) consider(replacement);
  return count > 1 ? "conflict" : choice;
}

function declarationOf(ctx: Ctx): Declaration {
  const passages = ctx.input.artifacts.filter((artifact) => artifact.type === "passage");
  return {
    selectors: [...ctx.acc].map(([name, entries]) => ({ name, entries })),
    passages,
    predecessors: [...ctx.predecessors].map(([selector, shotId]) => ({
      selector, shotId, before: predecessorChoice(passages, shotId),
    })),
  };
}

function declareGateInto(ctx: Ctx, unitKind: string, gate: string, params: Readonly<Record<string, string>>): void {
  const nested = ctx.stack.length > 0;
  const key = `gate|${unitKind}|${gate}|${JSON.stringify(params)}`;
  if (ctx.stack.includes(key)) return;
  ctx.stack.push(key);
  // A deciding authority carries all of its release nodes; an advisory-only authority carries none into a waiter.
  const authorityDecides = (authority: string): boolean => {
    const nodes = ctx.input.graph.evidence.filter((node) => node.unitKind === unitKind && node.gate === gate && node.authority === authority
      && (node.requiredForMedium === undefined || node.requiredForMedium.includes(ctx.input.medium ?? "picture")));
    return nodes.length === 0 || nodes.some((node) => node.decides === "required" || (node.decides === "when_armed"
      && node.media.some((medium) => field(field(field(field(ctx.input.release, "instruments"), node.instrument), "armed"), medium) !== undefined)));
  };
  const judging: OracleEvidence[] = [];
  for (const node of ctx.input.graph.evidence) {
    if (node.unitKind !== unitKind || node.gate !== gate || (node.requiredForMedium !== undefined && !node.requiredForMedium.includes(ctx.input.medium ?? "picture"))) continue;
    const independent = INTRO_CUT_GATE_INPUTS[`${node.unitKind}/${node.gate}/${node.instrument}`] ?? SHARED_ASSET_GATE_INPUTS[`${node.unitKind}/${node.gate}/${node.instrument}`];
    const inputs = independent === undefined ? node.inputs.filter((edge) => edge.edge === "binds").map((edge) => edge.selector) : independent;
    for (const selector of inputs) declareSelectorInto(ctx, selector, params, false);
    if (node.authority !== "human" && (!nested || authorityDecides(node.authority))) judging.push(node);
  }
  declareReleaseInto(ctx, judging);
  for (const { index, human, authorities } of gateRecordsOf(ctx.input, unitKind, gate)) {
    const slots = nested && !human && authorities.every((authority) => !authorityDecides(authority)) ? POLICY_SLOTS.filter((slot) => slot.name === "policy:identity") : POLICY_SLOTS;
    for (const slot of slots) put(ctx.acc, slot.name, slot.pointers.map((pointer) => ({ artifact: "policy", pointer: `/gates/${index}${pointer}` })));
  }
  // The assembly gate waits on cut_lock having passed (02 section 5.2, 03 section 1.2): it declares the cut_lock gate, its
  // record's approval fields and, where a human approves, the owner membership the review reads.
  if (unitKind === "cut" && gate === "assembly") {
    declareGateInto(ctx, "cut", "cut_lock", {});
    declareApprovalsInto(ctx, "cut", "cut_lock", "cut-lock:owner");
  }
  ctx.stack.pop();
}

function gateRecordsOf(input: OracleInput, unitKind: string, gate: string): { index: number; human: boolean; authorities: string[] }[] {
  return arrayOf(field(input.policy, "gates")).flatMap((record, index) => {
    if (field(record, "unitKind") !== unitKind || field(record, "gate") !== gate) return [];
    const authorities = arrayOf(field(record, "authorities")).filter((item): item is string => typeof item === "string");
    return [{ index, human: authorities.includes("human"), authorities }];
  });
}

/**
 * The owner membership the human review reads (review.ts studioHumanAuthority, S1): the first unrevoked production-scoped
 * owner membership for this production, else the first unrevoked account-scoped owner membership. Read from the policy
 * document alone.
 */
function ownerEntries(policy: unknown): Entry[] {
  const productionId = field(policy, "productionId");
  const owners = arrayOf(field(policy, "memberships")).flatMap((membership, index) => {
    if (field(membership, "role") !== "owner" || field(membership, "revokedAt") !== undefined) return [];
    const scope = field(membership, "scope");
    if (scope === "production" && field(membership, "scopeId") === productionId) return [{ index, production: true }];
    return scope === "account" ? [{ index, production: false }] : [];
  });
  const owner = owners.find((item) => item.production) ?? owners[0];
  if (owner === undefined) return [];
  return OWNER_POINTERS.map((pointer) => ({ artifact: "policy", pointer: `/memberships/${owner.index}${pointer}` }));
}

/** The audio media the audio unit's live outputs read (03 section 1.2): voice takes, score takes and sound beds. */
const AUDIO_MEDIA_TYPES: readonly string[] = ["voice-take", "score-take", "sound"];

/**
 * A gate's approval fields (DISPATCH section 7, S9): each resolving record's authorities always, and its approval count and
 * stage when a human can approve, with the owner membership the review reads. The owner entries go under `ownerName`.
 */
function declareApprovalsInto(ctx: Ctx, unitKind: string, gate: string, ownerName: string): void {
  for (const { index, human } of gateRecordsOf(ctx.input, unitKind, gate)) {
    const pointers = human ? [...APPROVAL_POINTERS, ...HUMAN_APPROVAL_POINTERS] : APPROVAL_POINTERS;
    put(ctx.acc, `policy:approval:${unitKind}/${gate}`, pointers.map((pointer) => ({ artifact: "policy", pointer: `/gates/${index}${pointer}` })));
    if (human) put(ctx.acc, ownerName, ownerEntries(ctx.input.policy));
  }
}

/** The gates a unit kind carries, as the graph's evidence nodes name them (no duplicates, in graph order). */
function unitGatesOf(input: OracleInput, unitKind: string): string[] {
  return [...new Set(input.graph.evidence.filter((node) => node.unitKind === unitKind).map((node) => node.gate))];
}

/**
 * The cut prerequisite (03 section 1.2 and section 10a; DISPATCH section 8, S8 decision 3). The cut waits for every shot unit
 * and for audio: a unit reads passed only with its gates passed and its outputs at the live resolve. A produce unit exists
 * only once intent has locked (the stations are ordered), so the intent unit is read the same way. This is a wait on the
 * lock, not an input of the cut_lock binding: the graph binds cut_lock to edit-decision, timeline, sound-edit, cut-proxy
 * and cast, and voids its decision on edit-decision alone. So the prerequisite is declared under the qualifier the wait gates, `locked`,
 * which every master and the assembly gate read. For each shot: its gates with their approval fields, and its accepted
 * digest (its output). For audio: its gates with their approval fields, and the audio media digests (its output). For
 * intent: its gates with their approval fields, and the production plan, board and animatic digests (its outputs).
 */
function declareCutPrerequisiteInto(ctx: Ctx): void {
  const owner = "cut-prerequisite:owner";
  for (const shotId of shotIdsOf(ctx.input, "shot-contract")) {
    for (const gate of unitGatesOf(ctx.input, "shot")) {
      declareGateInto(ctx, "shot", gate, { shotId });
      declareApprovalsInto(ctx, "shot", gate, owner);
    }
    declareSelectorInto(ctx, `take/${shotId}@accepted`, {}, false);
  }
  for (const gate of unitGatesOf(ctx.input, "audio")) {
    declareGateInto(ctx, "audio", gate, {});
    declareApprovalsInto(ctx, "audio", gate, owner);
  }
  put(ctx.acc, "cut-prerequisite:audio-outputs", ctx.input.artifacts.filter((artifact) => AUDIO_MEDIA_TYPES.includes(artifact.type)).map((artifact) => ({ artifact: artifact.artifactId, pointer: "/digest" })));
  for (const gate of unitGatesOf(ctx.input, "intent")) {
    declareGateInto(ctx, "intent", gate, {});
    declareApprovalsInto(ctx, "intent", gate, owner);
  }
  const intentOutputs = ["production-plan", "board", "animatic"].filter((artifactId) => ctx.input.artifacts.some((artifact) => artifact.artifactId === artifactId));
  put(ctx.acc, "cut-prerequisite:intent-outputs", intentOutputs.map((artifactId) => ({ artifact: artifactId, pointer: "/digest" })));
}

/**
 * The release slots of one gate (DISPATCH section 4, L19, L21), declared from the graph's non-human evidence nodes and
 * the release value. Implementation: each instrument those nodes name. Controls: each medium a node judges that the
 * release holds a digest for. A release leaf the gate does not judge is declared by neither selector.
 */
function declareReleaseInto(ctx: Ctx, judging: readonly OracleEvidence[]): void {
  const instruments = field(ctx.input.release, "instruments");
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
      if (field(field(entry, "armed"), medium) !== undefined) {
        controls.push({ artifact: RELEASE_ARTIFACT, pointer: `/instruments/${node.instrument}/armed/${medium}` });
      }
    }
  }
  if (implementation.length > 0) put(ctx.acc, "release:implementation", implementation);
  if (controls.length > 0) put(ctx.acc, "release:controls", controls);
}

function declareArtifactInto(ctx: Ctx, artifactId: string): void {
  const key = `artifact|${artifactId}`;
  if (ctx.stack.includes(key)) return;
  ctx.stack.push(key);
  if (artifactId === "production-plan") {
    const planNode = ctx.input.graph.artifactTypes["production-plan"];
    if (planNode === undefined) throw new Error("oracle: the graph has no production-plan type");
    for (const edge of planNode.inputs) declareSelectorInto(ctx, edge.selector, {}, true);
  } else {
    const artifact = ctx.input.artifacts.find((candidate) => candidate.artifactId === artifactId);
    if (artifact !== undefined) {
      const node = ctx.input.graph.artifactTypes[artifact.type];
      if (node === undefined) throw new Error(`oracle: the graph has no type ${artifact.type}`);
      const params = bindParams(node.idPatterns, artifactId);
      for (const edge of node.inputs) declareSelectorInto(ctx, edge.selector, params, false);
    }
  }
  ctx.stack.pop();
}

/** One selector, declared under its bound name. A qualified selector recurses into its candidate and resolving gates. */
function declareSelectorInto(ctx: Ctx, text: string, params: Readonly<Record<string, string>>, wholeCompiled: boolean): void {
  const name = bindText(text, params);
  if (text.startsWith("series:")) {
    put(ctx.acc, name, []);
    return;
  }
  const match = SELECTOR_FORM.exec(text);
  if (match === null) throw new Error(`oracle cannot read selector "${text}"`);
  const base = bindText(match[1] ?? "", params);
  const qualifier = match[2];
  if (qualifier !== undefined) {
    declareQualifiedInto(ctx, name, base, qualifier, params);
    return;
  }
  const hash = match[3];
  const projectionKey = hash === undefined ? base : `${base}#${hash}`;
  const projection = ctx.input.graph.projections[projectionKey];
  if (projection !== undefined) {
    if (projection.source === "binding") {
      if (projectionKey !== "production-plan#shared-layers") throw new Error(`oracle: unknown binding projection ${projectionKey}`);
      // F1 to F3 have no placement or shared source state; no artifact leaf can perturb this binding input.
      put(ctx.acc, name, []);
      return;
    }
    // A policy or release slot is declared by declareGateInto's rules, never by its projection (L21).
    if (projectionKey === "passage#previous") {
      const argument = bindText(match[4] ?? "", params);
      if (argument.startsWith("shot-contract/") && !argument.includes("{")) {
        ctx.predecessors.set(name, argument.slice("shot-contract/".length));
      }
    }
    if (projection.source !== "artifact") return;
    put(ctx.acc, name, projectionEntries(ctx, projectionKey, match[4], params));
    return;
  }
  if (base === "production-plan") {
    // The finished plan carries a digest of each complete authored document in contractDocuments.
    // Direct shot selectors below instead read the compiled shot, which omits design.
    put(ctx.acc, name, ctx.input.artifacts.filter((artifact) => ctx.compiled.has(artifact.type))
      .map((artifact) => ({ artifact: artifact.artifactId, pointer: "" })));
    return;
  }
  const type = base.split("/")[0] ?? base;
  const node = ctx.input.graph.artifactTypes[type];
  if (node === undefined) throw new Error(`oracle: selector "${text}" names no artifact type`);
  const docs = ctx.input.artifacts.filter((artifact) => artifact.type === type && matchesSelector(base, type, artifact.artifactId, params));
  if (node.form === "media") {
    put(ctx.acc, name, docs.map((artifact) => ({ artifact: artifact.artifactId, pointer: "/digest" })));
    return;
  }
  const entries: Entry[] = docs.flatMap(compiledArtifactEntries);
  if (type === "shot-contract" && !wholeCompiled && docs.length > 0) {
    // A compiled shot contract copies the pointers it inherits (L5), so it declares them too.
    for (const [inheritedType, pointers] of Object.entries(derivedShotContractInherits(ctx.input.graph))) {
      for (const source of ctx.input.artifacts.filter((artifact) => artifact.type === inheritedType)) {
        for (const pointer of pointers) entries.push({ artifact: source.artifactId, pointer });
      }
    }
  }
  put(ctx.acc, name, entries);
}

/**
 * A qualified selector (DISPATCH section 4, L19, L20). Per resolving unit: the candidate's digest (the highest canonical
 * n, or for a document the document itself), the candidate's own input declaration, each resolving gate's declaration,
 * and each resolving record's approval fields. A bare selector (`take@accepted`) resolves for every shot in the state.
 */
function declareQualifiedInto(ctx: Ctx, name: string, base: string, qualifier: string, params: Readonly<Record<string, string>>): void {
  if (base.includes("{")) throw new Error(`oracle: ${name} names no single unit until its placeholders are bound`);
  const entryType = base.split("/")[0] ?? base;
  const rule = ctx.input.graph.qualifiers[qualifier]?.resolvedBy.find((item) => item.artifactType === entryType);
  if (rule === undefined) throw new Error(`oracle: ${name} has no resolving gate in the graph`);
  const node = ctx.input.graph.artifactTypes[entryType];
  if (node === undefined) throw new Error(`oracle: qualified ${name} names no artifact type`);
  const bareShot = base === entryType && rule.unitKind === "shot";
  const shotIds: (string | null)[] = base === entryType ? (bareShot ? shotIdsOf(ctx.input, entryType) : [null]) : [shotOf(base, entryType)];
  if (shotIds.length === 0) put(ctx.acc, name, []);
  if (qualifier === "locked") declareCutPrerequisiteInto(ctx);
  for (const shotId of shotIds) {
    const unitParams: Readonly<Record<string, string>> = shotId === null ? {} : { shotId };
    const candidate = candidateOf(ctx.input, entryType, shotId);
    if (candidate === undefined) {
      // A non-canonical n makes the candidate unavailable: no digest is read, and no gate is judged.
      put(ctx.acc, name, []);
      continue;
    }
    put(ctx.acc, name, [{ artifact: candidate, pointer: node.form === "media" ? "/digest" : "" }]);
    declareArtifactInto(ctx, candidate);
    for (const gate of rule.gates) declareGateInto(ctx, rule.unitKind, gate, unitParams);
    for (const gate of rule.gates) declareApprovalsInto(ctx, rule.unitKind, gate, name);
  }
}

/** The shot of a per-shot qualified selector `<type>/<shotId>/...` once bound, or null for a document. */
function shotOf(base: string, entryType: string): string | null {
  const rest = base.slice(entryType.length + 1);
  return rest === "" ? null : rest;
}

/** Every shot id that any revision of the type names, in sorted order. */
function shotIdsOf(input: OracleInput, entryType: string): string[] {
  const ids = new Set<string>();
  for (const artifact of input.artifacts) {
    if (artifact.type !== entryType) continue;
    const shotId = artifact.artifactId.split("/")[1];
    if (shotId !== undefined) ids.add(shotId);
  }
  return [...ids].sort();
}

/**
 * The candidate artifact of a type for one shot (L19): the revision with the highest canonical numeric n. A document has
 * no n and is its own candidate (shotId null). Undefined when there is none, or when a non-canonical n makes it unavailable.
 */
function candidateOf(input: OracleInput, entryType: string, shotId: string | null): string | undefined {
  if (shotId === null) return input.artifacts.find((artifact) => artifact.type === entryType)?.artifactId;
  const prefix = `${entryType}/${shotId}/`;
  const found = input.artifacts.filter((artifact) => artifact.type === entryType && artifact.artifactId.startsWith(prefix));
  if (found.length === 0) return undefined;
  const ns = found.map((artifact) => artifact.artifactId.slice(prefix.length));
  if (ns.some((n) => !CANONICAL_N.test(n))) return undefined;
  let best = found[0];
  for (const artifact of found) {
    if (Number(artifact.artifactId.slice(prefix.length)) > Number(best?.artifactId.slice(prefix.length))) best = artifact;
  }
  return best?.artifactId;
}

/** Compiled shot contracts omit authored design; all other authored fields are retained. */
function compiledArtifactEntries(artifact: OracleArtifact): Entry[] {
  if (artifact.type !== "shot-contract") return [{ artifact: artifact.artifactId, pointer: "" }];
  if (artifact.content === null || typeof artifact.content !== "object" || Array.isArray(artifact.content)) return [];
  return Object.keys(artifact.content).filter((key) => key !== "design").map((key) => ({
    artifact: artifact.artifactId, pointer: `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
  }));
}

/** Declare the element IDs and data fields consumed by this picture reader, not editorial reasons. */
function pictureDesignEntries(input: OracleInput, artifact: OracleArtifact, reader: "board-study" | "shot-still" | "take"): Entry[] {
  const entries: Entry[] = [];
  const elements = arrayOf(field(field(artifact.content, "design"), "elements"));
  elements.forEach((choice, index) => {
    const id = field(choice, "element");
    if (typeof id !== "string") return;
    const definition = input.shotElements.find((element) => element.id === id);
    if (definition === undefined) throw new Error(`oracle: ${artifact.artifactId} names unknown shot element ${id}`);
    const bindings = definition.binds.filter((binding) => binding.reader === reader);
    if (bindings.length === 0) return;
    const prefix = `/design/elements/${index}`;
    entries.push({ artifact: artifact.artifactId, pointer: `${prefix}/element` });
    const fields = [...new Set(bindings.flatMap((binding) => binding.fields))];
    if (definition.data.kind === "params") {
      for (const pointer of fields) entries.push({ artifact: artifact.artifactId, pointer: pointer === "*" ? `${prefix}/params` : `${prefix}/params${pointer}` });
    } else if (definition.data.kind === "contract") {
      for (const pointer of definition.data.pointers) {
        const key = `/${pointer.replace(/~/g, "~0").replace(/\//g, "~1")}`;
        if (fields.includes("*") || fields.some((field) => field === key || field.startsWith(`${key}/`))) {
          entries.push({ artifact: artifact.artifactId, pointer });
        }
      }
    } else if (definition.data.kind !== "none") {
      throw new Error(`oracle: unknown data kind for shot element ${id}`);
    }
  });
  return entries;
}

function projectionEntries(ctx: Ctx, key: string, args: string | undefined, params: Readonly<Record<string, string>>): Entry[] {
  const input = ctx.input;
  const pointers = PROJECTION_POINTERS[key];
  if (pointers !== undefined) {
    const type = key.split("#")[0] ?? key;
    return input.artifacts.filter((artifact) => artifact.type === type).flatMap((artifact) => pointers.map((pointer) => ({ artifact: artifact.artifactId, pointer })));
  }
  if (key === "board-study#revision" || key === "shot-contract#design-for-board-study"
    || key === "shot-contract#design-for-shot-still" || key === "shot-contract#design-for-take") {
    const argument = bindText(args ?? "", params);
    if (argument.includes("{")) throw new Error(`oracle: ${key}(${args}) names no single artifact until its placeholders are bound`);
    const type = key === "board-study#revision" ? "board-study" : "shot-contract";
    const artifact = input.artifacts.find((candidate) => candidate.artifactId === argument && candidate.type === type);
    if (artifact === undefined) return [];
    if (key === "board-study#revision") return [{ artifact: artifact.artifactId, pointer: "/revision" }];
    const reader = key === "shot-contract#design-for-board-study" ? "board-study"
      : key === "shot-contract#design-for-shot-still" ? "shot-still" : "take";
    return pictureDesignEntries(input, artifact, reader);
  }
  if (key === "passage#previous" || key === "passage#takes") {
    const argument = bindText(args ?? "", params);
    const passages = input.artifacts.filter((artifact) => artifact.type === "passage");
    let shots: string[] = [];
    const selection: Entry[] = [];
    if (key === "passage#takes") {
      const passage = passages.find((artifact) => artifact.artifactId === argument);
      if (passage !== undefined) {
        selection.push({ artifact: passage.artifactId, pointer: "/segments" });
        shots = arrayOf(field(passage.content, "segments")).filter((item): item is string => typeof item === "string");
      }
    } else {
      const shotId = argument.startsWith("shot-contract/") ? argument.slice("shot-contract/".length) : "";
      for (const passage of passages) {
        if (field(passage.content, "construction") !== "stitched") continue;
        const segments = arrayOf(field(passage.content, "segments"));
        const index = segments.indexOf(shotId);
        const predecessor = index > 0 ? segments[index - 1] : undefined;
        if (typeof predecessor === "string") shots.push(predecessor);
      }
    }
    return [...selection, ...shots.flatMap((shotId) => {
      const take = candidateOf(input, "take", shotId);
      if (take === undefined) return [];
      declareQualifiedInto(ctx, `${key}(${argument})@accepted`, `take/${shotId}`, "accepted", { shotId });
      return [{ artifact: take, pointer: "/digest" }];
    })];
  }
  if (key === "cast#present" || key === "canon#refs") {
    const shotId = bindText(args ?? "", params);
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
  if (key === "voice-direction#cues") return declareCues(input, args, params);
  if (key === "production-plan#voice-lines") return declareVoiceLines(input);
  throw new Error(`oracle: projection ${key} has no declaration rule`);
}

/**
 * voice-direction#cues(shot): the narration cues placed on a shot. The cue's placement is derived from the script line,
 * its beat, the speaker, the picture fps and every shot's narration boundary. The graph names none of those as pointers,
 * so the oracle declares the whole driving documents. This is a coarse rule: a leaf of another shot's cue is declared
 * but does not move this shot's cues, and the parity run reports those rows rather than hiding them.
 */
function declareCues(input: OracleInput, args: string | undefined, params: Readonly<Record<string, string>>): Entry[] {
  const shotId = bindText(args ?? "", params);
  if (shotId.includes("{")) throw new Error(`oracle: voice-direction#cues(${args}) names no single shot until its placeholders are bound`);
  const entries: Entry[] = [];
  for (const artifact of input.artifacts) {
    if (["voice-direction", "script", "beats", "cast", "constraints"].includes(artifact.type)) entries.push({ artifact: artifact.artifactId, pointer: "" });
    if (artifact.type === "shot-contract") entries.push({ artifact: artifact.artifactId, pointer: "/narration" });
  }
  return entries;
}

/**
 * production-plan#voice-lines: the lines the compiled plan voices, with whether each is narration and its words. A line's id and
 * words come from the script (and, for dialogue, from a shot contract's performance audio); whether it is narration comes from
 * the voice direction's speaker, the cast's narrator, the beats and each shot's narration start. The graph names none of those as
 * pointers, so, as for voice-direction#cues, the oracle declares the whole driving documents. A coarse rule: a leaf of a line the
 * check does not read is declared and does not move the binding, and a leaf that breaks the plan's compile moves the binding
 * without being declared; the parity run reports those rows rather than hiding them.
 */
function declareVoiceLines(input: OracleInput): Entry[] {
  const entries: Entry[] = [];
  for (const artifact of input.artifacts) {
    if (["voice-direction", "script", "beats", "cast"].includes(artifact.type)) entries.push({ artifact: artifact.artifactId, pointer: "" });
    if (artifact.type === "shot-contract") {
      entries.push({ artifact: artifact.artifactId, pointer: "/narration" }, { artifact: artifact.artifactId, pointer: "/performance/audio" });
    }
  }
  return entries;
}

function bindText(text: string, params: Readonly<Record<string, string>>): string {
  return text.replace(PLACEHOLDER, (whole: string, bound: string) => params[bound] ?? whole);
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
