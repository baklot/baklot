import React, { useEffect, useState } from "react";
import { AbsoluteFill, Img, cancelRender, continueRender, delayRender, useCurrentFrame, useVideoConfig } from "remotion";
import type { ComposedShotDefinition } from "../compositions.tsx";
import type { RemotionCompositionProps } from "../types.ts";
import { SOURCE_SANS_3_WOFF2_DATA_URI } from "./fonts/source-sans-3.ts";
import {
  TITLE_IDENT_COMPOSITION_ID,
  assertTitleIdentShot,
  titleIdentHex,
  titleIdentLayout,
  titleIdentStateAt,
  titleIdentTiming,
  validateTitleIdentProps,
  type TitleIdentLayout,
  type TitleIdentProps,
} from "./props.ts";

/**
 * The title ident, composited.
 *
 * The client's mark comes up out of its background and pulls into focus the way a lens finds its
 * subject, settling as the lens stops breathing; the line follows it and rises into place below the
 * mark's clear space. A closing ident holds to its last frame. An opening ident holds, then
 * everything goes back down into the background, a little out of focus, so its piece starts from a
 * clean frame. An ident too short for this motion is drawn at rest on every frame.
 *
 * Every word, colour and picture arrives in props; the composition decides only where things sit and
 * how they move. compositions.tsx registers this definition: this module takes only its types.
 */

/** The family the line face registers under, its own so it cannot collide with another composition's. */
const TITLE_IDENT_LINE_FAMILY = "Title Ident Line";
const TITLE_IDENT_LINE_WEIGHT = 500;
/** How soft the mark starts, as a blur radius, and how far the line rises, in shorter sides of the frame. */
const FOCUS_PULL = 0.012;
const LINE_RISE = 0.012;

let lineFace: Promise<void> | null = null;

function loadLineFace(): Promise<void> {
  if (!lineFace) {
    const face = new FontFace(TITLE_IDENT_LINE_FAMILY, `url(${SOURCE_SANS_3_WOFF2_DATA_URI}) format("woff2")`, { weight: "200 900" });
    lineFace = face.load().then((loaded) => {
      // FontFaceSet is setlike in Chrome; the DOM lib in use omits its add().
      const fonts: unknown = document.fonts;
      if (!fonts || typeof fonts !== "object" || !("add" in fonts) || typeof fonts.add !== "function") {
        throw new Error("document.fonts.add is unavailable; the ident's line face cannot be registered");
      }
      fonts.add(loaded);
    });
  }
  return lineFace;
}

let measuring: CanvasRenderingContext2D | null = null;

/** The width `text` takes set in the line face at `fontPx`, measured as the frame sets it. */
function measureLine(text: string, fontPx: number): number {
  if (measuring === null) {
    const context = document.createElement("canvas").getContext("2d");
    if (context === null) throw new Error("the ident's line cannot be measured: the browser has no 2D canvas");
    measuring = context;
  }
  measuring.font = `${TITLE_IDENT_LINE_WEIGHT} ${fontPx}px "${TITLE_IDENT_LINE_FAMILY}"`;
  measuring.fontKerning = "normal";
  return measuring.measureText(text).width;
}

/** The ident at `frame`, drawn into its layout. Pure: everything comes from props and the layout. */
const TitleIdentFrame: React.FC<{
  readonly props: TitleIdentProps;
  readonly layout: TitleIdentLayout;
  readonly frame: number;
}> = ({ props, layout, frame }) => {
  const state = titleIdentStateAt(titleIdentTiming(props), frame);
  const blurPx = Math.round((1 - state.markFocus) * FOCUS_PULL * layout.unit * 100) / 100;
  const risePx = Math.round(state.lineRise * LINE_RISE * layout.unit * 100) / 100;
  const line = layout.line;
  return (
    <AbsoluteFill style={{ backgroundColor: titleIdentHex(props, props.background), overflow: "hidden" }}>
      <Img
        src={props.mark.picture}
        style={{
          position: "absolute",
          left: layout.mark.x,
          top: layout.mark.y,
          width: layout.mark.width,
          height: layout.mark.height,
          opacity: state.markExposure,
          ...(state.markScale !== 1 ? { transform: `scale(${state.markScale})` } : {}),
          ...(blurPx > 0 ? { filter: `blur(${blurPx}px)` } : {}),
        }}
      />
      {line ? (
        <div
          style={{
            position: "absolute",
            left: 0,
            top: line.top,
            width: layout.width,
            opacity: state.lineExposure,
            ...(risePx > 0 ? { transform: `translateY(${risePx}px)` } : {}),
          }}
        >
          {line.rows.map((row, index) => (
            <div
              key={index}
              style={{
                height: line.rowHeightPx,
                lineHeight: `${line.rowHeightPx}px`,
                textAlign: "center",
                whiteSpace: "pre",
                color: line.colour.hex,
                fontFamily: `"${TITLE_IDENT_LINE_FAMILY}"`,
                fontWeight: TITLE_IDENT_LINE_WEIGHT,
                fontSize: line.fontPx,
                fontKerning: "normal",
                fontSynthesis: "none",
                letterSpacing: 0,
              }}
            >
              {row}
            </div>
          ))}
        </div>
      ) : null}
    </AbsoluteFill>
  );
};

/**
 * The registered composition. It refuses a shot of another length or rate than its document, holds
 * the render until the line face is in, then lays the ident out for the frame it is drawn into.
 */
export const TitleIdent: React.FC<RemotionCompositionProps> = (raw) => {
  const props = validateTitleIdentProps(raw);
  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();
  assertTitleIdentShot(props, { fps, durationInFrames });
  const needsFace = props.line !== null;
  const [handle] = useState(() => (needsFace ? delayRender("Loading the ident's line face") : null));
  const [ready, setReady] = useState(!needsFace);

  useEffect(() => {
    if (!needsFace) return;
    loadLineFace()
      .then(() => setReady(true))
      .catch((error: unknown) => cancelRender(error));
  }, [needsFace]);

  // Released only once the face is in, so no frame is laid out or captured in another face.
  useEffect(() => {
    if (ready && handle !== null) continueRender(handle);
  }, [ready, handle]);

  if (!ready) return <AbsoluteFill style={{ backgroundColor: titleIdentHex(props, props.background) }} />;
  return <TitleIdentFrame props={props} layout={titleIdentLayout(props, { width, height }, measureLine)} frame={frame} />;
};

export const TITLE_IDENT_DEFINITION: ComposedShotDefinition = {
  id: TITLE_IDENT_COMPOSITION_ID,
  component: TitleIdent,
  validateProps: (props): void => {
    validateTitleIdentProps(props);
  },
};
