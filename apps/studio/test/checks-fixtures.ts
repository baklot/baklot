import type {
  StudioCheckExampleView, StudioCheckSetView, StudioChecksFileRef, StudioChecksRow, StudioChecksView,
} from "../../../packages/pipeline/src/hosted/studio/checks-view.ts";

/*
 * The Checks screens' views in every state the screens draw, as the server's types (checks-view.ts). The words are L-G
 * 11.2's, so the screens are seen with the sentences they will print; the digests are made up and name nothing stored.
 */

const hex = (seed: number): string => seed.toString(16).padStart(2, "0").repeat(32);
export const fileUrl = (sha256: string): string => `/api/studio/checks/files/sha256/${sha256}`;

/** The examples' files: SH065 and SH067 stored, SH083 named but missing. */
export const STILL_GOOD = hex(0x65);
export const STILL_GOOD_2 = hex(0x66);
export const STILL_BAD = hex(0x67);
export const STILL_BAD_MISSING = hex(0x83);

const row = (instrument: string, medium: StudioChecksRow["medium"], name: string, sentence: string, status: StudioChecksRow["status"], word: StudioChecksRow["word"], line: string, linked: boolean): StudioChecksRow => ({
  instrument, medium, name, sentence, status, word, line, href: linked ? `/account/checks/${instrument}/${medium}` : null,
});

/** The list with a row in every word a row can say. */
export function checksView(files: readonly StudioChecksFileRef[] = CHECK_FILES): StudioChecksView {
  return {
    title: "Checks",
    lead: "Every check the studio runs, and the examples that show it can tell good work from bad. A check decides only after you accept its examples.",
    add: { label: "Add example files", hint: "Pick the folder of example files. Only files these checks name are sent." },
    groups: [
      {
        name: "Documents",
        rows: [
          row("package-inspection", "document", "Checked the package", "Whether every file of the package is there, at the size the manifest records.", "passed", "Decides now", "Examples confirmed by Jason Waldrip on 18 November: 4 known good, 4 known bad.", false),
          row("claim-integrity", "document", "Checked for banned claims", "Whether the script makes a claim the brief bans.", "pending", "Not needed", "The record has no example of this check failing. A person is the check.", false),
        ],
      },
      {
        name: "Stills",
        rows: [
          row("still-forbidden-text", "image", "Read with Tesseract, then a vision model", "Whether there is text where the shot allows none.", "waiting_human", "Waiting for you", "Waiting for you: 4 good and 2 bad examples, every one as expected.", true),
          row("still-decode-dimensions", "image", "Checked with ffprobe", "Whether a still opens, at the size and shape the plan asks for, and is not blank.", "passed", "Accepted", "Accepted on 18 November. It decides in the running release.", true),
        ],
      },
      {
        name: "Picture",
        rows: [
          row("shot-inspection", "photoreal", "Measured with ffmpeg", "Whether a take moves, holds its camera steady and does not jump.", "failed", "Failed", "The check got 2 of 12 examples wrong.", true),
          row("container-facts-ffprobe", "photoreal", "Checked with ffprobe on the take", "Whether a take has the length, frame rate, size and sound the shot needs.", "pending", "Not started", "Waiting for the example files.", true),
        ],
      },
      {
        name: "Sound",
        rows: [
          row("audio-duration-transcript-continuity", "audio", "Measured with ffmpeg and speech recognition", "Whether a line runs its length, is heard back as written and has no clicks or cuts.", "held", "Sent back", "Sent back on 20 November.", true),
          row("narration-overlap", "audio", "Checked against the cue sheet", "Whether lines talk over each other, are cut off or crowd each other.", "running", "In progress", "Running on the examples.", true),
        ],
      },
    ],
    files,
    filesLine: `${files.filter((file) => file.present).length} of ${files.length} named files are stored.`,
    viewDigest: `sha256:${hex(0x01)}`,
  };
}

/** The files the examples name: two stored, two missing. */
export const CHECK_FILES: readonly StudioChecksFileRef[] = [
  { sha256: STILL_GOOD, mediaType: "image/png", bytes: 1024, present: true },
  { sha256: STILL_GOOD_2, mediaType: "image/png", bytes: 1024, present: false },
  { sha256: STILL_BAD, mediaType: "image/png", bytes: 1024, present: true },
  { sha256: STILL_BAD_MISSING, mediaType: "image/png", bytes: 1024, present: false },
];

/** The states of one set the page draws. */
export type CheckSetState = "pre-run" | "run-met" | "run-unmet" | "no-passkey" | "accepted" | "sent-back" | "files-missing" | "in-progress" | "no-productions";

/** The productions a read may be spent from: two, so the page asks which. */
export const SPEND_FROM = [{ id: "prod_harbour", title: "Harbour at dawn" }, { id: "prod_orchard", title: "The orchard in winter" }] as const;
const NO_PRODUCTIONS = "Create a production first: a read is spent from a production's budget.";

const DECIDED = "Decided by Jason Waldrip on 21 November.";

