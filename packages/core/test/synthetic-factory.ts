import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A disposable, synthetic factory for testing the public pipeline loader. */
export function createSyntheticFactory(): { path: string; cleanup: () => void } {
 const path = mkdtempSync(join(tmpdir(), "baklot-factory-"));
 writeFileSync(join(path, "FACTORY.md"), "---\nname: film\ndescription: Synthetic test factory\ndefault_rubric_pack: film\n---\n# Fixture\n");
 for (const [slug, artifact, gates] of [
  ["intent", "intent.json", ["plan", "board", "greenlight", "animatic", "screening"]],
  ["produce", "cut_manifest.json", ["technical", "review", "assembly"]],
  ["deliver", "delivery_manifest.json", ["package"]],
 ] as const) {
  const station = join(path, "stations", slug);
  mkdirSync(join(station, "workers"), { recursive: true });
  writeFileSync(join(station, "STATION.md"), `---\nname: ${slug}\nlabel: ${slug}\ndescription: Synthetic station\nkills: fixture\nlocked_artifact: ${artifact}\nworkers: [maker, challenger, resolver]\ngates: [${gates.join(", ")}]\n---\n# Fixture\n`);
  for (const worker of ["maker", "challenger", "resolver"]) writeFileSync(join(station, "workers", `${worker}.md`), `---\nname: ${worker}\nterminal: ${worker === "resolver"}\n---\n# Fixture\n`);
 }
 return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}
