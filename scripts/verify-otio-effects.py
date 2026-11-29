#!/usr/bin/env python3
"""Load each effect timeline with the official OpenTimelineIO parser and check what Backlot exports for it.

Usage: verify-otio-effects.py <dir>   (the directory holds one <kind>.otio per effect kind)

Each timeline is two clips joined by one Custom_Transition that names the effect, in metadata.backlot.effect and as the
transition name, over the transition's frames split into in/out offsets. Exits non-zero, naming the file, on any mismatch.
"""
from __future__ import annotations

import sys
from pathlib import Path

KINDS = ["fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"]
FRAMES = 12


def fail(message: str) -> None:
    print(f"verify-otio-effects: {message}", file=sys.stderr)
    sys.exit(1)


def main() -> None:
    if len(sys.argv) != 2:
        fail("usage: verify-otio-effects.py <dir>")
    try:
        import opentimelineio as otio
    except ImportError as exc:
        fail(f"opentimelineio is not installed for this interpreter: {exc}")
    if otio.__version__ != "0.18.1":
        fail(f"opentimelineio version must be exactly 0.18.1, got {otio.__version__}")
    root = Path(sys.argv[1])
    for kind in KINDS:
        path = root / f"{kind}.otio"
        if not path.is_file():
            fail(f"{path} is missing")
        timeline = otio.adapters.read_from_file(str(path))
        videos = [track for track in timeline.tracks if track.kind == otio.schema.TrackKind.Video]
        if len(videos) != 1:
            fail(f"{path.name}: expected one video track, found {len(videos)}")
        children = list(videos[0])
        transitions = [child for child in children if isinstance(child, otio.schema.Transition)]
        clips = [child for child in children if isinstance(child, otio.schema.Clip)]
        if len(transitions) != 1 or len(clips) != 2:
            fail(f"{path.name}: expected two clips and one transition, found {len(clips)} and {len(transitions)}")
        transition = transitions[0]
        if transition.transition_type != "Custom_Transition":
            fail(f"{path.name}: transition type is {transition.transition_type!r}")
        if transition.name != kind:
            fail(f"{path.name}: transition name is {transition.name!r}, expected {kind!r}")
        backlot = transition.metadata.get("backlot")
        if backlot is None or backlot.get("effect") != kind:
            fail(f"{path.name}: metadata.backlot.effect did not survive the official load as {kind!r}")
        inside = int(round(transition.in_offset.value))
        outside = int(round(transition.out_offset.value))
        if inside + outside != FRAMES or inside != FRAMES // 2:
            fail(f"{path.name}: offsets are {inside}/{outside}, expected {FRAMES // 2}/{FRAMES - FRAMES // 2}")
        if children.index(transition) != 1:
            fail(f"{path.name}: the transition does not sit between the two clips")
    print(f"verify-otio-effects: {len(KINDS)} effect timelines load and carry their effect")


main()
