import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import type { ValidateFunction } from "ajv";
import { studioShotElementSchema, type StudioShotElement } from "../../../../core/src/studio/shot-element.ts";
import { studioDigest } from "./contract.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { loadStudioTechniqueRegistry } from "./techniques.ts";
import { loadStudioToolRegistry } from "./tools.ts";

const directory = fileURLToPath(new URL("../../../../../contracts/studio/", import.meta.url));
export interface StudioShotElementRegistry {
 readonly elements: readonly StudioShotElement[];
 readonly byId: Readonly<Record<string, StudioShotElement>>;
 readonly params: Readonly<Record<string, ValidateFunction>>;
 readonly digest: string;
}

/** Load a registry with its parameter schemas; reject dangling references before it can be offered. */
export function readStudioShotElementRegistry(root: string = directory): StudioShotElementRegistry {
 const elements: StudioShotElement[] = [];
 const byId: Record<string, StudioShotElement> = Object.create(null);
 const params: Record<string, ValidateFunction> = Object.create(null);
 const ajv = new Ajv2020({ strict: true, allErrors: true });
 const tools = loadStudioToolRegistry();
 for (const file of readdirSync(join(root, "shot-elements")).filter((name) => name.endsWith(".json")).sort()) {
  const value = JSON.parse(readFileSync(join(root, "shot-elements", file), "utf8")) as unknown;
  const parsed = studioShotElementSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${file}: ${JSON.stringify(parsed.error.issues)}`);
  const element = parsed.data;
  if (file !== `${element.id}.json` || Object.hasOwn(byId, element.id)) throw new Error(`${file}: element id does not match its unique file name`);
  if (element.fixed !== (element.id === "sketch" || element.id === "still")) throw new Error(`${file}: only sketch and still are fixed`);
  if ((element.form === "modifier") !== (element.modifies !== null)) throw new Error(`${file}: modifiers must name the element they modify`);
  if ((element.status === "built") !== (element.blockedBy.length === 0)) throw new Error(`${file}: availability and blocking reasons disagree`);
  for (const work of element.work) if (work.tool !== null && !Object.hasOwn(tools.byId, work.tool)) throw new Error(`${file}: unknown tool ${work.tool}`);
  for (const item of element.licence.tools) if (!Object.hasOwn(tools.byId, item.tool)) throw new Error(`${file}: unknown tool ${item.tool}`);
  if (element.makes !== null && !element.makes.idPattern.startsWith(`${element.makes.artifactType}/`)) throw new Error(`${file}: artifact pattern has the wrong type`);
  if (element.data.kind === "params") {
   if (element.data.schema !== `contracts/studio/shot-element-params/${element.id}.schema.json`) throw new Error(`${file}: parameter schema does not match element id`);
   const schema = JSON.parse(readFileSync(join(root, "shot-element-params", `${element.id}.schema.json`), "utf8")) as object;
   params[element.id] = ajv.compile(schema);
  }
  byId[element.id] = element;
  elements.push(element);
 }
 if (!byId.sketch || !byId.still) throw new Error("the shot registry must include sketch and still");
 for (const element of elements) {
  for (const ref of [...element.requires.elements, ...(element.modifies === null ? [] : [element.modifies])]) {
   if (!Object.hasOwn(byId, ref) || ref === element.id) throw new Error(`${element.id}: unknown or self-referential element ${ref}`);
  }
  for (const check of element.checks) {
   const checker = check.checkedBy;
   if (checker.kind === "instrument" && !Object.hasOwn(STUDIO_INSTRUMENTS(), checker.id)) throw new Error(`${element.id}: unknown instrument ${checker.id}`);
   if (checker.kind === "agent" && !loadStudioTechniqueRegistry().roles.includes(checker.role)) throw new Error(`${element.id}: unknown agent role ${checker.role}`);
   if (checker.kind === "measurement" && !Object.hasOwn(tools.commandsById, `${checker.tool}/${checker.command}`)) throw new Error(`${element.id}: unknown measurement ${checker.tool}/${checker.command}`);
  }
 }
 const schemas = Object.fromEntries(Object.entries(params).map(([id, validate]) => [id, validate.schema]));
 return { elements, byId, params, digest: studioDigest({ elements, schemas }) };
}
let cached: StudioShotElementRegistry | undefined;
export function loadStudioShotElementRegistry(): StudioShotElementRegistry { return (cached ??= readStudioShotElementRegistry()); }
