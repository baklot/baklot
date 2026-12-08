/**
 * Checks what the render worker image reports against the pins in this repository (studio application, phase P1).
 *
 *   docker run --rm --entrypoint /opt/render/check-tools <image> > versions.json
 *   bun scripts/studio/check-tool-versions.ts versions.json
 *
 * versions.json is what /opt/render/check-tools prints: { tools, packages, scripts }. The pins are:
 *   - tools: each installed tool in contracts/studio/tools/*.json that runs on the render worker. A tool whose contract
 *     names a versionCheck must print the expected text on its first version line.
 *   - packages: each apt package the image is built from, pinned as name=version in render-worker.Dockerfile. A contract
 *     that names a Debian package must agree with the Dockerfile.
 *   - scripts: each Blender script in packages/product3d/blender/*.py, by SHA-256.
 * A pinned item that is missing or drifted, a reported item with no pin, and a base image line with no sha256 digest each
 * print one line and fail the check. The check exits 0 only when every item matches.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { packRoot } from "../../packages/pipeline/src/hosted/studio/pack-link.ts";

const REPO = resolve(import.meta.dir, "../..");
const RENDER_DOCKERFILE = "packages/bridge/render-worker.Dockerfile";
const TOOL_CONTRACTS = "contracts/studio/tools";
const DEBIAN_PACKAGE_URL = /^https:\/\/packages\.debian\.org\/trixie\/([a-z0-9][a-z0-9.+-]*)$/;
const VERSION_CHARACTER = "[0-9A-Za-z.+~:-]";

/** What /opt/render/check-tools prints. */
export interface ToolVersions {
  readonly tools: Readonly<Record<string, string>>;
  readonly packages: Readonly<Record<string, string>>;
  readonly scripts: Readonly<Record<string, string>>;
}

/** One installed render tool. `printed` is text its first version line must contain, or null when it reports only its package. */
export interface ToolPin {
  readonly id: string;
  readonly printed: string | null;
}

/** What the image must report, keyed as in ToolVersions. */
export interface Pins {
  readonly tools: readonly ToolPin[];
  readonly packages: Readonly<Record<string, string>>;
  readonly scripts: Readonly<Record<string, string>>;
}

export interface RenderDockerfile {
  /** The apt pins of the stages the final image is built from, by package name. */
  readonly aptPins: Readonly<Record<string, string>>;
  /** One message per external base image that has no sha256 digest. */
  readonly unpinnedBases: readonly string[];
  /** One message per package pinned twice with different versions. */
  readonly conflicts: readonly string[];
}

export interface CheckResult {
  readonly status: 0 | 1;
  readonly lines: readonly string[];
}

/** The fields of a tool contract that this check reads. The contracts are validated by their own tests. */
interface ToolContract {
  readonly id: string;
  readonly kind: string;
  readonly runsOn?: readonly string[];
  readonly version: string;
  readonly versionCheck: { readonly expect: string } | null;
  readonly versionSource: { readonly url: string };
}

interface Instruction {
  readonly line: number;
  readonly words: string[];
}

interface Stage {
  readonly alias: string | null;
  readonly image: string;
  readonly line: number;
  readonly runs: string[];
}

/** Each finding is one line naming its item: "drift tools.blender: ...", "missing packages.libgl1: ...". */
export function compareVersions(versions: ToolVersions, pins: Pins): string[] {
  const findings: string[] = [];
  const pinnedTools = new Set(pins.tools.map((tool) => tool.id));
  for (const pin of pins.tools) {
    const reported = own(versions.tools, pin.id);
    if (reported === undefined) {
      findings.push(`missing tools.${pin.id}: the image reports no version`);
    } else if (pin.printed !== null && !printsVersion(reported, pin.printed)) {
      findings.push(`drift tools.${pin.id}: pinned ${JSON.stringify(pin.printed)}, the first version line is ${JSON.stringify(reported)}`);
    }
  }
  for (const id of Object.keys(versions.tools)) {
    if (!pinnedTools.has(id)) findings.push(`unpinned tools.${id}: ${JSON.stringify(own(versions.tools, id))}`);
  }
  findings.push(...comparePinned("packages", versions.packages, pins.packages));
  findings.push(...comparePinned("scripts", versions.scripts, pins.scripts));
  return findings;
}

