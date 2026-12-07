/**
 * The shared-asset pages' contract (L-ASSETS sections 5.3 to 5.6 and 5.10, with the client paths of C12): the views a
 * project's home, a client's shared library, a shared asset's page and a production's Shared and Library pages are drawn
 * from, the client paths between them, and the words every one of these pages prints the same way from an asset's state.
 *
 * The views are what the pages need, not the server's records: the page that reads the server maps its answer into
 * them. A sentence the server owns (a lead, a call line, a day, an amount) arrives as words. A state arrives typed, so a
 * card, a row and an asset's head say the same thing about the same state. Nothing here supplies a value the server did
 * not send: a field the server does not know is null, and the pages print it as not known, never as zero.
 */

import type { StudioAssetRef } from "../../../packages/core/src/studio/asset-ref.ts";
import type {
  StageLink, StageStamp, StudioBlock, StudioLineLink, StudioProductionForm, StudioProjectKind, StudioSpendView, StudioStageMeasurement,
  StudioStageRead,
} from "./api.ts";

export type { StudioAssetRef };

/** The root project of the person's own work: the projects contract's literal id. */
export const OWN_PROJECT_ID = "own";

// ---- Projects -----------------------------------------------------------------------------------------------------------

/** A project as these pages name it. */
export interface SharedProject {
  readonly projectId: string;
  readonly kind: StudioProjectKind;
  readonly title: string;
  /**
   * Its kind in words: `Sub-franchise` for a franchise inside a franchise, `Podcast series` for a series whose productions
   * are all podcasts, the person's own word for an `other` group, otherwise the kind (`Client`, `Season`).
   */
  readonly kindWord: string;
  /** How a sentence places it: a season with its series (`Overnight, Season 1`), anything else by its title. */
  readonly placeName: string;
}

/** One production's row, W1's productions-home row as the owner reads it, spend line included. */
export interface SharedProductionRow {
  readonly productionId: string;
  readonly title: string;
  readonly formWord: string;
  /** Its form and story words, such as `Episode · documentary · Harbor Stories`. */
  readonly scope: string;
  readonly waiting: StageLink & { readonly stamp: StageStamp; readonly word: string };
  readonly spend: StudioSpendView;
}

/** The nearest series or campaign at or above a project: what an episode or a piece there belongs to. */
export type ProjectContinuity =
  | {
    readonly kind: "series";
    readonly projectId: string;
    readonly title: string;
    /** The number the next episode of the series takes. */
    readonly nextEpisode: number;
    /** Whether the series makes podcast episodes, so Start episode preselects Podcast rather than Episode. */
    readonly podcast: boolean;
  }
  | { readonly kind: "campaign"; readonly projectId: string; readonly title: string };

/** A project's home, one page for every kind of project (section 5.3, the mock's project page). */
export interface ProjectScreenView {
  readonly project: SharedProject;
  /** The projects above it, its client first and its parent last; empty for a client. */
  readonly ancestors: readonly SharedProject[];
  /** The server's lead (section 5.3), or null when the kind has none. */
  readonly lead: string | null;
  /**
   * What has been spent below it: its placed productions, archived ones included, each counted once, and the shared
   * work charged to it (decision 0019 D11). A project has no budget of its own, so only the server's line is drawn.
   */
  readonly spend: { readonly line: string };
  readonly continuity: ProjectContinuity | null;
  /** The projects directly inside it, each with the server's line of what it holds (`Series · 3 of 10 episodes started`). */
  readonly inside: readonly { readonly project: SharedProject; readonly meta: string }[];
  /**
   * A series' or a season's episodes, each numbered by its series-state episode number. On the series itself `planned`
   * is its planned episode count, so the numbers no production has yet show as not started; a season passes null and
   * shows only its own. A production without a number goes in `productions`. Null outside a series.
   */
  readonly episodes: { readonly planned: number | null; readonly numbered: readonly { readonly number: number; readonly production: SharedProductionRow }[] } | null;
  /** A campaign's pieces, below the campaign or the project inside it. Null outside a campaign. */
  readonly pieces: readonly SharedProductionRow[] | null;
  /** The productions placed directly in it that are not among its episodes or pieces. */
  readonly productions: readonly SharedProductionRow[];
  /** What the project itself shares. */
  readonly shared: readonly SharedAsset[];
  /** What each project above it shares with it, its client first. */
  readonly above: readonly { readonly from: SharedProject; readonly assets: readonly SharedAsset[] }[];
  /** On a client's home: each project below the client that shares anything, with how many things, in tree order. */
  readonly below: readonly { readonly place: SharedProject; readonly count: number }[];
  /** The kinds a project made inside this one may take, or null when it cannot hold another level. */
  readonly newProject: { readonly kinds: readonly StudioProjectKind[] } | null;
}