function example(id: string, label: string, expect: "pass" | "not_pass", sha256: string, present: boolean, result: StudioCheckExampleView["result"]): StudioCheckExampleView {
  return {
    id, label, expect, subject: "still",
    media: [{ role: "still", sha256, mediaType: "image/png", bytes: 1024, present, url: present ? fileUrl(sha256) : null }],
    whyLine: expect === "pass" ? null : 'Why: "There is text where the shot allows none."',
    decidedLine: DECIDED,
    madeLine: expect === "pass" ? null : `Made by a tool from ${label.split(" ")[0]}: the words ${label.split(" ")[0]} FINAL set across the desk.`,
    result,
  };
}

const passed = { outcome: "passed" as const, line: "The check passed it.", asExpected: true, expectedLine: "As expected." };
const failedAsExpected = { outcome: "failed" as const, line: "The check failed it: There is text where the shot allows none.", asExpected: true, expectedLine: "As expected." };
const passedWrongly = { outcome: "passed" as const, line: "The check passed it.", asExpected: false, expectedLine: "Not as expected." };

/** The Text in the picture set in one state. */
export function checkSetView(state: CheckSetState): StudioCheckSetView {
  const ran = state !== "pre-run" && state !== "files-missing" && state !== "in-progress" && state !== "no-productions";
  const allStored = state !== "files-missing";
  const good = [
    example("sh065", "SH065 still", "pass", STILL_GOOD, true, ran ? passed : null),
    example("sh066", "SH066 still", "pass", STILL_GOOD_2, allStored, ran ? passed : null),
  ];
  const bad = [
    example("sh067", "SH067 still, words set in", "not_pass", STILL_BAD, true, ran ? (state === "run-unmet" ? passedWrongly : failedAsExpected) : null),
    example("sh083", "SH083 still, words set in", "not_pass", STILL_BAD_MISSING, allStored, ran ? failedAsExpected : null),
  ];
  const met = ran && state !== "run-unmet";
  const status: StudioCheckSetView["status"] = state === "accepted" ? "passed" : state === "sent-back" ? "held" : state === "run-unmet" ? "failed" : state === "in-progress" ? "running" : met ? "waiting_human" : "pending";
  const word: StudioCheckSetView["word"] = state === "accepted" ? "Accepted" : state === "sent-back" ? "Sent back" : state === "run-unmet" ? "Failed" : state === "in-progress" ? "In progress" : met ? "Waiting for you" : "Not started";
  const line = state === "accepted" ? "Accepted on 22 November. It decides once the next release ships."
    : state === "sent-back" ? "Sent back on 22 November."
    : state === "run-unmet" ? "The check got 1 of 4 examples wrong."
    : state === "in-progress" ? "Running on the examples."
    : state === "files-missing" ? "Waiting for the example files."
    : met ? "Waiting for you: 2 good and 2 bad examples, every one as expected."
    : "Not run on these examples yet. A person is the check here.";
  const acceptLine = !allStored ? "Add the example files first." : met ? null : "Every example must come out as expected before you accept.";
  return {
    instrument: "still-forbidden-text",
    medium: "image",
    group: "Stills",
    name: "Read with Tesseract, then a vision model",
    checksLine: "What it checks: Whether there is text where the shot allows none.",
    kind: "read",
    status,
    word,
    line,
    question: "Are these the right examples for this check?",
    good,
    bad,
    absent: state === "files-missing" ? [{ label: "SH091 still", line: "Its file is not found in the record, so it is shown and not replaced." }] : [],
    actions: {
      run: { label: "Run the check on these examples", enabled: allStored, disabledLine: allStored ? null : "Add the example files first." },
      judge: {
        model: "Gemini 3.8 Flash",
        provider: "Gemini",
        label: "Check Gemini 3.8 Flash on these examples",
        costLine: "About $0.0104 at listed prices, on your Gemini key.",
        enabled: allStored && state !== "no-productions",
        disabledLine: !allStored ? "Add the example files first." : state === "no-productions" ? NO_PRODUCTIONS : null,
        productions: state === "no-productions" ? [] : state === "run-met" ? SPEND_FROM.slice(0, 1) : SPEND_FROM,
      },
      accept: { label: "Accept these examples", enabled: met, disabledLine: acceptLine, needsPasskey: state === "no-passkey" },
      sendBack: { label: "Send back", noteLabel: "What should change?", noteHint: "Say which example is wrong and why." },
    },
    callLine: state === "accepted" ? "Accepted on 22 November. It decides once the next release ships." : state === "sent-back" ? "Sent back on 22 November: SH067 is not a fair bad example." : null,
    details: {
      manifestDigest: `sha256:${hex(0x9a)}`,
      runLine: ran ? "Gemini 3.8 Flash, 22 November: 4 examples" : "Not run yet.",
      commands: ["tesseract still.png - --psm 11", "bun scripts/studio/checks-run.ts still-forbidden-text image"],
      records: ["SH065 still: manifests/studio-controls/candidates/still-forbidden-text.image.json", "SH067 still, words set in: manifests/studio-controls/candidates/still-forbidden-text.image.json"],
    },
    viewDigest: `sha256:${hex(state.length)}`,
  };
}
