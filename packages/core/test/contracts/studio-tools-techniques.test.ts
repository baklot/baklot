import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { STUDIO_TOOL_SCHEMA_SHA256, validateStudioTool, type StudioTool, type StudioToolSource } from "../../src/studio/tool.ts";
import { STUDIO_TOOL_COMMAND_SET_SCHEMA_SHA256, validateStudioToolCommandReferences, validateStudioToolCommandSet } from "../../src/studio/tool-command.ts";
import { STUDIO_TECHNIQUE_SCHEMA_SHA256, validateStudioTechnique } from "../../src/studio/technique.ts";
import { STUDIO_GUARANTEES_SCHEMA_SHA256, validateStudioGuarantees } from "../../src/studio/guarantees.ts";
import { STUDIO_RENDER_JOB_SCHEMA_SHA256, validateStudioRenderJob, validateStudioRenderOutcome } from "../../src/studio/render-job.ts";
import { STUDIO_TECHNIQUE_RUN_SCHEMA_SHA256, validateStudioTechniqueRun } from "../../src/studio/technique-run.ts";
import { readHouseContent } from "../house-pack.ts";
import { readJson, repoPath } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

const commandResult = validateStudioToolCommandSet(readJson("contracts/studio/tool-commands/l-agents.json"));
if (!commandResult.valid) throw new Error(JSON.stringify(commandResult.failures));
const commands = commandResult.value.commands;
runMirrorAgreement("contracts/studio/tool.schema.json", zodMirror(validateStudioTool), STUDIO_TOOL_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/tool-command-set.schema.json", zodMirror(validateStudioToolCommandSet), STUDIO_TOOL_COMMAND_SET_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/technique.schema.json", zodMirror(validateStudioTechnique), STUDIO_TECHNIQUE_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/guarantees.schema.json", zodMirror(validateStudioGuarantees), STUDIO_GUARANTEES_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/render-job.schema.json", zodMirror((v) => validateStudioRenderJob(v, commands), { "#/$defs/outcome": validateStudioRenderOutcome }), STUDIO_RENDER_JOB_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/technique-run.schema.json", zodMirror(validateStudioTechniqueRun), STUDIO_TECHNIQUE_RUN_SCHEMA_SHA256);

type Source = { url: string; path: string; sha256: string; readAt: string };
type Fact = { id: string; version: string; license: string; versionSources: string[]; licenseSources: string[]; quotes: { source: string; text: string }[]; artifacts: { filename: string; url: string; digest: string }[] };
const researchPath = "docs/plans/studio-application/research/tools/";
const research = readJson(researchPath + "sources.json") as { sources: Record<string, Source>; tools: Fact[] };
const expectedSpdx: Record<string, string> = { ffmpeg: "GPL-2.0-or-later", ffprobe: "GPL-2.0-or-later", whisper: "MIT", tesseract: "Apache-2.0", blender: "GPL-3.0-or-later", remotion: "LicenseRef-Remotion", imagemagick: "ImageMagick", potrace: "GPL-2.0-or-later", opencv: "Apache-2.0 AND BSD-3-Clause", numpy: "BSD-3-Clause", pillow: "HPND", python: "PSF-2.0", "whisper-large-v3-turbo-q5_0": "MIT", "whisper-silero-v5.1.2": "MIT", "tesseract-ocr-eng": "Apache-2.0", "tesseract-ocr-osd": "Apache-2.0", libxi6: "LicenseRef-Debian-libxi6", libxxf86vm1: "LicenseRef-Debian-libxxf86vm1", libxfixes3: "LicenseRef-Debian-libxfixes3", libxrender1: "LicenseRef-Debian-libxrender1", libxkbcommon0: "LicenseRef-Debian-libxkbcommon0", libsm6: "LicenseRef-Debian-libsm6", libgl1: "LicenseRef-Debian-libgl1", "remotion-bundler": "LicenseRef-Remotion", "remotion-renderer": "LicenseRef-Remotion" };
const readTool = (id: string): StudioTool => {
  const parsed = validateStudioTool(readJson(`contracts/studio/tools/${id}.json`));
  if (!parsed.valid) throw new Error(JSON.stringify(parsed.failures));
  return parsed.value;
};
function sourceMatches(source: StudioToolSource, ids: string[], expectedRecord: string): boolean {
  if (source.record !== researchPath + expectedRecord + ".md" || !existsSync(repoPath(source.record))) return false;
  return ids.some((id) => {
    const found = research.sources[id];
    if (!found || source.url !== found.url || source.read !== found.readAt || source.digest !== "sha256:" + found.sha256) return false;
    const bytes = readFileSync(repoPath(researchPath + found.path));
    return source.digest === "sha256:" + createHash("sha256").update(bytes).digest("hex") && bytes.toString("utf8").includes(source.quote);
  });
}
function exactSourcedVersion(fact: Fact): string | null {
  const debian = /^Debian \S+(?: amd64)? \S+ ([^;\s]+)(?:; .+)?$/.exec(fact.version);
  if (debian) return debian[1]!;
  const model = /^ggml-[^ ]+\.bin at repository revision ([a-f0-9]{40})$/.exec(fact.version);
  if (model) return model[1]!;
  const blender = /^(\d+(?:\.\d+)+) LTS, Linux x64$/.exec(fact.version);
  if (blender) return blender[1]!;
  const version = /^(?:@remotion\/(?:bundler|renderer) )?(v?\d+(?:\.\d+)+)$/.exec(fact.version);
  return version?.[1] ?? null;
}
function evidenceMatches(tool: StudioTool): boolean {
  const fact = research.tools.find((t) => t.id === tool.id);
  if (!fact || !existsSync(repoPath(tool.commercialUse.source)) || tool.commercialUse.source !== researchPath + tool.id + ".md") return false;
  if (tool.kind !== "installed") return tool.licence === null;
  if (!tool.licence || !tool.versionSource || tool.licence.spdx !== expectedSpdx[tool.id] || tool.licence.words !== fact.license || tool.version !== exactSourcedVersion(fact) || tool.versionSource.quote !== tool.version) return false;
  if (!fact.quotes.some((q) => q.text === tool.licence!.source.quote) || !sourceMatches(tool.licence.source, fact.licenseSources, tool.id) || !sourceMatches(tool.versionSource, fact.versionSources, tool.id)) return false;
  if (JSON.stringify(tool.artifacts) !== JSON.stringify(fact.artifacts.map((a) => ({ name: a.filename, url: a.url, digest: "sha256:" + a.digest })))) return false;
  return tool.dependencies.every((dep) => {
    const d = research.tools.find((t) => t.id === dep.name);
    return !!d && dep.spdx === expectedSpdx[dep.name] && dep.version === exactSourcedVersion(d) && dep.versionSource.quote === dep.version && d.quotes.some((q) => q.text === dep.source.quote) && sourceMatches(dep.source, d.licenseSources, dep.name) && sourceMatches(dep.versionSource, d.versionSources, dep.name) && JSON.stringify(dep.artifacts) === JSON.stringify(d.artifacts.map((a) => ({ name: a.filename, url: a.url, digest: "sha256:" + a.digest })));
  });
}

describe("studio tool and technique records", () => {
  const tools = readdirSync(repoPath("contracts/studio/tools")).filter((n) => n.endsWith(".json")).sort().map((name) => readTool(name.slice(0, -5)));
  test("every tool agrees with its committed version and licence evidence", () => {
    for (const tool of tools) expect(evidenceMatches(tool), tool.id).toBe(true);
  });
  test("version, licence, and source digest disagreements are rejected", () => {
    const tool = readTool("ffmpeg");
    if (!tool.licence || !tool.versionSource) throw new Error("ffmpeg needs sources");
    expect(evidenceMatches({ ...tool, version: "wrong" })).toBe(false);
    expect(evidenceMatches({ ...tool, licence: { ...tool.licence, spdx: "MIT" } })).toBe(false);
    expect(evidenceMatches({ ...tool, versionSource: { ...tool.versionSource, digest: `sha256:${"0".repeat(64)}` } })).toBe(false);
    expect(evidenceMatches({ ...tool, commercialUse: { ...tool.commercialUse, source: "missing.md" } })).toBe(false);
    const whisper = readTool("whisper");
    const dependency = whisper.dependencies[0]!;
    expect(evidenceMatches({ ...whisper, dependencies: [{ ...dependency, spdx: "GPL-3.0-only" }, ...whisper.dependencies.slice(1)] })).toBe(false);
  });
  test("a partial sourced tool version is refused", () => {
    const tool = readTool("ffmpeg");
    if (!tool.versionSource) throw new Error("ffmpeg needs a version source");
    expect(evidenceMatches({ ...tool, version: "7" })).toBe(false);
    expect(evidenceMatches({ ...tool, version: "7.1" })).toBe(false);
    expect(evidenceMatches({ ...tool, version: "7", versionSource: { ...tool.versionSource, quote: "7" } })).toBe(false);
  });
  test("a partial sourced dependency version is refused", () => {
    const whisper = readTool("whisper");
    const dependency = whisper.dependencies[0]!;
    expect(evidenceMatches({ ...whisper, dependencies: [{ ...dependency, version: dependency.version.slice(0, 8) }, ...whisper.dependencies.slice(1)] })).toBe(false);
    expect(evidenceMatches({ ...whisper, dependencies: [{ ...dependency, version: dependency.version.slice(0, 8), versionSource: { ...dependency.versionSource, quote: dependency.version.slice(0, 8) } }, ...whisper.dependencies.slice(1)] })).toBe(false);
  });
  test("inspection image installs the recorded package versions and model digests", () => {
    const image = readFileSync(repoPath("packages/bridge/inspection-worker.Dockerfile"), "utf8");
    for (const id of ["ffmpeg", "tesseract"]) {
      const tool = readTool(id);
      expect(image.includes((id === "tesseract" ? "tesseract-ocr" : id) + "=" + tool.version)).toBe(true);
    }
    const whisper = readTool("whisper");
    expect(whisper.executables).toEqual(["whisper-cli", "whisper-vad-speech-segments"]);
    for (const executable of whisper.executables) expect(image.includes(`/usr/local/bin/${executable}`)).toBe(true);
    expect(image.includes("tags/" + whisper.version + ".tar.gz")).toBe(true);
    for (const artifact of [...whisper.artifacts, ...whisper.dependencies.flatMap((d) => d.artifacts)]) expect(image.includes(artifact.digest.slice(7))).toBe(true);
    for (const dep of readTool("tesseract").dependencies) expect(image.includes(dep.name + "=" + dep.version)).toBe(true);
  });
  test("a command naming an unregistered tool is refused", () => {
    expect(validateStudioToolCommandReferences(commandResult.value, tools).valid).toBe(true);
    const bad = structuredClone(commandResult.value);
    bad.commands[0]!.tool = "unknown-tool";
    expect(validateStudioToolCommandReferences(bad, tools).valid).toBe(false);
  });
  test("a registered tool cannot run another tool's executable", () => {
    const bad = structuredClone(commandResult.value);
    bad.commands[0]!.argv[0] = "whisper-cli";
    expect(validateStudioToolCommandSet(bad).valid).toBe(true);
    expect(validateStudioToolCommandReferences(bad, tools).valid).toBe(false);
  });
  test("inherited object names cannot bypass command parameter declarations", () => {
    const bad = structuredClone(commandResult.value);
    bad.commands[0]!.argv.push({ param: "constructor" });
    expect(validateStudioToolCommandSet(bad).valid).toBe(false);
    const job = readJson("contracts/studio/render-job/valid-job.json") as { params: Record<string, unknown> };
    expect(validateStudioRenderJob({ ...job, params: { ...job.params, constructor: "unexpected" } }, commands).valid).toBe(false);
  });
  test("render inputs reject option-shaped file names", () => {
    const fixture = readJson("contracts/studio/render-job/invalid-option-input.json") as Record<string, unknown>;
    expect(validateStudioRenderJob({ ...fixture, params: { input: "audio.wav" } }, commands).valid).toBe(true);
    const result = validateStudioRenderJob(fixture, commands);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.failures.some((failure) => failure.field === "params.input")).toBe(true);
  });
  test("render outputs reject option-shaped file names", () => {
    const fixture = readJson("contracts/studio/render-job/invalid-option-output.json") as Record<string, unknown>;
    expect(validateStudioRenderJob({ ...fixture, params: { input: "audio.wav", output: "transcript" } }, commands).valid).toBe(true);
    const result = validateStudioRenderJob(fixture, commands);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.failures.some((failure) => failure.field === "params.output")).toBe(true);
  });
  test("file parameters accept only safe literal names", () => {
    const fixture = readJson("contracts/studio/render-job/valid-job.json") as Record<string, unknown>;
    for (const name of ["", ".", "..", "-version", "/tmp/input", "part/file", "part\\file", "\0bad", "a\u001f", "a\u007f", "a\u0085"]) {
      for (const key of ["input", "output"]) {
        const params = { input: "audio.wav", output: "transcript", [key]: name };
        const result = validateStudioRenderJob({ ...fixture, params }, commands);
        expect(result.valid).toBe(false);
        if (!result.valid) expect(result.failures.some((failure) => failure.field === `params.${key}`)).toBe(true);
      }
    }
    expect(validateStudioRenderJob({ ...fixture, params: { input: "音声.wav", output: "transcript.json" } }, commands).valid).toBe(true);
  });
  test("editorial commands allow their longer timeout and validate time strings", () => {
    const original = commands.find((entry) => entry.tool === "whisper" && entry.id === "transcribe");
    if (!original) throw new Error("missing command");
    const editorial = {
      ...original,
      timeoutMs: 1800000,
      argv: [...original.argv, { param: "start" }],
      params: { ...original.params, start: { kind: "time" as const, pattern: "^[0-9]+\\.[0-9]{6}$", min: null, max: null } },
    };
    expect(validateStudioToolCommandSet({ schemaVersion: 1, lane: "l-edit", commands: [editorial] }).valid).toBe(true);
    const job = readJson("contracts/studio/render-job/valid-job.json") as { params: Record<string, unknown> };
    expect(validateStudioRenderJob({ ...job, params: { ...job.params, start: "1.000000" } }, [editorial]).valid).toBe(true);
    expect(validateStudioRenderJob({ ...job, params: { ...job.params, start: "1.0" } }, [editorial]).valid).toBe(false);
  });
  test("transcription declarations match the four invoked argument arrays", () => {
    const byId = (id: string) => {
      const found = commands.find((entry) => entry.tool + "/" + entry.id === id);
      if (!found) throw new Error("missing command " + id);
      return found.argv.map((arg) => typeof arg === "string" ? arg : ({ input: "in.wav", output: "out", format: "mp3" } as Record<string, string>)[arg.param]);
    };
    expect(byId("ffmpeg/transcribe-audio")).toEqual(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mp3", "-i", "in.wav", "-map", "0:a:0", "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-fs", "536870912", "-f", "wav", "-y", "out"]);
    expect(byId("whisper/version")).toEqual(["whisper-cli", "--version"]);
    expect(byId("whisper/transcribe")).toEqual(["whisper-cli", "-m", "/opt/whisper/ggml-large-v3-turbo-q5_0.bin", "-f", "in.wav", "-ojf", "-of", "out", "-np", "--suppress-nst", "-mc", "0", "-l", "auto"]);
    expect(byId("whisper/vad-speech-segments")).toEqual(["whisper-vad-speech-segments", "-vm", "/opt/whisper/ggml-silero-v5.1.2.bin", "-f", "in.wav", "-np"]);
  });
  test("frame match names its instrument and stays distinct from admission", () => {
    const result = validateStudioGuarantees(readHouseContent("guarantees.json"));
    if (!result.valid) throw new Error(JSON.stringify(result.failures));
    expect(result.value.guarantees["starts-on-still"].says).toBe("The shot starts on the still you approved.");
    expect(result.value.guarantees["starts-on-still"].checkedBy).toEqual({ kind: "instrument", id: "technique-starts-on-still" });
  });
});
