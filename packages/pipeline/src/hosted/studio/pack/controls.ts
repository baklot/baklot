import { statSync } from "node:fs";
import { join } from "node:path";
import { packRoot } from "../pack-link.ts";
import { StudioPackInvalidError } from "./api.ts";

/**
 * The controls directory of the pack rooted at `root`: document control sets, `candidates/`, `media/`, `confirmations/` and
 * `confirmers.json`. A pack with no controls directory is refused, never read as an empty one.
 */
export function studioPackControlsDir(root: string): string {
 const dir = join(root, "controls");
 let isDirectory = false;
 try { isDirectory = statSync(dir).isDirectory(); }
 catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
 if (!isDirectory) throw new StudioPackInvalidError(`the pack has no controls directory at ${dir}`);
 return dir;
}

/** The linked pack's controls directory. Read when called, never when this module loads. */
export function packControlsDir(): string {
 return studioPackControlsDir(packRoot());
}
