import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAtlasWireFake, type AtlasWireFake } from "../../../packages/providers/test/wire-fakes/atlas.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY, type ElevenLabsWireFake } from "../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import { createFalWireFake, type FalWireFake } from "../../../packages/providers/test/wire-fakes/fal.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY, type GeminiWireFake } from "../../../packages/providers/test/wire-fakes/gemini.ts";
import { createKieWireFake, type KieWireFake } from "../../../packages/providers/test/wire-fakes/kie.ts";
import { createOpenAIWireFake, OPENAI_FAKE_API_KEY, type OpenAIWireFake } from "../../../packages/providers/test/wire-fakes/openai.ts";
import { mountStudioWireFakes } from "../../../packages/providers/test/wire-fakes/mounts.ts";
import { texturedPng } from "./textured-png.ts";
import type { VendorFetch } from "../server/deps.ts";
import fetchPolicies from "../server/media-fetch-policies.json";
import { PAID_ROUTE_PLAN, PAID_PICTURE } from "../proof/paid-plan.ts";
import type { PaidKeyProvider } from "../proof/paid-world.ts";

const exec = promisify(execFile);
export const FAKE_FAL_KEY = "fal-paid-fake-key";
export const FAKE_KIE_KEY = "kie-paid-fake-key";
export const FAKE_ATLAS_KEY = "atlas-paid-fake-key";
/** The keys the fakes accept, by the vault's provider name. */
export const FAKE_KEYS: Readonly<Record<PaidKeyProvider, string>> = {
 fal: FAKE_FAL_KEY, atlasCloud: FAKE_ATLAS_KEY, kie: FAKE_KIE_KEY, elevenLabs: ELEVENLABS_FAKE_API_KEY, openai: OPENAI_FAKE_API_KEY, gemini: GEMINI_FAKE_API_KEY,
};
export const FAKE_FAL_BILL_MICROS = 12_000;

export interface PaidFakes {
 readonly fal: FalWireFake;
 readonly atlas: AtlasWireFake;
 readonly kie: KieWireFake;
 readonly elevenLabs: ElevenLabsWireFake;
 readonly gemini: GeminiWireFake;
 readonly openai: OpenAIWireFake;
 /** The still each image vendor draws, and for each a five-second video whose first frame is that still (or black, for a negative control). */
 readonly stills: { readonly fal: Uint8Array; readonly atlas: Uint8Array };
 readonly videos: { readonly fal: Uint8Array; readonly atlas: Uint8Array };
 readonly network: VendorFetch;
 /** Every request any fake saw, by host, so a test can prove that nothing was sent. */
 sent(): number;
 close(): Promise<void>;
}

async function ffmpeg(args: readonly string[]): Promise<Uint8Array> {
 return new Uint8Array(Buffer.from((await exec("ffmpeg", ["-nostdin", "-v", "error", ...args], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 })).stdout));
}

const hostOf = (input: string | URL | Request): URL => new URL(input instanceof Request ? input.url : String(input));

/** Atlas prices a request with `calculate`; the fake answers a recorded input only, so this answers the plan's own list price for each model. */
function atlasQuote(body: unknown): Response {
 const model = typeof body === "object" && body !== null && "model" in body && typeof body.model === "string" ? body.model : "";
 const planned = PAID_ROUTE_PLAN.find((step) => step.route.provider === "atlasCloud" && (step.model === model || step.model === `atlas:${model}`));
 const price = ((planned?.expectedMicros ?? 20_000) / 1_000_000).toFixed(6);
 return Response.json({ code: 200, msg: "succeed", data: { price, origin_price: price, discount: "100" } });
}

export interface PaidFakeOptions {
 /** The take every video route returns. Default: a video whose first frame is the still. */
 readonly video?: "matching" | "black";
 /** The credits KIE reports each of its tasks consumed. Default 3. */
 readonly kieCredits?: number;
 /** The thinking tokens Gemini reports each read used, on top of its answer: a read that costs more than the studio quoted. Default 0. */
 readonly geminiThoughtsTokens?: number;
}