/** A project made from a project's home: the request the projects engine takes (`createStudioProject`). */
export interface NewProjectRequest {
  /** One token per request, so sending the same request again makes the project once. */
  readonly createToken: string;
  readonly parent: string | null;
  readonly kind: StudioProjectKind;
  readonly title: string;
  /** The person's word for an `other` group. */
  readonly label?: string;
  /** A series' planned episodes, when settled. */
  readonly plannedEpisodes?: number;
}

// ---- Shared assets ----------------------------------------------------------------------------------------------------

/** Where a shared asset stands (section 5.5). Every stamp, card word and line these pages print comes from it. */
export type SharedAssetState =
  /** Accepted: every production in progress that takes it takes `version`. */
  | { readonly kind: "accepted"; readonly version: number }
  /** `version` waits for the owner's call, with its proposal's summary; `accepted` is in use until then, or null. */
  | { readonly kind: "waiting"; readonly version: number; readonly accepted: number | null; readonly summary: string }
  /** The owner sent `version` back; `accepted` stays in use, or null. */
  | { readonly kind: "sent_back"; readonly version: number; readonly accepted: number | null }
  /** A rights grant the owner withdrew; `on` is the server's day and month (`4 November`). */
  | { readonly kind: "withdrawn"; readonly on: string }
  /** A freeform make with no version written yet: its page shows the make (`making`), not a version. `status` is where the make stands. */
  | { readonly kind: "making"; readonly status: AssetMakingView["status"] };

/** A shared asset in a list: a library card, a row of a project's home. */
export interface SharedAsset {
  readonly asset: StudioAssetRef;
  readonly name: string;
  /** The kind's label in the shared-asset registry (`Characters & voices`, `Looks & rules`). */
  readonly kindLabel: string;
  /** The server's one line of what it is (section 5.4), or null when it has none. */
  readonly line: string | null;
  readonly state: SharedAssetState;
  /**
   * How many distinct productions have verifiably used it: an artifact or run that cites this asset, a version of it and
   * its project, with a matching digest (decision 0019 D13). Placement and inheritance never count. Null when it was
   * not counted, and then the page says nothing about use.
   */
  readonly usedBy: number | null;
}

/** A place in a client's shared library: the client or one of its projects, with the projects between them. */
export interface SharedPlace extends SharedProject {
  /** The projects between the client and this place, outermost first; empty for the client and its direct projects. */
  readonly above: readonly SharedProject[];
}

/** A client's shared library (section 5.4, the mock's Shared library). */
export interface SharedLibraryView {
  readonly client: SharedProject;
  /** The shared-asset kinds of the registry, in its order, each with the kinds of project that may hold it (the registry's layers for the asset the kind makes). */
  readonly kinds: readonly { readonly id: string; readonly label: string; readonly holds: readonly string[] }[];
  /** The Kind filter: a kind's id, or null for All. */
  readonly kind: string | null;
  /** The Where filter: a place's project id, or null for All. */
  readonly where: string | null;
  /** The client, then its projects in tree order: the Where list. */
  readonly places: readonly SharedPlace[];
  /** What each place holds under the filters. A place that holds nothing may be left out, the client never. */
  readonly parts: readonly { readonly place: SharedPlace; readonly assets: readonly SharedAsset[] }[];
}

