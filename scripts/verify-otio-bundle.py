#!/usr/bin/env python3
"""Verify a Backlot timeline bundle with the official OpenTimelineIO parser.

Verification only. This is not a production dependency and it does not claim
DaVinci Resolve will replay the dissolve the same way Backlot does.

OTIO 0.18.1 exposes timeline and clip metadata as AnyDictionary. That type is a
Mapping and is not a dict. clip.media_references is a method, not a dict property.
"""

from __future__ import annotations

import argparse
import json
import sys
import zipfile
from collections.abc import Mapping, Sequence
from pathlib import Path


REQUIRED_VERSION = "0.18.1"
OTIOZ_VERSION_BYTES = b"1.0.0"
NATIVE_ROLES = {"native", "native_speech", "nativespeech"}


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


def is_mapping(value) -> bool:
    # Observed on 0.18.1: type name AnyDictionary, isinstance(dict) is False,
    # isinstance(Mapping) is True. The type-name check covers a binding that
    # implements the mapping protocol without registering Mapping.
    return isinstance(value, Mapping) or type(value).__name__ == "AnyDictionary"


def is_sequence(value) -> bool:
    if isinstance(value, (str, bytes, bytearray)):
        return False
    return isinstance(value, Sequence) or type(value).__name__ in {"AnyVector", "SerializableObjectVector"}


def mapping_get(value, key: str, default=None):
    if not is_mapping(value):
        return default
    try:
        if hasattr(value, "get"):
            found = value.get(key, default)
            return default if found is None else found
        return value[key]
    except (KeyError, TypeError):
        return default


def mapping_items(value):
    if not is_mapping(value):
        return []
    if hasattr(value, "items"):
        return list(value.items())
    return [(key, value[key]) for key in value]


def target_urls(clip) -> list[str]:
    urls: list[str] = []
    active = getattr(clip, "media_reference", None)
    if callable(active):
        active = active()
    active_url = getattr(active, "target_url", None) if active is not None else None
    if isinstance(active_url, str) and active_url:
        urls.append(active_url)

    # 0.18.1: media_references is a method. Reading it as a dict property drops every URL.
    refs = getattr(clip, "media_references", None)
    if callable(refs):
        refs = refs()
    items = []
    if is_mapping(refs):
        items = list(refs.values()) if hasattr(refs, "values") else [refs[key] for key in refs]
    elif is_sequence(refs):
        items = list(refs)
    for item in items:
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
    if is_mapping(value):
        return any(walk_metadata(item, needle) for _, item in mapping_items(value))
    if is_sequence(value):
        return any(walk_metadata(item, needle) for item in value)
    return False


def timeline_metadata(timeline):
    metadata = getattr(timeline, "metadata", None)
    if not is_mapping(metadata):
        fail(
            f"Official parser metadata is {type(metadata).__name__}, expected a mapping. "
            "OTIO 0.18.1 uses AnyDictionary, which is not a dict."
        )
    backlot = mapping_get(metadata, "backlot")
    if not is_mapping(backlot):
        fail(
            f"Official parser did not retain metadata.backlot as a mapping "
            f"(got {type(backlot).__name__})"
        )
    return backlot


def clip_backlot(clip):
    return mapping_get(getattr(clip, "metadata", None), "backlot")


def clip_role(clip) -> str:
    backlot = clip_backlot(clip)
    if not is_mapping(backlot):
        return ""
    role = mapping_get(backlot, "role", mapping_get(backlot, "kind", ""))
    return str(role).replace("-", "_").lower()


def assert_native_speaker(audio_clips, speaker: str, label: str) -> dict:
    native_clips = [clip for clip in audio_clips if clip_role(clip) in NATIVE_ROLES]
    if not native_clips:
        fail(f"{label}: no native-role audio clip. Video-local metadata is not the speech authority.")
    matched = [clip for clip in native_clips if walk_metadata(clip_backlot(clip), speaker)]
    if not matched:
        fail(f"{label}: native-role audio clip does not name speaker {speaker!r}")
    return {"role": clip_role(matched[0]), "name": matched[0].name, "speaker": speaker}


def digest_hex(value) -> str | None:
    if not isinstance(value, str) or ":" not in value:
        return None
    algo, hexhash = value.split(":", 1)
    if algo != "sha256" or not hexhash:
        return None
    return hexhash


def file_matches_digest(relative_path: str, digest) -> bool:
    hexhash = digest_hex(digest)
    return hexhash is not None and Path(relative_path).stem == hexhash


