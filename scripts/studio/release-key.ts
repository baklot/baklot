import { studioReleaseKey } from "./live-facts.ts";

/** Prints the release key this checkout's sweep records its refresh cursor under. The deploy passes it to verify-sweep.ts. */
if (import.meta.main) process.stdout.write(`${studioReleaseKey()}\n`);
