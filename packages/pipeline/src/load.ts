import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  ORDERED_STATION_SLUGS,
  type PipelineSpec,
  type ScaleGuidance,
  type StationSlug,
  type StationSpec,
  validatePassLoop,
} from "./schema.ts";
import { DECLARED_GATES, isDeclaredGate } from "./gates.ts";

/**
 * Pipeline problem describing why a factory or station failed validation.
 *
 * Lesson learned: The error contract matters more than the happy path.
 * A factory that is present but invalid must report WHY, naming the file,
 * the field, and the reason. It must never collapse to "not found" or "unknown factory".
 *
 * In an earlier engine, an unquoted YAML scalar containing a colon-space was
 * swallowed and collapsed into "unknown factory: film" by a loader that collapsed
 * parse errors into a None/empty result. That defect cost a full debugging cycle.
 * Every error here reports the exact file path, the affected field, and a
 * descriptive reason explaining what failed and how to remediate it.
 */
export interface PipelineProblem {
  /** Path to the file or directory that caused the problem */
  readonly file: string;
  /** Name of the field that was invalid, missing, or malformed */
  readonly field: string;
  /** Detailed reason explaining the failure */
  readonly reason: string;
}

export type PipelineLoadResult =
  | { readonly ok: true; readonly spec: PipelineSpec }
  | { readonly ok: false; readonly problems: readonly PipelineProblem[] };

export interface FrontmatterResult {
  readonly data: Record<string, unknown>;
  readonly body: string;
}

/**
 * Parses YAML frontmatter with a line-anchored delimiter match.
 *
 * Delimiters must be on their own line (`---`). Never use a substring split
 * because an inline `---` in the markdown body (e.g. horizontal rules or tables)
 * must not truncate the document.
 */