/** A note on a shared asset, as its page lists it. */
export interface SharedAssetNote {
  readonly id: string;
  /** Who pinned it, in the server's words (`You`). */
  readonly author: string;
  /** When, in the server's words. */
  readonly when: string;
  readonly body: string;
  readonly state: "open" | "sent" | "answered" | "withdrawn";
  /** Its answer; `version` is the version that addressed it, when one did. */
  readonly answer: { readonly author: string; readonly when: string; readonly body: string; readonly version: number | null } | null;
  readonly mayWithdraw: boolean;
}

/** The call an asset's page asks for or reports (section 5.5). The asset makes and its files arrive with WS-12. */
export type SharedAssetCall =
  /**
   * A version waits: the question, and Accept with the server's reason when it is not open (`<title> sets <name> itself. Change it there first.`).
   * Accept sends back `proposalId` and `acceptDigest`, which bind it to this proposal and the impact listed under If you accept.
   */
  | { readonly kind: "decide"; readonly question: string; readonly proposalId: string; readonly acceptDigest: string; readonly accept: { readonly enabled: boolean; readonly why: string | null } }
  /**
   * Nothing waits. `line` is the server's (`You accepted this on 4 November.`, `This moved here from Episode 1 on 4 November.`,
   * `Withdrawn on 4 November. Productions that relied on it are held until each use is recorded under a new grant.`). `mayAsk` offers
   * Ask for a change, which pins a note.
   */
  | { readonly kind: "made"; readonly line: string; readonly mayAsk: boolean }
  /** The owner sent the waiting version back: the server's line of what happens next. */
  | { readonly kind: "sent_back"; readonly line: string };

/**
 * An asset's Value (decision 0019 D13): actual settled costs and verified uses only. Every amount is the server's
 * `studioMoney` words. A cost the server does not know is null, and the page says it is not recorded.
 */
export interface SharedAssetValue {
  /** The settled cost of making it, across every attempt and version, or null when any part of it is not settled. */
  readonly cost: string | null;
  /** Distinct productions with a verified use. */
  readonly uses: number;
  /** The cost over the productions that used it; null with no use or an unknown cost. */
  readonly costPerUse: string | null;
  /** The estimate of regeneration avoided: for each version, max(uses - 1, 0) times its actual cost; null when a cost is unknown. */
  readonly avoided: string | null;
  readonly versions: readonly { readonly version: number; readonly uses: number; readonly cost: string | null }[];
}

export type SharedAssetPicture =
  | { readonly kind: "still"; readonly url: string; readonly alt: string }
  | { readonly kind: "mark"; readonly url: string; readonly alt: string; readonly background: string; readonly caption: string };

/** What the asset page posts to make its call. Accept names the proposal and the accept digest the page showed. */
export type SharedAssetCallRequest =
  | { readonly call: "accept"; readonly viewDigest: string; readonly proposalId: string; readonly acceptDigest: string }
  | { readonly call: "send_back"; readonly viewDigest: string };