function comparePinned(section: string, reported: Readonly<Record<string, string>>, pinned: Readonly<Record<string, string>>): string[] {
  const findings: string[] = [];
  for (const [name, pin] of Object.entries(pinned)) {
    const found = own(reported, name);
    if (found === undefined) findings.push(`missing ${section}.${name}: pinned ${pin}, the image reports none`);
    else if (found !== pin) findings.push(`drift ${section}.${name}: pinned ${pin}, found ${found}`);
  }
  for (const [name, found] of Object.entries(reported)) {
    if (!Object.hasOwn(pinned, name)) findings.push(`unpinned ${section}.${name}: ${found}`);
  }
  return findings;
}

/** True when `printed` appears in `line` as a whole version: "5.2.4" is not in "5.2.40" or "5.2.4-1". */
export function printsVersion(line: string, printed: string): boolean {
  const escaped = printed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<!${VERSION_CHARACTER})${escaped}(?!${VERSION_CHARACTER})`).test(line);
}

/** The apt pins of the image's own stages, and the external base lines that carry no digest. */
export function parseRenderDockerfile(text: string): RenderDockerfile {
  const stages: Stage[] = [];
  for (const instruction of logicalInstructions(text)) {
    const [keyword = "", ...operands] = instruction.words;
    if (keyword.toUpperCase() === "FROM") {
      const images = operands.filter((word) => !word.startsWith("--"));
      const as = images.findIndex((word) => word.toUpperCase() === "AS");
      stages.push({ alias: as === -1 ? null : (images[as + 1] ?? null), image: images[0] ?? "", line: instruction.line, runs: [] });
    } else if (keyword.toUpperCase() === "RUN") {
      stages.at(-1)?.runs.push(operands.join(" "));
    }
  }

  // A stage is built from the nearest earlier stage whose name is its base image. A base that is no stage is external.
  const parentOf = (index: number): number | undefined => {
    const image = stages[index]?.image.toLowerCase();
    for (let earlier = index - 1; earlier >= 0; earlier--) {
      if (image !== undefined && stages[earlier]?.alias?.toLowerCase() === image) return earlier;
    }
    return undefined;
  };
  const unpinnedBases: string[] = [];
  for (const [index, stage] of stages.entries()) {
    if (parentOf(index) === undefined && !/@sha256:[a-f0-9]{64}$/.test(stage.image)) {
      unpinnedBases.push(`line ${stage.line}: FROM ${stage.image} has no sha256 digest`);
    }
  }

  // The final image is built from its last stage and that stage's parents. Other stages (the Blender download, the
  // dependency install) are copied from, not run in the image, so their pins are not the image's.
  const chain: Stage[] = [];
  let index: number | undefined = stages.length - 1;
  while (index !== undefined && index >= 0) {
    const stage = stages[index];
    if (stage === undefined) break;
    chain.unshift(stage);
    index = parentOf(index);
  }

  const aptPins: Record<string, string> = {};
  const conflicts: string[] = [];
  for (const stage of chain) {
    for (const run of stage.runs) {
      for (const segment of run.split("&&")) {
        if (!/apt-get\s+install\b/.test(segment)) continue;
        for (const word of segment.split(/\s+/)) {
          const pin = /^([a-z0-9][a-z0-9.+-]*)=(\S+)$/.exec(word);
          if (!pin) continue;
          const name = pin[1] ?? "";
          const version = pin[2] ?? "";
          const previous = own(aptPins, name);
          if (previous !== undefined && previous !== version) {
            conflicts.push(`packages.${name} is pinned to ${previous} and to ${version} in ${RENDER_DOCKERFILE}`);
          }
          aptPins[name] = version;
        }
      }
    }
  }
  return { aptPins, unpinnedBases, conflicts };
}

/** The repository's pins, read from the tool contracts, the render Dockerfile and the Blender scripts. */
export function readPins(root: string = REPO, activePackRoot: string = packRoot()): { readonly pins: Pins; readonly problems: readonly string[] } {
  const problems: string[] = [];
  const tools: ToolPin[] = [];
  const debianPins: { readonly contract: string; readonly name: string; readonly version: string }[] = [];
  const toolsDir = join(root, TOOL_CONTRACTS);
  for (const file of readdirSync(toolsDir).filter((name) => name.endsWith(".json")).sort()) {
    const contract = JSON.parse(readFileSync(join(toolsDir, file), "utf8")) as ToolContract;
    if (contract.kind !== "installed" || contract.runsOn?.includes("render") !== true) continue;
    const printed = contract.versionCheck?.expect ?? null;
    const debianPackage = DEBIAN_PACKAGE_URL.exec(contract.versionSource.url)?.[1] ?? null;
    if (printed === null && debianPackage === null) {
      problems.push(`contract ${contract.id} pins no check: it names neither a versionCheck nor a Debian package`);
      continue;
    }
    tools.push({ id: contract.id, printed });
    if (debianPackage !== null) debianPins.push({ contract: contract.id, name: debianPackage, version: contract.version });
  }

  const dockerfile = parseRenderDockerfile(readFileSync(join(root, RENDER_DOCKERFILE), "utf8"));
  problems.push(...dockerfile.unpinnedBases.map((base) => `base: ${base}`), ...dockerfile.conflicts);
  const packages: Record<string, string> = { ...dockerfile.aptPins };
  for (const pin of debianPins) {
    const pinned = own(packages, pin.name);
    if (pinned === undefined) packages[pin.name] = pin.version;
    else if (pinned !== pin.version) {
      problems.push(`packages.${pin.name}: ${RENDER_DOCKERFILE} pins ${pinned}, contract ${pin.contract} pins ${pin.version}`);
    }
  }

  const scripts: Record<string, string> = {};
  const blenderDir = join(activePackRoot, "checks/render/blender");
  for (const name of (existsSync(blenderDir) ? readdirSync(blenderDir) : []).filter((entry) => entry.endsWith(".py")).sort()) {
    const digest = createHash("sha256").update(readFileSync(join(blenderDir, name))).digest("hex");
    scripts[`blender/${name}`] = `sha256:${digest}`;
  }
  return { pins: { tools, packages, scripts }, problems };
}

/** The versions file that /opt/render/check-tools prints. Throws when a section is missing or holds a non-string. */
export function parseVersions(text: string): ToolVersions {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) throw new Error("the file is not a JSON object");
  const sections = value as Record<string, unknown>;
  return { tools: stringMap(sections.tools, "tools"), packages: stringMap(sections.packages, "packages"), scripts: stringMap(sections.scripts, "scripts") };
}

/** The check for one versions file against the repository at `root`. Throws when the repository's pins cannot be read. */
export function checkVersions(versionsText: string, root: string = REPO): CheckResult {
  const versions = parseVersions(versionsText);
  const { pins, problems } = readPins(root);
  const findings = [...problems, ...compareVersions(versions, pins)];
  if (findings.length > 0) return { status: 1, lines: findings };
  const packageCount = Object.keys(pins.packages).length;
  const scriptCount = Object.keys(pins.scripts).length;
  return { status: 0, lines: [`ok: ${pins.tools.length} tools, ${packageCount} packages and ${scriptCount} scripts match their pins`] };
}

/** checkVersions for a file path. An unreadable or malformed file, or an unreadable repository, fails the check. */
export function runCheck(versionsFile: string, root: string = REPO): CheckResult {
  try {
    return checkVersions(readFileSync(versionsFile, "utf8"), root);
  } catch (error) {
    return { status: 1, lines: [`cannot check ${versionsFile}: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

