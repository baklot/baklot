import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { genericBlock } from "../stage/blocks.ts";
import { genericStage, type StudioClientStageModule } from "../stages/generic.ts";

type BeatsBlock = Extract<StudioBlock, { readonly type: "beats" }>;
type SketchBlock = Extract<StudioBlock, { readonly type: "sketch" }>;

/**
 * The story beats in their order (the mock's beat sheet): how many, then each beat's number in the margin, the script's
 * line for it in the reading face and the beat's purpose beneath. A beat with no line yet reads as its purpose.
 */
export function beatSheet(block: BeatsBlock): readonly HTMLElement[] {
  const count = block.beats.length;
  return [
    h("p", { class: "made-count" }, `${count} ${count === 1 ? "beat" : "beats"}`),
    h(
      "ol",
      { class: "beat-list" },
      block.beats.map((beat) =>
        h(
          "li",
          null,
          h("span", { class: "line-no" }, `Beat ${beat.order}`),
          h("div", null, h("p", { class: "read" }, beat.line ?? beat.purpose), beat.line === null ? null : h("p", { class: "beat-intent" }, beat.purpose)),
        ),
      ),
    ),
  ];
}

/**
 * A sketch on the grading surround, labelled as a sketch, its caption beneath. The picture carries its record's id,
 * version and digest as the server sent them, so a note can be pinned to part of it.
 */
export function sketchFigure(block: SketchBlock): HTMLElement {
  return h(
    "figure",
    { class: "viewer made-sketch" },
    h(
      "div",
      { class: "frame", "data-shot": block.shotId },
      h("img", {
        src: block.media.url,
        alt: block.caption,
        width: 1024,
        height: 576,
        "data-anchor-artifact": block.media.artifactId,
        "data-anchor-revision": block.media.revision,
        "data-anchor-digest": block.media.digest,
      }),
      h("span", { class: "study-tag" }, "Sketch"),
    ),
    h("figcaption", { class: "viewer-caption" }, block.caption),
  );
}

/**
 * What was made on an authoring document stage, as the one element that carries `data-artifact`: each sketch on its own
 * grading surround in the order the server sent them, then the document's other blocks on one page. The beats are drawn
 * here; every other block is the generic renderer's (`stage/blocks.ts`), the references and claims `source` among them.
 * Null when nothing in it can be drawn.
 */
export function authoringDocument(blocks: readonly StudioBlock[]): HTMLElement | null {
  const sketches: HTMLElement[] = [];
  const page: HTMLElement[] = [];
  for (const block of blocks) {
    if (block.type === "sketch") sketches.push(sketchFigure(block));
    else if (block.type === "beats") page.push(...beatSheet(block));
    else {
      const drawn = genericBlock(block);
      if (drawn !== null) page.push(drawn);
    }
  }
  if (sketches.length === 0) return page.length === 0 ? null : h("div", { class: "made-doc glass-page", "data-artifact": true }, page);
  return h("div", { class: "made-set", "data-artifact": true }, sketches, page.length === 0 ? null : h("div", { class: "made-doc glass-page" }, page));
}

/**
 * The client module of an authoring document stage that draws its own blocks (Story beats, Proof of concept, Look and
 * direction): a document is drawn by `authoringDocument`, anything else the server sends as every stage draws it. The
 * stage page draws the stage's Change form beside it (`stage/change.ts`).
 */
export const authoringDocumentStage: StudioClientStageModule = {
  made(ctx) {
    const made = ctx.view.made;
    if (made.kind !== "document") return genericStage.made(ctx);
    const drawn = authoringDocument(made.blocks);
    return drawn === null ? null : [drawn];
  },
};
