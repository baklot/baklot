// This catalog is an explicit bundle boundary: production-specific composed
// shots register here through static imports, never a runtime module path.
import "./ColorField.tsx";
import React from "react";
import { Composition, registerRoot } from "remotion";
import { FilmComposition } from "./FilmComposition.tsx";
import { FlyoverUI, type FlyoverUIProps } from "./FlyoverUI.tsx";
import { ProductFilmUI, type ProductFilmUIProps } from "./ProductFilmUI.tsx";
import type { FilmCompositionProps } from "./types.ts";

export const COMPOSITION_ID = "Film";
export const FLYOVER_COMPOSITION_ID = "FlyoverUI";
export const PRODUCT_FILM_COMPOSITION_ID = "ProductFilmUI";

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id={COMPOSITION_ID}
        component={FilmComposition as unknown as React.ComponentType<Record<string, unknown>>}
        durationInFrames={30}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={{
          timelineTotalFrames: 30,
          fps: 30,
          width: 1920,
          height: 1080,
          shots: [],
          seed: "backlot-pinned-seed-0",
        }}
        calculateMetadata={({ props }) => {
          const p = props as unknown as FilmCompositionProps;
          return {
            durationInFrames: p.timelineTotalFrames && p.timelineTotalFrames > 0 ? p.timelineTotalFrames : 30,
            fps: p.fps && p.fps > 0 ? p.fps : 30,
            width: p.width && p.width > 0 ? p.width : 1920,
            height: p.height && p.height > 0 ? p.height : 1080,
          };
        }}
      />
      <Composition
        id={FLYOVER_COMPOSITION_ID}
        component={FlyoverUI as unknown as React.ComponentType<Record<string, unknown>>}
        durationInFrames={300}
        fps={30}
        width={1280}
        height={720}
        defaultProps={{
          videoSrc: "",
          durationInFrames: 300,
          cameraTrack: [],
          perspective: 2200,
        }}
        calculateMetadata={({ props }) => {
          const p = props as unknown as FlyoverUIProps;
          return {
            durationInFrames: p.durationInFrames && p.durationInFrames > 0 ? p.durationInFrames : 300,
            fps: 30,
            width: 1280,
            height: 720,
          };
        }}
      />
      <Composition
        id={PRODUCT_FILM_COMPOSITION_ID}
        component={ProductFilmUI as unknown as React.ComponentType<Record<string, unknown>>}
        durationInFrames={300}
        fps={30}
        width={1280}
        height={720}
        defaultProps={{
          videoSrc: "",
          durationInFrames: 300,
          cameraTrack: [],
          perspective: 2200,
        }}
        calculateMetadata={({ props }) => {
          const p = props as unknown as ProductFilmUIProps;
          return {
            durationInFrames: p.durationInFrames && p.durationInFrames > 0 ? p.durationInFrames : 300,
            fps: 30,
            width: 1280,
            height: 720,
          };
        }}
      />
    </>
  );
};

registerRoot(RemotionRoot);