/** Every vendor the run sends to, as in-process wire fakes behind one fetch, with media the studio's own store can measure. */
export async function createPaidFakes(options: PaidFakeOptions = {}): Promise<PaidFakes> {
 const directory = await mkdtemp(join(tmpdir(), "paid-fakes-"));
 const stills = { fal: texturedPng(PAID_PICTURE.width, PAID_PICTURE.height, 1), atlas: texturedPng(PAID_PICTURE.width, PAID_PICTURE.height, 2) };
 const videoOf = async (name: string, still: Uint8Array): Promise<Uint8Array> => {
  await writeFile(join(directory, `${name}.png`), still);
  return ffmpeg(["-loop", "1", "-i", join(directory, `${name}.png`), "-t", "5", "-r", "24", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
 };
 const black = await ffmpeg(["-f", "lavfi", "-i", `color=c=black:s=${PAID_PICTURE.width}x${PAID_PICTURE.height}:r=24`, "-t", "5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
 const videos = options.video === "black" ? { fal: black, atlas: black } : { fal: await videoOf("fal", stills.fal), atlas: await videoOf("atlas", stills.atlas) };
 const tone = (seconds: number): Promise<Uint8Array> => ffmpeg(["-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", String(seconds), "-f", "mp3", "pipe:1"]);
 const audio = { eleven: await tone(5), atlas: await tone(4), effect: await tone(3), kieMusic: await tone(6) };

 const sized = (still: Uint8Array, seed: number) => (_path: string, width: number, height: number): Uint8Array => width === PAID_PICTURE.width && height === PAID_PICTURE.height ? still : texturedPng(width, height, seed);
 const fal = createFalWireFake({ apiKey: FAKE_FAL_KEY, statusScript: ["COMPLETED"], imageBytes: sized(stills.fal, 1) });
 const atlas = createAtlasWireFake({ imageBytes: sized(stills.atlas, 2), syntheticAudio: true, videoPriceDollars: 0.5 });
 const kie = createKieWireFake({ apiKey: FAKE_KIE_KEY, steps: [{ state: "success" }], outputBytes: videos.fal, creditsConsumed: options.kieCredits ?? 3 });
 const elevenLabs = createElevenLabsWireFake();
 // The reads answer in the one shape the run asks for. The OpenAI read is refused before any send (no sourced image rate), so its fake keeps its default.
 const gemini = createGeminiWireFake({ answerText: JSON.stringify({ summary: "a paper boat on a pond" }), ...(options.geminiThoughtsTokens === undefined ? {} : { thoughtsTokens: options.geminiThoughtsTokens }) });
 const openai = createOpenAIWireFake();
 let sent = 0;
 const base = mountStudioWireFakes({ fal, atlasCloud: { fetch: atlasFetch }, kie: { fetch: kieFetch }, elevenLabs: { fetch: elevenLabsFetch }, openai, gemini });
 async function kieFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const response = await kie.fetch(input, init);
  if ((init?.method ?? "GET") !== "GET" || !response.ok || !hostOf(input).pathname.endsWith(".mp3")) return response;
  return new Response(new Uint8Array(audio.kieMusic), { status: 200, headers: { "content-type": "audio/mpeg" } });
 }
 async function atlasFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = hostOf(input);
  if (url.pathname === "/api/v1/model/calculate" && (init?.method ?? "GET") === "POST") return atlasQuote(JSON.parse(String(init?.body ?? "{}")) as unknown);
  const response = await atlas.fetch(input, init);
  if ((init?.method ?? "GET") !== "GET" || url.hostname === "api.atlascloud.ai" || !response.ok) return response;
  if (url.pathname.endsWith(".mp4")) return new Response(new Uint8Array(videos.atlas), { status: 200, headers: { "content-type": "video/mp4" } });
  if (url.pathname.endsWith(".mp3")) return new Response(new Uint8Array(audio.atlas), { status: 200, headers: { "content-type": "audio/mpeg" } });
  return response;
 }
 async function elevenLabsFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const response = await elevenLabs.fetch(input, init);
  const target = hostOf(input);
  if (!response.ok || init?.method !== "POST") return response;
  const bytes = target.pathname.startsWith("/v1/text-to-speech/") ? audio.eleven : target.pathname.startsWith("/v1/sound-generation") ? audio.effect : null;
  if (bytes === null) return response;
  const headers = new Headers(response.headers);
  headers.set("content-length", String(bytes.byteLength));
  return new Response(new Uint8Array(bytes), { status: response.status, headers });
 }
 const network: VendorFetch = async (input, init) => {
  sent++;
  const url = hostOf(input);
  if (url.hostname === "api.fal.ai") {
   if ((init?.method ?? "GET") !== "GET" || url.pathname !== "/v1/models/billing-events" || new Headers(init?.headers).get("authorization") !== `Key ${FAKE_FAL_KEY}`) throw new Error("unexpected fal billing request");
   const id = url.searchParams.get("request_id");
   return Response.json({ billing_events: fal.jobs.some((job) => job.requestId === id) ? [{ request_id: id, cost_total: FAKE_FAL_BILL_MICROS / 1_000_000 }] : [], has_more: false });
  }
  return base(input, init);
 };
 return {
  fal, atlas, kie, elevenLabs, gemini, openai, stills, videos, network,
  sent: () => sent,
  close: () => rm(directory, { recursive: true, force: true }),
 };
}

interface InjectedPolicies {
 readonly policies: Record<string, unknown>;
 readonly routes: { readonly endpointId: string; readonly operationClass: string; readonly policy: string; readonly types: readonly string[] }[];
}
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
const VIDEO_TYPES = ["video/mp4"] as const;
const AUDIO_TYPES = ["audio/mpeg", "audio/wav"] as const;

/**
 * The fetch-policy rows the sourced table will hold once every route's result host is sourced (W1-PROV), for these fakes' result
 * hosts: the checked-in table has one row, so a composition on fakes needs the rest. They are added to the imported table in place
 * and removed by the function this returns, so no other test sees them.
 */
export function injectPaidFetchPolicies(): () => void {
 const table = fetchPolicies as unknown as InjectedPolicies;
 const policiesBefore = { ...table.policies };
 const routesBefore = [...table.routes];
 const sources: readonly never[] = [];
 table.policies["studio.atlas"] = { hosts: ["atlas-media.oss-us-west-1.aliyuncs.com", "atlas-output.fake.invalid"], maxBytes: 536_870_912, types: [...IMAGE_TYPES, ...VIDEO_TYPES, ...AUDIO_TYPES], sources };
 table.policies["studio.kie"] = { hosts: ["tempfile.aiquickdraw.com"], maxBytes: 536_870_912, types: [...VIDEO_TYPES, ...AUDIO_TYPES], sources };
 const add = (endpointId: string, operationClass: string, policy: string, types: readonly string[]): void => { table.routes.push({ endpointId, operationClass, policy, types }); };
 for (const operationClass of ["poc-study", "shot-still"]) add("fal.flux", operationClass, "studio.fal", IMAGE_TYPES);
 for (const operationClass of ["poc-study", "shot-still", "still-edit"]) add("atlas.image", operationClass, "studio.atlas", IMAGE_TYPES);
 for (const operationClass of ["shot-video", "shot-edit"]) add("atlas.video", operationClass, "studio.atlas", VIDEO_TYPES);
 add("atlas.audio", "scratch-narration", "studio.atlas", AUDIO_TYPES);
 add("atlas.audio", "temp-score", "studio.atlas", AUDIO_TYPES);
 for (const operationClass of ["shot-video", "shot-edit", "lip-sync"]) add("kie.video", operationClass, "studio.kie", VIDEO_TYPES);
 add("kie.music", "temp-score", "studio.kie", AUDIO_TYPES);
 return () => {
  for (const key of Object.keys(table.policies)) if (!(key in policiesBefore)) delete table.policies[key];
  table.routes.length = 0;
  table.routes.push(...routesBefore);
 };
}
