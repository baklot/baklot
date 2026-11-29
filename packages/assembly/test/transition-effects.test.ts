import { describe, expect, it } from "bun:test";
import type { ShotId } from "../../core/src/domain.ts";
import { transitionStyles } from "../src/remotion/FilmComposition.tsx";
import { buildCompositionProps } from "../src/remotion/project.ts";
import { buildTimeline, TRANSITION_KINDS } from "../src/timeline.ts";

describe("transition frame styles", () => {
  it("gives each effect and cut a distinct midpoint", () => {
    const styles = TRANSITION_KINDS.map((kind) => JSON.stringify(transitionStyles(kind, 0.5)));
    expect(new Set(styles).size).toBe(TRANSITION_KINDS.length);
  });

  it("uses the specified direction, ground and zoom", () => {
    expect(transitionStyles("fade_black", 0.5)).toMatchObject({ ground: "black", outgoing: { opacity: 0 }, incoming: { opacity: 0 } });
    expect(transitionStyles("fade_white", 0.5)).toMatchObject({ ground: "white", outgoing: { opacity: 0 }, incoming: { opacity: 0 } });
    expect(transitionStyles("slide_left", 0.5)).toMatchObject({ outgoing: { translateX: -50 }, incoming: { translateX: 50 } });
    expect(transitionStyles("slide_right", 0.5)).toMatchObject({ outgoing: { translateX: 50 }, incoming: { translateX: -50 } });
    expect(transitionStyles("zoom_in", 0.5)).toMatchObject({ outgoing: { scale: 1.25, opacity: 0.5 }, incoming: { opacity: 0.5 } });
  });
  it("passes effect kinds and overlap frames from timeline into the composition", () => {
    const result = buildTimeline({
      fps: 24,
      shots: [
        { id: "A" as ShotId, targetFrames: 60, handleFrames: 8 },
        { id: "B" as ShotId, targetFrames: 60, handleFrames: 8 },
      ],
      defaultTransition: { kind: "fade_white", frames: 8 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const props = buildCompositionProps({ timeline: result.timeline, width: 320, height: 180, shotMediaMap: { A: "a.mp4", B: "b.mp4" } });
    expect(props.shots[0]).toMatchObject({ outgoingTransitionKind: "fade_white", outgoingDissolveFrames: 8 });
    expect(props.shots[1]).toMatchObject({ incomingTransitionKind: "fade_white", incomingDissolveFrames: 8 });
  });
});
