import React from "react";
import { AbsoluteFill } from "remotion";
import {
  registerComposedShotComposition,
  type ComposedShotDefinition,
} from "./compositions.tsx";
import type { RemotionCompositionProps } from "./types.ts";

export type ColorFieldProps = RemotionCompositionProps & {
  readonly background: string;
  readonly foreground: string;
  readonly label: string;
};

function isColorFieldProps(props: RemotionCompositionProps): props is ColorFieldProps {
  return typeof props.background === "string"
    && typeof props.foreground === "string"
    && typeof props.label === "string";
}

/** A deterministic primitive for title cards, diagrams, and renderer proofs. */
export const ColorField: React.FC<ColorFieldProps> = ({ background, foreground, label }) => (
  <AbsoluteFill
    style={{
      background,
      alignItems: "center",
      justifyContent: "center",
      color: foreground,
      fontFamily: "sans-serif",
      fontSize: 48,
      fontWeight: 700,
    }}
  >
    {label}
  </AbsoluteFill>
);

const definition: ComposedShotDefinition<ColorFieldProps> = {
  id: "color-field",
  component: ColorField,
  validateProps: (props): void => {
    if (!isColorFieldProps(props)) {
      throw new Error("props must provide string background, foreground, and label fields");
    }
  },
};

registerComposedShotComposition(definition);