def caption_text_survived(backlot, bundle_dir: Path, caption_text: str, on_disk: list[str]) -> str:
    if walk_metadata(backlot, caption_text):
        return "metadata"
    digest = mapping_get(backlot, "captionsDigest")
    for relative in on_disk:
        if not file_matches_digest(relative, digest):
            continue
        try:
            body = (bundle_dir / relative).read_text(encoding="utf-8")
        except OSError as exc:
            fail(f"Cannot read caption constituent {relative}: {exc}")
        if caption_text in body:
            return relative
    fail(
        f"Caption text {caption_text!r} is neither in metadata.backlot nor in the "
        "media file named by captionsDigest"
    )


def inspect_timeline(otio, timeline, expect: dict, bundle_dir: Path, label: str) -> dict:
    backlot = timeline_metadata(timeline)
    if mapping_get(backlot, "schemaVersion") != 1:
        fail(
            f"{label}: metadata.backlot.schemaVersion is "
            f"{mapping_get(backlot, 'schemaVersion')!r}, expected 1"
        )
    if mapping_get(backlot, "productionId") != expect["productionId"]:
        fail(
            f"{label}: productionId is {mapping_get(backlot, 'productionId')!r}, "
            f"expected {expect['productionId']!r}"
        )
    if mapping_get(backlot, "fps") != expect["fps"]:
        fail(f"{label}: fps is {mapping_get(backlot, 'fps')!r}, expected {expect['fps']!r}")
    if not walk_metadata(mapping_get(backlot, "provenance"), expect["provenanceMarker"]):
        fail(f"{label}: provenance marker {expect['provenanceMarker']!r} did not survive the official load")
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
    audio_clips = []
    transitions = []
    referenced: set[str] = set()
    timeline_frames = 0
    for track in video_tracks:
        for child in list(track):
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
                if not (bundle_dir / url).is_file():
                    fail(f"{label}: referenced media is missing in the bundle: {url}")
            clips.append(child)
            timeline_frames += int(round(source_range.duration.value))

    for track in audio_tracks:
        for child in list(track):
            if not isinstance(child, otio.schema.Clip):
                continue
            audio_clips.append(child)
            for url in target_urls(child):
                assert_relative_media(url)
                referenced.add(url)
                if not (bundle_dir / url).is_file():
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

    native = assert_native_speaker(audio_clips, expect["nativeSpeaker"], label)

    media_dir = bundle_dir / "media"
    if not media_dir.is_dir():
        fail(f"{label}: bundle has no media directory")
    on_disk = sorted(
        path.relative_to(bundle_dir).as_posix()
        for path in media_dir.iterdir()
        if path.is_file()
    )
    caption_digest = mapping_get(backlot, "captionsDigest")
    caption_files = [rel for rel in on_disk if file_matches_digest(rel, caption_digest)]
    if digest_hex(caption_digest) and not caption_files:
        fail(f"{label}: captionsDigest {caption_digest!r} has no media constituent")
    unreferenced = [
        rel
        for rel in on_disk
        if rel not in referenced and not file_matches_digest(rel, caption_digest)
    ]
    if unreferenced:
        fail(f"{label}: media files are not referenced by the timeline or captionsDigest: {unreferenced}")
    if not any(rel.endswith(".mp4") for rel in referenced):
        fail(f"{label}: no video media reference")
    if not any(rel.endswith((".wav", ".mp3", ".m4a", ".aac", ".flac")) for rel in referenced):
        fail(f"{label}: no audio media reference")
    caption_where = caption_text_survived(backlot, bundle_dir, expect["captionText"], on_disk)

    return {
        "label": label,
        "timelineFrames": timeline_frames,
        "clips": measured,
        "referenced": sorted(referenced),
        "native": native,
        "caption": caption_where,
        "captionsDigest": caption_digest,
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
    clip.source_range = otio.opentime.TimeRange(
        clip.source_range.start_time,
        otio.opentime.RationalTime(after, clip.source_range.duration.rate),
    )

    stack = timeline.tracks
    root = getattr(stack, "source_range", None)
    if root is None or getattr(root, "duration", None) is None:
        fail(
            "Root Stack.source_range is missing. It is the authoritative cut duration, "
            "so a clip edit alone cannot change the delivery."
        )
    root_before = int(round(root.duration.value))
    root_after = root_before + edit_frames
    if root_after <= 0:
        fail(f"Root trim edit would make the cut non-positive: {root_before} + {edit_frames}")
    stack.source_range = otio.opentime.TimeRange(
        root.start_time,
        otio.opentime.RationalTime(root_after, root.duration.rate),
    )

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
