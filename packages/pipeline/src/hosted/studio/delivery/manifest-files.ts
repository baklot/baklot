import { validateCurrentDeliveryManifest } from "../../../../../core/src/studio/documents/delivery-manifest.ts";
import { createHash } from "node:crypto";
import { canonicalStateJson } from "../../state-values.ts";

/** Files described by a validated delivery manifest, without tool or pricing details. */
export function studioDeliveryManifestFiles(content: unknown): { name: string; bytes: number; sha256: string }[] {
 const parsed = validateCurrentDeliveryManifest(content);
 if (!parsed.valid) return [];
 const manifest = parsed.value;
 const bytes = Buffer.from(canonicalStateJson(content), "utf8");
 const files = [
  { name: "delivery-manifest.json", bytes: bytes.length, sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}` },
  { name: manifest.handoff.name, bytes: manifest.handoff.byteCount, sha256: manifest.handoff.digest },
 ];
 for (const output of Object.values(manifest.outputs)) {
  files.push({ name: output.master.artifactId, bytes: output.master.byteCount, sha256: output.master.digest });
  for (const file of output.kind === "picture" ? [output.captions] : [output.transcript, output.chapters]) {
   if (file) files.push({ name: file.name, bytes: file.byteCount, sha256: file.digest });
  }
 }
 return files;
}
