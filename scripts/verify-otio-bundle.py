#!/usr/bin/env python3
"""Verify a Backlot timeline bundle with the official OpenTimelineIO parser.

Verification only. This is not a production dependency and it does not claim
DaVinci Resolve will replay the dissolve the same way Backlot does.
"""

from __future__ import annotations

import argparse
import json
import sys
import zipfile
from pathlib import Path


REQUIRED_VERSION = "0.18.1"
OTIOZ_VERSION_BYTES = b"1.0.0"


def fail(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(1)


def load_otio():
    try:
        import opentimelineio as otio
    except ImportError as exc:
        fail(f"opentimelineio is not installed for this interpreter: {exc}")
    version = getattr(otio, "__version__", None)
    if version != REQUIRED_VERSION:
        fail(
            f"opentimelineio version must be exactly {REQUIRED_VERSION}, "
            f"got {version!r} from {getattr(otio, '__file__', 'unknown')}"
        )
    return otio


def read_expect(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"Cannot read expectations {path}: {exc}")
    required = (
        "fps",
        "handleFrames",
        "targetFrames",
        "dissolveFrames",
        "shotNames",
        "productionId",
        "provenanceMarker",
        "nativeSpeaker",
        "captionText",
        "graphicName",
    )
    missing = [key for key in required if key not in data]
    if missing:
        fail(f"Expectations file is missing fields: {', '.join(missing)}")
    return data


def kind_name(track) -> str:
    kind = getattr(track, "kind", None)
    name = getattr(kind, "name", None)
    if isinstance(name, str):
        return name.lower()
    return str(kind).lower()


def target_urls(clip) -> list[str]:
    urls: list[str] = []
    ref = getattr(clip, "media_reference", None)
    url = getattr(ref, "target_url", None) if ref is not None else None
    if isinstance(url, str) and url:
        urls.append(url)
    refs = getattr(clip, "media_references", None) or {}
    if isinstance(refs, dict):
        for item in refs.values():
            item_url = getattr(item, "target_url", None)
            if isinstance(item_url, str) and item_url and item_url not in urls:
                urls.append(item_url)
    return urls


def assert_relative_media(url: str) -> None:
    if url.startswith("/") or url.startswith("\\") or ".." in Path(url).parts:
        fail(f"Media reference is not a safe relative path: {url}")
    if "\\" in url or (len(url) >= 2 and url[1] == ":"):
        fail(f"Media reference is not a relative POSIX path: {url}")
    if not url.startswith("media/"):
        fail(f"Media reference is outside media/: {url}")


def clip_geometry(index: int, count: int, target: int, handle: int, dissolve: int) -> tuple[int, int]:
    incoming = 0 if index == 0 else dissolve
    outgoing = 0 if index == count - 1 else dissolve
    in_frame = max(0, handle - incoming)
    incoming_shorten = incoming // 2
    outgoing_shorten = (outgoing + 1) // 2
    body = target - incoming_shorten - outgoing_shorten
    source_start = in_frame + incoming_shorten
    if body <= 0:
        fail(f"Computed clip body is not positive for shot index {index}")
    return source_start, body


def walk_metadata(value, needle: str) -> bool:
    if isinstance(value, str):
        return needle in value
    if isinstance(value, dict):
        return any(walk_metadata(item, needle) for item in value.values())
    if isinstance(value, (list, tuple)):
        return any(walk_metadata(item, needle) for item in value)
    return False


def timeline_metadata(timeline) -> dict:
    metadata = getattr(timeline, "metadata", None) or {}
    backlot = metadata.get("backlot") if isinstance(metadata, dict) else None
    if not isinstance(backlot, dict):
        fail("Official parser did not retain metadata.backlot")
    return backlot


def inspect_timeline(otio, timeline, expect: dict, bundle_dir: Path, label: str) -> dict:
    backlot = timeline_metadata(timeline)
    if backlot.get("schemaVersion") != 1:
        fail(f"{label}: metadata.backlot.schemaVersion is {backlot.get('schemaVersion')!r}, expected 1")
    if backlot.get("productionId") != expect["productionId"]:
        fail(
            f"{label}: productionId is {backlot.get('productionId')!r}, "
            f"expected {expect['productionId']!r}"
        )
    if backlot.get("fps") != expect["fps"]:
        fail(f"{label}: fps is {backlot.get('fps')!r}, expected {expect['fps']!r}")
    if not walk_metadata(backlot.get("provenance"), expect["provenanceMarker"]):
        fail(f"{label}: provenance marker {expect['provenanceMarker']!r} did not survive the official load")
    if not walk_metadata(backlot, expect["captionText"]):
        fail(f"{label}: caption text did not survive the official load")
    if not walk_metadata(backlot, expect["graphicName"]):
        fail(f"{label}: graphic name did not survive the official load")

    tracks = list(getattr(timeline, "tracks", []) or [])
    video_tracks = [track for track in tracks if kind_name(track) == "video"]
    audio_tracks = [track for track in tracks if kind_name(track) == "audio"]
    if not video_tracks:
        fail(f"{label}: official parser found no video track")
    if not audio_tracks:
        fail(f"{label}: official parser found no audio track")

    names = list(expect["shotNames"])
    clips = []
    transitions = []
    referenced: set[str] = set()
    timeline_frames = 0
    for track in video_tracks:
        for child in list(track):
            schema = type(child).__name__
            if isinstance(child, otio.schema.Transition):
                transitions.append(child)
                continue
            if isinstance(child, otio.schema.Gap):
                duration = getattr(getattr(child, "source_range", None), "duration", None)
                timeline_frames += int(round(duration.value)) if duration is not None else 0
                continue
            if not isinstance(child, otio.schema.Clip):
                continue
            source_range = child.source_range
            if source_range is None:
                fail(f"{label}: clip {child.name!r} has no source_range")
            rate = source_range.start_time.rate
            if rate != expect["fps"]:
                fail(f"{label}: clip {child.name!r} rate is {rate}, expected {expect['fps']}")
            for url in target_urls(child):
                assert_relative_media(url)
                referenced.add(url)
                media_path = bundle_dir / url
                if not media_path.is_file():
                    fail(f"{label}: referenced media is missing in the bundle: {url}")
            clips.append(child)
            timeline_frames += int(round(source_range.duration.value))

    for track in audio_tracks:
        for child in list(track):
            if not isinstance(child, otio.schema.Clip):
                continue
            for url in target_urls(child):
                assert_relative_media(url)
                referenced.add(url)
                media_path = bundle_dir / url
                if not media_path.is_file():
                    fail(f"{label}: referenced audio is missing in the bundle: {url}")

    if [clip.name for clip in clips] != names:
        fail(f"{label}: video clip names are {[clip.name for clip in clips]!r}, expected {names!r}")

    dissolve = int(expect["dissolveFrames"])
    if dissolve % 2 == 0:
        fail(f"Proof dissolve must be odd so floor/ceil offsets differ, got {dissolve}")
    if len(transitions) != 1:
        fail(f"{label}: expected one dissolve transition, found {len(transitions)}")
    transition = transitions[0]
    if transition.transition_type != "SMPTE_Dissolve":
        fail(f"{label}: transition type is {transition.transition_type!r}")
    in_offset = int(round(transition.in_offset.value))
    out_offset = int(round(transition.out_offset.value))
    if in_offset != dissolve // 2 or out_offset != dissolve - (dissolve // 2):
        fail(
            f"{label}: dissolve offsets are {in_offset}/{out_offset}, "
            f"expected {dissolve // 2}/{dissolve - (dissolve // 2)}"
        )
    if int(round(transition.in_offset.value + transition.out_offset.value)) != dissolve:
        fail(f"{label}: dissolve duration is not {dissolve}")

    target = int(expect["targetFrames"])
    handle = int(expect["handleFrames"])
    measured = []
    for index, clip in enumerate(clips):
        source_start, body = clip_geometry(index, len(clips), target, handle, dissolve)
        actual_start = int(round(clip.source_range.start_time.value))
        actual_body = int(round(clip.source_range.duration.value))
        if actual_start != source_start or actual_body != body:
            fail(
                f"{label}: clip {clip.name} geometry is start {actual_start} body {actual_body}, "
                f"expected start {source_start} body {body}"
            )
        measured.append({"name": clip.name, "sourceStart": actual_start, "bodyDuration": actual_body})

    expected_total = target * len(clips) - dissolve
    if timeline_frames != expected_total:
        fail(f"{label}: summed video timeline frames are {timeline_frames}, expected {expected_total}")

    speaker_found = any(
        walk_metadata(getattr(clip, "metadata", None) or {}, expect["nativeSpeaker"]) for clip in clips
    )
    if not speaker_found:
        fail(f"{label}: native speaker {expect['nativeSpeaker']!r} is not on a video clip")

    media_dir = bundle_dir / "media"
    if not media_dir.is_dir():
        fail(f"{label}: bundle has no media directory")
    on_disk = sorted(
        path.relative_to(bundle_dir).as_posix()
        for path in media_dir.iterdir()
        if path.is_file()
    )
    unreferenced = [rel for rel in on_disk if rel not in referenced]
    if unreferenced:
        fail(f"{label}: media files are not referenced by the timeline: {unreferenced}")
    if not any(rel.endswith(".mp4") for rel in referenced):
        fail(f"{label}: no video media reference")
    if not any(rel.endswith((".wav", ".mp3", ".m4a", ".aac", ".flac")) for rel in referenced):
        fail(f"{label}: no audio media reference")

    return {
        "label": label,
        "timelineFrames": timeline_frames,
        "clips": measured,
        "referenced": sorted(referenced),
    }


def load_form(otio, path: Path, label: str):
    try:
        timeline = otio.adapters.read_from_file(str(path))
    except Exception as exc:
        fail(f"Official OTIO {REQUIRED_VERSION} failed to load {label} at {path}: {exc}")
    if type(timeline).__name__ != "Timeline":
        fail(f"{label}: official parser returned {type(timeline).__name__}, expected Timeline")
    return timeline


def check_otioz_bytes(archive: Path) -> None:
    try:
        with zipfile.ZipFile(archive) as archive_zip:
            version = archive_zip.read("version.txt")
    except Exception as exc:
        fail(f"Cannot read version.txt from {archive}: {exc}")
    if version != OTIOZ_VERSION_BYTES:
        fail(
            f"version.txt bytes are {version!r}, expected exact {OTIOZ_VERSION_BYTES!r} with no newline"
        )


def edit_final_clip_and_root(otio, timeline, edit_frames: int, edit_out: Path) -> dict:
    video_tracks = [track for track in list(timeline.tracks) if kind_name(track) == "video"]
    if not video_tracks:
        fail("Cannot apply trim edit: no video track")
    clips = [child for child in list(video_tracks[0]) if isinstance(child, otio.schema.Clip)]
    if not clips:
        fail("Cannot apply trim edit: video track has no clip")
    clip = clips[-1]
    if clip.source_range is None:
        fail(f"Cannot apply trim edit: final clip {clip.name!r} has no source_range")
    before = int(round(clip.source_range.duration.value))
    after = before + edit_frames
    if after <= 0:
        fail(f"Trim edit would make the final clip body non-positive: {before} + {edit_frames}")
    clip.source_range.duration.value = after

    stack = timeline.tracks
    root = getattr(stack, "source_range", None)
    if root is None or getattr(root, "duration", None) is None:
        fail("Root Stack.source_range is missing. It is the authoritative cut duration, so a clip edit alone cannot change the delivery.")
    root_before = int(round(root.duration.value))
    root_after = root_before + edit_frames
    if root_after <= 0:
        fail(f"Root trim edit would make the cut non-positive: {root_before} + {edit_frames}")
    root.duration.value = root_after

    try:
        otio.adapters.write_to_file(timeline, str(edit_out), adapter_name="otio_json")
    except Exception as exc:
        fail(f"Official parser failed to write the trimmed timeline: {exc}")
    return {
        "clip": clip.name,
        "before": before,
        "after": after,
        "delta": edit_frames,
        "rootBefore": root_before,
        "rootAfter": root_after,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify a Backlot OTIO bundle with OTIO 0.18.1")
    parser.add_argument("--otio", required=True, type=Path)
    parser.add_argument("--otiod", required=True, type=Path)
    parser.add_argument("--otioz", required=True, type=Path)
    parser.add_argument("--expect", required=True, type=Path)
    parser.add_argument("--edit-out", required=True, type=Path)
    parser.add_argument("--edit-frames", required=True, type=int)
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()

    otio = load_otio()
    expect = read_expect(args.expect)
    if not args.otiod.is_dir():
        fail(f"otiod path is not a directory: {args.otiod}")
    if not str(args.otiod).endswith(".otiod"):
        fail(f"otiod path must end in .otiod so the official adapter selects it: {args.otiod}")
    if not str(args.otioz).endswith(".otioz"):
        fail(f"otioz path must end in .otioz so the official adapter selects it: {args.otioz}")

    check_otioz_bytes(args.otioz)
    forms = {
        "otio": inspect_timeline(otio, load_form(otio, args.otio, "content.otio"), expect, args.otiod, "content.otio"),
        "otiod": inspect_timeline(otio, load_form(otio, args.otiod, "otiod"), expect, args.otiod, "otiod"),
        "otioz": inspect_timeline(otio, load_form(otio, args.otioz, "otioz"), expect, args.otiod, "otioz"),
    }
    edit = edit_final_clip_and_root(otio, load_form(otio, args.otio, "edit-source"), args.edit_frames, args.edit_out)
    report = {
        "ok": True,
        "parser": "opentimelineio",
        "version": REQUIRED_VERSION,
        "forms": forms,
        "edit": edit,
        "fidelity": "backlot-replay",
        "notProven": ["DaVinci Resolve fidelity", "NLE crossfade equivalence"],
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "version": REQUIRED_VERSION, "edit": edit}))


if __name__ == "__main__":
    main()
