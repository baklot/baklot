import { createHash } from "node:crypto";
import { posix } from "node:path";

export type PackSourceReader = (path: string) => Uint8Array;
const scanners = {
 ts: new Bun.Transpiler({ loader: "ts" }),
 tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** Hash the transitive local imports of a pack or engine entry using stable namespace keys. */
export function importClosure(module: string, read: PackSourceReader): Record<string, string> {
 const hashes: Record<string, string> = {};
 const pending = [module];
 const decoder = new TextDecoder();
 while (pending.length > 0) {
  const file = pending.pop()!;
  if (Object.hasOwn(hashes, file)) continue;
  const bytes = read(file);
  hashes[file] = createHash("sha256").update(bytes).digest("hex");
  if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
  const scanner = file.endsWith(".tsx") ? scanners.tsx : scanners.ts;
  for (const entry of scanner.scanImports(decoder.decode(bytes))) {
   const specifier = entry.path;
   if (specifier.startsWith(".")) {
    const colon = file.indexOf(":");
    if (colon < 0) throw new Error(`entry lacks a namespace: ${file}`);
    const kind = file.slice(0, colon);
    const target = posix.normalize(posix.join(posix.dirname(file.slice(colon + 1)), specifier));
    if (target === ".." || target.startsWith("../")) throw new Error(`import escapes ${kind} root`);
    pending.push(`${kind}:${target}`);
   } else {
    const alias = /^@baklot\/([^/]+)\/src\/(.+)$/.exec(specifier);
    if (alias) pending.push(`engine:packages/${alias[1]}/src/${alias[2]}`);
   }
  }
 }
 return hashes;
}
