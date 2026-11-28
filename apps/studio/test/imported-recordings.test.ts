import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { writeImportedProduction, type ImportedProductionInput, type ImportedRecordInput } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
import { IMPORTED_RECORDING_HOLD_REASON } from "../../../packages/pipeline/src/hosted/studio/imported-recordings.ts";
import type { StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { createStudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { createStudioRequestListener } from "../server/app.ts";
import { signIn } from "./agent-support.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

/**
 * Imported recordings are held unplayable until their consent is checked here: the page says why, and the real media route does not serve
 * their bytes. Images and documents of the same import are unaffected.
 */
const ACCOUNT = "acct-imported-recordings";
const db = new MemoryStateDatabase();
const cacheDir = mkdtempSync(join(tmpdir(), "imported-recordings-"));
const store = createStudioMediaStore({ db, bucket: "imported-recordings", driver: new MemoryGcsStorageDriver(), cacheDir, probe: async () => ({ durationSeconds: 2 }) });
// The route reads only the store; the review tool is not used by it.
const media = { store } as unknown as StudioMediaRuntime;
const deps = testDeps({ db, media });
let server: Server;
let port = 0;
let cookie = "";
let productionId = "";

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const shaOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const picture = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...bytesOf("a png, but kept as one")]);
const sound = new Uint8Array([...bytesOf("RIFF"), 0, 0, 0, 0, ...bytesOf("WAVE"), ...bytesOf("a wav, but kept as one")]);
// An MP4 container under an image label: what an unchecked sidecar can say.
const disguisedBytes = new Uint8Array([0, 0, 0, 24, ...bytesOf("ftyp"), ...bytesOf("isom"), ...bytesOf("a disguised recording")]);

const record = (name: string, kind: "image" | "audio", mediaType: string, bytes: Uint8Array): ImportedRecordInput => ({
  name, kind, mediaType, bytes, sha256: shaOf(bytes), size: bytes.byteLength, source: `exports/${name}`, recordedAt: null, content: null, durationSeconds: kind === "audio" ? 2 : null,
  summary: `${name} from the earlier production.`, views: [{ stageId: "brief", blocks: [] }], acceptance: null, checks: [], costMicros: null,
});
const state: ImportedProductionInput["state"] = {
  hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
  import: {
    source: { kind: "earlier-engine", exportId: "20261120T101500Z", sourceKind: "hosted", sourceId: "plan-one", accountEmail: "owner@example.com" }, sourceDigest: `sha256:${"e".repeat(64)}`,
    importedAt: "2026-11-14T10:00:00.000Z", importedBy: { kind: "system", component: "import" }, importId: "imp-recordings", costMicros: null, costs: [],
  },
  form: "film", story: null, medium: "picture", recordedAs: null,
};

const get = (path: string) => loopbackRequest(port, { method: "GET", path, headers: { cookie } });

beforeAll(async () => {
  server = createServer(createStudioRequestListener(deps));
  port = await listenLoopback(server);
  cookie = (await signIn(deps, ACCOUNT)).cookie;
  productionId = (await writeImportedProduction(db, {
    owner: { kind: "person", accountId: ACCOUNT }, title: "Recordings", state, media: store,
    records: [record("A picture", "image", "image/png", picture), record("A narration", "audio", "audio/wav", sound), record("A disguised recording", "image", "image/png", disguisedBytes)],
  }, { clock: () => Date.now(), dryRun: false })).productionId;
});

afterAll(async () => {
  await closeServer(server);
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("an imported recording", () => {
  test("is listed with the reason it cannot be played, and no player", async () => {
    const view = JSON.parse((await get(`/api/studio/productions/${productionId}/stages/brief`)).body) as { made: { blocks: { type: string; records?: { name: string; media: unknown; playbackHold: string | null; held: boolean }[] }[] } };
    const records = view.made.blocks.find((block) => block.type === "records")?.records ?? [];
    const byName = Object.fromEntries(records.map((item) => [item.name, item]));
    expect(byName["A narration"]).toMatchObject({ held: true, media: null, playbackHold: IMPORTED_RECORDING_HOLD_REASON });
    expect(IMPORTED_RECORDING_HOLD_REASON).toBe("This recording came from an earlier production and its consent has not been checked here.");
    expect(byName["A picture"]).toMatchObject({ held: true, playbackHold: null });
    expect(byName["A picture"]!.media).not.toBeNull();
  });

  test("is not served by the media route, while an image of the same import is", async () => {
    const audio = await get(`/api/studio/productions/${productionId}/stages/brief/media/${shaOf(sound)}`);
    expect(audio.status).not.toBe(200);
    expect(audio.body).not.toContain("a wav, but kept as one");
    const image = await get(`/api/studio/productions/${productionId}/stages/brief/media/${shaOf(picture)}`);
    expect(image.status).toBe(200);
    expect(image.body.endsWith("a png, but kept as one")).toBe(true);
  });

  test("a recording labelled as an image is named only: its bytes are checked, not its label", async () => {
    const view = JSON.parse((await get(`/api/studio/productions/${productionId}/stages/brief`)).body) as { made: { blocks: { type: string; records?: { name: string; media: unknown; summary: string; held: boolean }[] }[] } };
    const disguised = view.made.blocks.find((block) => block.type === "records")?.records?.find((item) => item.name === "A disguised recording");
    expect(disguised).toMatchObject({ held: false, media: null });
    expect(disguised?.summary).toBe("The studio does not keep this file: its bytes are not image/png.");
    const served = await get(`/api/studio/productions/${productionId}/stages/brief/media/${shaOf(disguisedBytes)}`);
    expect(served.status).not.toBe(200);
    expect(served.body).not.toContain("a disguised");
  });
});