/** A shared asset's page (section 5.5, the mock's asset page anatomy). */
export interface AssetScreenView {
  /** The signed-in owner this page was read for. A note kept across a redraw is dropped when it differs from the session's. */
  readonly accountId: string;
  readonly asset: StudioAssetRef;
  readonly name: string;
  readonly kindLabel: string;
  /** The project that holds it. */
  readonly holder: SharedProject;
  /** The craft term (`Also called the series bible`), or null. */
  readonly craft: string | null;
  /** The server's purpose sentence. */
  readonly purpose: string;
  readonly state: SharedAssetState;
  readonly call: SharedAssetCall;
  /** The Made by line, when the server records one. */
  readonly madeBy: string | null;
  /** What it is, read-only: the stage blocks the server built from its document. A mark with no picture has `media: null`. */
  readonly blocks: readonly StudioBlock[];
  /** The server supplies a guarded URL for each available picture and the hold for any unavailable one. */
  readonly image: { readonly pictures: readonly SharedAssetPicture[]; readonly held: boolean; readonly line: string } | null;
  readonly checked: {
    readonly tools: readonly StudioStageMeasurement[];
    readonly reads: readonly StudioStageRead[];
    /** The sentence when nothing is measured or read (`Nothing to check yet.`). */
    readonly empty: string;
    /** Each column's sentence when only the other has entries, the server's words as on a stage. */
    readonly toolsEmpty: string;
    readonly agentsEmpty: string;
  };
  /** The client's files the asset was made from: each name with the server's line about it. */
  readonly files: readonly { readonly name: string; readonly line: string }[];
  /** Newest first; `day` is the server's day and month. */
  readonly versions: readonly { readonly version: number; readonly day: string; readonly summary: string }[];
  /** The current version beside the one before it, when there is one. */
  readonly compare: { readonly beforeVersion: number; readonly afterVersion: number; readonly before: readonly StudioBlock[]; readonly after: readonly StudioBlock[] } | null;
  /** Verified uses only (decision 0019 D13): each production and stage whose artifact cites a version of it. */
  readonly uses: readonly { readonly productionId: string; readonly title: string; readonly stage: StageLink; readonly version: number }[];
  /** While a version waits: what accepting it does, in the order of section 5.5. */
  readonly ifYouAccept: readonly string[];
  /** Oldest first, as the server keeps them. */
  readonly notes: readonly SharedAssetNote[];
  /** A rights grant the owner may withdraw, with whether the account has a passkey to confirm it. Null otherwise. */
  readonly withdraw: { readonly hasPasskey: boolean } | null;
  readonly value: SharedAssetValue | null;
  /** The freeform make in progress for this asset: a quote to decide, an approved making step, a held refusal or a declined quote. Null when none. */
  readonly making: AssetMakingView | null;
  /** Accepted versions whose productions have not yet taken them. 0 when none wait. */
  readonly recompileWaiting: number;
  /** The digest of the state the page shows, sent back with every call and note. */
  readonly viewDigest: string;
}

/** A freeform shared asset's make, from its quote to its making (decision 0019 items 9 and 10). */
export interface AssetMakingView {
  readonly actionId: string;
  /**
   * The make's status, one line each:
   * pricing: the studio is getting the quote.
   * quote: the studio quoted the make and the owner decides. Nothing has been sent or reserved.
   * approved: making now, at the amount the owner approved.
   * held: the make stopped without a kept result. Its held sentence says what happened to any charge.
   * declined: the owner declined the quote. Nothing was sent or charged.
   * queued: the request waits with the connected assistant, which has not proposed a version yet.
   */
  readonly status: "pricing" | "quote" | "approved" | "held" | "declined" | "queued";
  /** The version the quote binds: the cast's next revision, 1 for a project's first character and 2 for its second. */
  readonly version: number;
  /** The bounded quote, or null while held before any price. */
  readonly quote: { readonly revision: number; readonly maximumMicros: number; readonly provider: string; readonly model: string; readonly why: string; readonly quotedOn: string; readonly catalogRevision: string } | null;
  /** The server's sentence for a held make, saying what happened to any charge. Null otherwise. */
  readonly held: string | null;
  /** Whether the signed-in account has a passkey to approve or decline with. */
  readonly hasPasskey: boolean;
  /** The make's own inputs, so a make that sent nothing can be made again as a new attempt. Set for a declined quote and for a held make the studio never sent; null otherwise. */
  readonly again: { readonly holderId: string; readonly kind: string; readonly name: string; readonly words: string; readonly file: { readonly artifactId: string; readonly digest: string } | null } | null;
}

/**
 * What the owner says about the rights to a picture when they add it, and the place it is added for. The studio records it as their
 * source licence for the file: `basis` is `made`, `licensed` or `stock`, `where` says where the licence is (empty when they say nothing),
 * and `commercialEditing` is their word that the rights allow commercial editing and use, without which the studio refuses the picture.
 */