/** The value a record holds under its own key. Inherited names such as "constructor" are absent. */
function own(record: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function stringMap(section: unknown, name: string): Readonly<Record<string, string>> {
  if (typeof section !== "object" || section === null || Array.isArray(section)) throw new Error(`${name} is not an object`);
  for (const [key, value] of Object.entries(section)) {
    if (typeof value !== "string") throw new Error(`${name}.${key} is not a string`);
  }
  return section as Record<string, string>;
}

/** Instructions with their continuation lines joined, so a RUN that spans lines is one instruction. */
function logicalInstructions(text: string): Instruction[] {
  const instructions: Instruction[] = [];
  let open: { line: number; words: string[] } | null = null;
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (open === null) {
      if (line === "" || line.startsWith("#")) continue;
      open = { line: index + 1, words: [] };
    }
    const continued = line.endsWith("\\");
    open.words.push(...(continued ? line.slice(0, -1) : line).split(/\s+/).filter((word) => word !== ""));
    if (!continued) {
      instructions.push(open);
      open = null;
    }
  }
  if (open !== null) instructions.push(open);
  return instructions;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args[0];
  if (file === undefined || args.length !== 1) {
    console.error("usage: bun scripts/studio/check-tool-versions.ts <versions.json>");
    process.exitCode = 2;
  } else {
    const result = runCheck(file);
    for (const line of result.lines) console.log(line);
    process.exitCode = result.status;
  }
}