export function parseFrontmatter(
  raw: string,
  filePath: string
): { ok: true; result: FrontmatterResult } | { ok: false; problem: PipelineProblem } {
  const lines = raw.split(/\r?\n/);

  // Line 0 (ignoring empty leading lines) must be opening `---`
  let startIndex = 0;
  while (startIndex < lines.length && lines[startIndex]!.trim() === "") {
    startIndex++;
  }

  if (startIndex >= lines.length || lines[startIndex]!.trim() !== "---") {
    return {
      ok: false,
      problem: {
        file: filePath,
        field: "frontmatter",
        reason: "Missing opening '---' delimiter on first line",
      },
    };
  }

  // Find the closing `---` line
  let endIndex = -1;
  for (let i = startIndex + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      endIndex = i;
      break;
    }
  }

  if (endIndex === -1) {
    return {
      ok: false,
      problem: {
        file: filePath,
        field: "frontmatter",
        reason: "Missing closing '---' frontmatter delimiter",
      },
    };
  }

  const yamlContent = lines.slice(startIndex + 1, endIndex).join("\n");
  const body = lines.slice(endIndex + 1).join("\n");

  let parsed: unknown;
  try {
    parsed = parseYaml(yamlContent);
  } catch (err: unknown) {
    const message = (err as Error).message || String(err);

    // Check for the recorded trap: unquoted scalar containing a colon-space
    let problematicField = "frontmatter";
    for (const line of yamlContent.split(/\r?\n/)) {
      const match = line.match(/^([a-zA-Z0-9_-]+):\s*([^"'\s].*:\s+.*)$/);
      if (match && match[1]) {
        problematicField = match[1];
        return {
          ok: false,
          problem: {
            file: filePath,
            field: problematicField,
            reason: `YAML parse error: unquoted scalar containing colon-space in field '${problematicField}'. Quote the scalar value: ${message}`,
          },
        };
      }
    }

    return {
      ok: false,
      problem: {
        file: filePath,
        field: problematicField,
        reason: `YAML parse error: ${message}`,
      },
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      problem: {
        file: filePath,
        field: "frontmatter",
        reason: "Expected frontmatter to parse as a YAML mapping/object",
      },
    };
  }

  return {
    ok: true,
    result: {
      data: parsed as Record<string, unknown>,
      body,
    },
  };
}

/**
 * Loads and validates a single station specification from its directory.
 */
export function loadStation(
  stationDir: string,
  expectedSlug: StationSlug
): { ok: true; station: StationSpec } | { ok: false; problems: PipelineProblem[] } {
  const problems: PipelineProblem[] = [];
  const stationMdPath = join(stationDir, "STATION.md");

  if (!existsSync(stationDir)) {
    return {
      ok: false,
      problems: [
        {
          file: stationDir,
          field: "stations",
          reason: `Required station directory does not exist for station '${expectedSlug}': ${stationDir}`,
        },
      ],
    };
  }

  if (!existsSync(stationMdPath)) {
    return {
      ok: false,
      problems: [
        {
          file: stationMdPath,
          field: "stations",
          reason: `Required STATION.md not found for station '${expectedSlug}': ${stationMdPath}`,
        },
      ],
    };
  }

  const raw = readFileSync(stationMdPath, "utf-8");
  const fm = parseFrontmatter(raw, stationMdPath);
  if (!fm.ok) {
    return { ok: false, problems: [fm.problem] };
  }

  const data = fm.result.data;

  // Validate slug / name
  const declaredSlug = data["name"] ?? data["slug"];
  if (typeof declaredSlug !== "string" || declaredSlug.trim() === "") {
    problems.push({
      file: stationMdPath,
      field: "slug",
      reason: `Station must declare 'name' or 'slug' matching '${expectedSlug}'`,
    });
  } else if (declaredSlug.trim() !== expectedSlug) {
    problems.push({
      file: stationMdPath,
      field: "slug",
      reason: `Station slug mismatch: expected '${expectedSlug}', found '${declaredSlug}'`,
    });
  }

  // Validate label
  const label = data["label"];
  if (typeof label !== "string" || label.trim() === "") {
    problems.push({
      file: stationMdPath,
      field: "label",
      reason: "Missing required field: label",
    });
  }

  // Validate description
  const description = data["description"];
  if (typeof description !== "string" || description.trim() === "") {
    problems.push({
      file: stationMdPath,
      field: "description",
      reason: "Missing required field: description",
    });
  }

  // Validate kills
  const kills = data["kills"];
  if (typeof kills !== "string" || kills.trim() === "") {
    problems.push({
      file: stationMdPath,
      field: "kills",
      reason: "Missing required field: kills",
    });
  }

  // Validate locked_artifact
  const lockedArtifact = data["locked_artifact"] ?? data["lockedArtifact"];
  if (typeof lockedArtifact !== "string" || lockedArtifact.trim() === "") {
    problems.push({
      file: stationMdPath,
      field: "locked_artifact",
      reason: "Missing required field: locked_artifact",
    });
  }

  // Validate workers (pass loop invariant: at least 3 workers forming make, challenge, resolve)
  const workersRaw = data["workers"];
  let workersList: string[] = [];
  if (!Array.isArray(workersRaw)) {
    problems.push({
      file: stationMdPath,
      field: "workers",
      reason: "Field 'workers' must be an array of worker role names",
    });
  } else {
    workersList = workersRaw.map(String);
    const passLoop = validatePassLoop(workersList);
    if (!passLoop.valid) {
      problems.push({
        file: stationMdPath,
        field: "workers",
        reason: passLoop.reason ?? "Invalid pass loop worker configuration",
      });
    }

    // Verify each worker has a corresponding markdown file
    for (let i = 0; i < workersList.length; i++) {
      const worker = workersList[i]!;
      const workerMdPath = join(stationDir, "workers", `${worker}.md`);
      if (!existsSync(workerMdPath)) {
        problems.push({
          file: workerMdPath,
          field: "workers",
          reason: `Declared worker '${worker}' has no corresponding prompt file: ${workerMdPath}`,
        });
      } else {
        const workerRaw = readFileSync(workerMdPath, "utf-8");
        const workerFm = parseFrontmatter(workerRaw, workerMdPath);
        if (!workerFm.ok) {
          problems.push(workerFm.problem);
        } else {
          // Terminal worker must declare terminal: true
          if (i === workersList.length - 1) {
            if (workerFm.result.data["terminal"] !== true) {
              problems.push({
                file: workerMdPath,
                field: "terminal",
                reason: `Terminal worker '${worker}' must declare terminal: true in frontmatter`,
              });
            }
          }
        }
      }
    }
  }

  // Extract optional/defaulted arrays
  const inputs = Array.isArray(data["inputs"]) ? data["inputs"].map(String) : [];
  const reviewers = Array.isArray(data["reviewers"]) ? data["reviewers"].map(String) : [];
  const gatesRaw = data["gates"];
  let gates: string[] = [];
  if (gatesRaw !== undefined) {
    if (!Array.isArray(gatesRaw)) {
      problems.push({
        file: stationMdPath,
        field: "gates",
        reason: "Field 'gates' must be an array of gate names",
      });
    } else {
      gates = gatesRaw.map(String);
      for (const gate of gates) {
        if (!isDeclaredGate(gate)) {
          problems.push({
            file: stationMdPath,
            field: "gates",
            reason: `Undeclared gate '${gate}'. Supported gates: ${DECLARED_GATES.join(", ")}`,
          });
        }
      }
    }
  }

  if (data["explorers"] !== undefined) {
    problems.push({
      file: stationMdPath,
      field: "explorers",
      reason: "Field 'explorers' is unsupported; explorer roles have been removed from the engine",
    });
  }

  // Verify each reviewer has a corresponding markdown file
  for (const reviewer of reviewers) {
    const reviewerMdPath = join(stationDir, "reviewers", `${reviewer}.md`);
    if (!existsSync(reviewerMdPath)) {
      problems.push({
        file: reviewerMdPath,
        field: "reviewers",
        reason: `Declared reviewer '${reviewer}' has no corresponding prompt file: ${reviewerMdPath}`,
      });
    } else {
      const reviewerRaw = readFileSync(reviewerMdPath, "utf-8");
      const reviewerFm = parseFrontmatter(reviewerRaw, reviewerMdPath);
      if (!reviewerFm.ok) {
        problems.push(reviewerFm.problem);
      }
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems };
  }

  const station: StationSpec = {
    slug: expectedSlug,
    label: (label as string).trim(),
    description: (description as string).trim(),
    kills: (kills as string).trim(),
    lockedArtifact: (lockedArtifact as string).trim(),
    inputs,
    workers: workersList,
    reviewers,
    gates,
    body: fm.result.body,
  };

  return { ok: true, station };
}

/**
 * Loads and validates a full pipeline factory specification.
 *
 * The factory directory must contain FACTORY.md and the three required station
 * subdirectories under stations/ (intent, produce, deliver).
 */
export function loadPipeline(factoryDir: string): PipelineLoadResult {
  const problems: PipelineProblem[] = [];

  if (!existsSync(factoryDir)) {
    return {
      ok: false,
      problems: [
        {
          file: factoryDir,
          field: "factory",
          reason: `Factory directory does not exist: ${factoryDir}`,
        },
      ],
    };
  }

  const factoryMdPath = join(factoryDir, "FACTORY.md");
  if (!existsSync(factoryMdPath)) {
    return {
      ok: false,
      problems: [
        {
          file: factoryMdPath,
          field: "FACTORY.md",
          reason: `FACTORY.md not found in factory directory: ${factoryDir}`,
        },
      ],
    };
  }

  const raw = readFileSync(factoryMdPath, "utf-8");
  const fm = parseFrontmatter(raw, factoryMdPath);
  if (!fm.ok) {
    return { ok: false, problems: [fm.problem] };
  }

  const data = fm.result.data;

  // Validate factory id / name
  const idRaw = data["id"] ?? data["name"];
  if (typeof idRaw !== "string" || idRaw.trim() === "") {
    problems.push({
      file: factoryMdPath,
      field: "id",
      reason: "Missing required field: id or name",
    });
  }

  // Validate description
  const descriptionRaw = data["description"];
  if (typeof descriptionRaw !== "string" || descriptionRaw.trim() === "") {
    problems.push({
      file: factoryMdPath,
      field: "description",
      reason: "Missing required field: description",
    });
  }

  // Default rubric pack
  const rubricPackRaw = data["default_rubric_pack"] ?? data["rubric_pack"] ?? idRaw ?? "film";
  const defaultRubricPack = String(rubricPackRaw).trim();

  // Scale guidance
  let scaleGuidance: ScaleGuidance = {
    spot: "Shot (6 to 18 shots total in a single scene)",
    episode: "Scene (15 to 40 scenes per episode)",
    feature: "Sequence (8 to 16 sequences covering 60 to 120 scenes)",
  };

  const scaleRaw = data["scale"] ?? data["scale_guidance"];
  if (typeof scaleRaw === "object" && scaleRaw !== null && !Array.isArray(scaleRaw)) {
    const rec = scaleRaw as Record<string, unknown>;
    scaleGuidance = {
      spot: typeof rec["spot"] === "string" ? rec["spot"].trim() : scaleGuidance.spot,
      episode: typeof rec["episode"] === "string" ? rec["episode"].trim() : scaleGuidance.episode,
      feature: typeof rec["feature"] === "string" ? rec["feature"].trim() : scaleGuidance.feature,
    };
  }
  if (data["fix_workers"] !== undefined) {
    problems.push({
      file: factoryMdPath,
      field: "fix_workers",
      reason: "Field 'fix_workers' is unsupported; fix workers have been removed from factory definition",
    });
  }

  if (data["reflections"] !== undefined) {
    problems.push({
      file: factoryMdPath,
      field: "reflections",
      reason: "Field 'reflections' is unsupported; reflections have been removed from factory definition",
    });
  }

  if (data["reviewers"] !== undefined) {
    problems.push({
      file: factoryMdPath,
      field: "reviewers",
      reason: "Factory-level 'reviewers' is unsupported; reviewers must be declared per station",
    });
  }

  if (data["explorers"] !== undefined) {
    problems.push({
      file: factoryMdPath,
      field: "explorers",
      reason: "Field 'explorers' is unsupported; explorer roles have been removed from the engine",
    });
  }

  const declaredStations = data["stations"];
  if (Array.isArray(declaredStations)) {
    const declaredList = declaredStations.map(String);
    if (
      declaredList.length !== ORDERED_STATION_SLUGS.length ||
      !declaredList.every((s, i) => s === ORDERED_STATION_SLUGS[i])
    ) {
      problems.push({
        file: factoryMdPath,
        field: "stations",
        reason: `FACTORY.md stations list [${declaredList.join(", ")}] does not match methodology order [${ORDERED_STATION_SLUGS.join(", ")}]`,
      });
    }
  }

  // Load all 3 stations in methodology order
  const stationsDir = join(factoryDir, "stations");
  const stations: StationSpec[] = [];

  for (const slug of ORDERED_STATION_SLUGS) {
    const stationDir = join(stationsDir, slug);
    const result = loadStation(stationDir, slug);
    if (!result.ok) {
      problems.push(...result.problems);
    } else {
      stations.push(result.station);
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems };
  }

  const spec: PipelineSpec = {
    id: String(idRaw).trim(),
    description: String(descriptionRaw).trim(),
    stations,
    defaultRubricPack,
    scaleGuidance,
  };

  return { ok: true, spec };
}