export interface LibraryFileRights {
  readonly holderId: string;
  readonly basis: string;
  readonly where: string;
  readonly commercialEditing: boolean;
}
/**
 * POST /api/studio/library/files: one client file, raw bytes, Content-Type its media type, X-File-Name its name (percent-encoded),
 * and the owner's declaration: X-Holder-Id, X-Rights-Basis, X-Rights-Commercial (`true` when they say the rights allow commercial editing and
 * use) and, when they give it, X-Rights-Where (percent-encoded). No declaration, no file.
 */
export interface LibraryFileReply {
  readonly file: { readonly artifactId: string; readonly digest: string; readonly mediaType: string; readonly bytes: number; readonly name: string };
}
/** POST /api/studio/shared/make. `token` is new for each attempt; a new quote after a decline is a new attempt. */
export interface SharedAssetMakeBody {
  readonly token: string;
  readonly holderId: string;
  readonly kind: string;
  readonly name: string;
  readonly words: string;
  readonly file: { readonly artifactId: string; readonly digest: string } | null;
}
/** `actionId` names the library action of a make the studio runs itself; a make queued for the connected assistant has none and names its work instead. */
export interface SharedAssetMakeReply { readonly asset: StudioAssetRef; readonly actionId: string | null; readonly requestId: string; readonly workId?: string }
/** POST /api/studio/shared/fee/:actionId/prepare, then /record with the passkey response. */
export interface FeeDecisionPrepareBody { readonly decision: "approve" | "decline"; readonly revision: number; readonly maximumMicros: number }
export interface FeeDecisionPrepareReply { readonly challengeId: string; readonly webAuthnChallenge: string }
export interface FeeDecisionRecordBody { readonly challengeId: string; readonly response: unknown }
export interface FeeDecisionRecordReply { readonly decision: "approved" | "declined" }

/** A line the page shows over its content after an act: the server's sentence and its links. */
export interface SharedNotice {
  readonly line: string;
  readonly links: readonly StudioLineLink[];
}

// ---- A production's Shared and Library pages --------------------------------------------------------------------------

/** One shared asset as a production takes it. */
export interface SharedTaken {
  readonly asset: StudioAssetRef;
  readonly name: string;
  /** The version this production takes, or null while none is accepted. */
  readonly version: number | null;
  /** The asset's own state. */
  readonly state: SharedAssetState;
  /** This production's stages whose artifacts verifiably cite it (decision 0019 D13); empty when none has yet. */
  readonly usedOn: readonly StageLink[];
  /** False for a version the production keeps pinned after the asset itself no longer holds it, so no page exists to link. */
  readonly link: boolean;
}

/** A production's Shared page (section 5.6). */
export interface ProductionSharedView {
  readonly productionId: string;
  /** The client, then each project down to the one the production is placed in. */
  readonly partOf: readonly SharedProject[];
  /** What the production is in `This episode adds`. */
  readonly noun: "episode" | "piece" | "film" | "commercial" | "production";
  /** The nearest series or campaign, which the lead names as `the series` or `the campaign`. */
  readonly continuity: { readonly projectId: string; readonly kind: "series" | "campaign" } | null;
  /** Whether the production is released, so a newer accepted version is said to be newer. */
  readonly released: boolean;
  /** Each project above it that shares something it takes, its client first. */
  readonly groups: readonly { readonly from: SharedProject; readonly assets: readonly SharedTaken[] }[];
  /** What it adds of its own: `Series continuity` with the episode arm's description, then each own entry by name. */
  readonly adds: readonly { readonly label: string; readonly text: string }[];
}

/** One made medium in a production's Library. */
export interface ProductionLibraryItem {
  readonly artifactId?: string;
  /** A kind's id from `kinds`, or null for a medium listed only under All. */
  readonly kind: string | null;
  /** The row's heading, short: `Line 3`, `Cue 1`, `Cut version 2`, a shot id. */
  readonly caption: string;
  /** The words it was made from (a line of the script, a shot's subject and action), from the cited input only. */
  readonly text: string | null;
  /** Worded facts in display order (`Version 2`, `Duration: 12 seconds`). */
  readonly details: readonly string[];
  /** The model that made it, when the revision records one. */
  readonly model: string | null;
  /** The actual recorded settlement of this result in `studioMoney` words; null when none is recorded, and for a member. */
  readonly settled: string | null;
  /** The stage it was made on. */
  readonly stage: StageLink | null;
  /** The media as the library's authorised media route serves it, or null when it has no picture to show. */
  readonly held?: "rights_missing" | "rights_withdrawn" | "recordings_closed" | null;
  readonly media: { readonly url: string; readonly kind: "image" | "video" | "audio" | "other" } | null;
}

