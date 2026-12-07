import { mock } from "bun:test";
import { resolve } from "node:path";
import * as tools from "../../pipeline/src/hosted/studio/tools.ts";
import { renderFixtureRegistry } from "./render-fixture-registry.ts";

mock.module(resolve(import.meta.dir, "../../pipeline/src/hosted/studio/tools.ts"), () => ({ ...tools, loadStudioToolRegistry: renderFixtureRegistry }));