/** A production's Library (section 5.10). */
export interface ProductionLibraryView {
  readonly productionId: string;
  /** The Library's kinds in order, All excluded. */
  readonly kinds: readonly { readonly id: string; readonly label: string }[];
  /** The kind shown, or null for All. */
  readonly kind: string | null;
  readonly items: readonly ProductionLibraryItem[];
}

// ---- Client paths (C12) -------------------------------------------------------------------------------------------------

/** A project's home. */
export function projectPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}

/** A client's shared library, with its filters when set. */
export function sharedLibraryPath(projectId: string, filter: { readonly kind: string | null; readonly where: string | null } = { kind: null, where: null }): string {
  const query = new URLSearchParams();
  if (filter.kind !== null) query.set("kind", filter.kind);
  if (filter.where !== null) query.set("where", filter.where);
  const search = query.toString();
  return `${projectPath(projectId)}/shared${search === "" ? "" : `?${search}`}`;
}

/** A shared asset's page, the one address of it whichever production refers to it. */
export function assetPath(asset: StudioAssetRef): string {
  return `${projectPath(asset.projectId)}/shared/${encodeURIComponent(asset.type)}/${encodeURIComponent(asset.key)}`;
}

/** A production's Shared page. */
export function productionSharedPath(productionId: string): string {
  return `/studio/${encodeURIComponent(productionId)}/shared`;
}

/** A production's Library, showing one kind when set. */
export function productionLibraryPath(productionId: string, kind: string | null = null): string {
  const base = `/studio/${encodeURIComponent(productionId)}/library`;
  return kind === null ? base : `${base}?${new URLSearchParams({ kind })}`;
}

/** New production with its choices preselected (`?client=&part=&form=&title=`, section 5.8). */
export function newProductionPath(preset: { readonly client: string; readonly part: string | null; readonly form: StudioProductionForm | null; readonly title: string | null }): string {
  const query = new URLSearchParams({ client: preset.client });
  if (preset.part !== null) query.set("part", preset.part);
  if (preset.form !== null) query.set("form", preset.form);
  if (preset.title !== null) query.set("title", preset.title);
  return `/studio/new?${query}`;
}

/** A path the server sent, kept only when it stays on this origin: a single leading slash and no backslash. */
export function localPath(path: string): string | null {
  return /^\/(?![/\\])/.test(path) && !path.includes("\\") ? path : null;
}

// ---- Words -----------------------------------------------------------------------------------------------------------------

const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"] as const;

/** A count with its noun: one to ten in words, larger numbers in digits (section 5). */
export function countOf(n: number, singular: string, plural = `${singular}s`): string {
  const word = Number.isInteger(n) && n >= 1 && n <= 10 ? NUMBER_WORDS[n - 1] ?? String(n) : String(n);
  return `${word} ${n === 1 ? singular : plural}`;
}

/** The words with a capital first letter, for a count that starts a sentence or a value. */
export function capitalised(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Words joined with commas and a final `and`. */
export function joinWords(words: readonly string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The version in use, or null while none is accepted. */
export function acceptedVersion(state: SharedAssetState): number | null {
  switch (state.kind) {
    case "accepted":
      return state.version;
    case "waiting":
    case "sent_back":
      return state.accepted;
    case "making":
      return null;
    case "withdrawn":
      return null;
  }
}

/**
 * How a make with no version yet reads wherever the studio words an asset's state: a quote that waits is the owner's call, a
 * stopped make is held, and a make in progress is being made. The status line and a row say it in one phrase, a card in one word.
 */
const MAKING_WORDS: Readonly<Record<AssetMakingView["status"], { readonly stamp: StageStamp; readonly word: string; readonly row: string; readonly card: string }>> = {
  pricing: { stamp: "pending", word: "Being made", row: "Being made", card: "Being made" },
  approved: { stamp: "pending", word: "Being made", row: "Being made", card: "Being made" },
  quote: { stamp: "waiting_human", word: "Waiting for you", row: "Quote · Waiting for you", card: "Quote waiting" },
  held: { stamp: "held", word: "Held", row: "Held", card: "Held" },
  declined: { stamp: "held", word: "Declined", row: "Quote declined", card: "Quote declined" },
  queued: { stamp: "pending", word: "Being made", row: "Being made", card: "Being made" },
};

/** The status an asset's stamp carries. */
export function sharedStamp(state: SharedAssetState): StageStamp {
  switch (state.kind) {
    case "accepted":
      return "passed";
    case "waiting":
      return "waiting_human";
    case "sent_back":
      return "held";
    case "making":
      return MAKING_WORDS[state.status].stamp;
    case "withdrawn":
      return "failed";
  }
}

/** The word an asset's stamp says on its own page. */
export function sharedWord(state: SharedAssetState): string {
  switch (state.kind) {
    case "accepted":
      return "Accepted";
    case "waiting":
      return "Waiting for you";
    case "sent_back":
      return "Sent back";
    case "making":
      return MAKING_WORDS[state.status].word;
    case "withdrawn":
      return "Withdrawn";
  }
}

/** The status line under an asset's name (section 5.5). */
export function sharedStatusLine(state: SharedAssetState): string {
  switch (state.kind) {
    case "accepted":
      return `Version ${state.version}`;
    case "waiting":
      return `Version ${state.version}: ${state.summary}`;
    case "sent_back":
      return `Version ${state.version} · Sent back`;
    case "making":
      return MAKING_WORDS[state.status].row;
    case "withdrawn":
      return `Withdrawn on ${state.on}.`;
  }
}

/** An asset's state in one stamp, as a row of what is shared says it (`Version 2 · Accepted`). */
export function sharedRowWords(state: SharedAssetState): string {
  switch (state.kind) {
    case "accepted":
      return `Version ${state.version} · Accepted`;
    case "waiting":
      return `Version ${state.version} · Waiting for you`;
    case "sent_back":
      return `Version ${state.version} · Sent back`;
    case "making":
      return MAKING_WORDS[state.status].row;
    case "withdrawn":
      return "Withdrawn";
  }
}

/** An asset's state on its library card (`Version 2`, `Version 3 waiting`). */
export function sharedCardWords(state: SharedAssetState): string {
  switch (state.kind) {
    case "accepted":
      return `Version ${state.version}`;
    case "waiting":
      return `Version ${state.version} waiting`;
    case "sent_back":
      return "Sent back";
    case "making":
      return MAKING_WORDS[state.status].card;
    case "withdrawn":
      return "Withdrawn";
  }
}

/** The version a project's home lists for what it shares: the one in use, and the one that waits beside it. */
export function sharedVersionWords(state: SharedAssetState): string {
  const accepted = acceptedVersion(state);
  if (state.kind === "waiting" && accepted !== null) return `Version ${accepted} in use. Version ${state.version} is waiting for you.`;
  if (state.kind !== "waiting" && accepted !== null) return `Version ${accepted}`;
  return sharedRowWords(state);
}

/**
 * `Used by three episodes` or `No verified uses recorded`, each production counted as what it is to the project
 * that holds the asset: an episode of a series, a piece of a campaign. Null when the uses were not counted.
 */
export function usedByWords(usedBy: number | null, holder: StudioProjectKind): string | null {
  if (usedBy === null) return null;
  if (usedBy === 0) return "No verified uses recorded";
  return `Used by ${countOf(usedBy, holder === "campaign" ? "piece" : holder === "series" ? "episode" : "production")}`;
}
