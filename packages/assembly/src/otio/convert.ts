import * as path from "node:path";
import type { ArtifactDigest, ShotId } from "../../../core/src/domain.ts";
import { resolveNativeSpeechWindow, type NativeSpeech } from "../../../core/src/speech.ts";
import type { AmbientBedSpec, SoundEffectSpec } from "../remotion/types.ts";
import type {
  AssemblyBedPlacement,
  AssemblyEffectPlacement,
} from "../../../core/src/ports.ts";
import type {
  Timeline,
  TimelineNarrationPlacement,
  TimelineShotPlacement,
  TimelineTransitionPlacement,
} from "../timeline.ts";
import {
  createRationalTime,
  createTimeRange,
  type BacklotMetadata,
  type MediaReferenceDescriptor,
  type OtioClip,
  type OtioExternalReference,
  type OtioGap,
  type OtioMarker,
  type OtioStack,
  type OtioTimeline,
  type OtioTrack,
  type OtioTrackChild,
  type OtioTransition,
  type ResolvedAssembly,
  type ResolvedAssemblyNarration,
  type ResolvedAssemblyShot,
  type ResolvedMediaDescriptor,
} from "./schema.ts";

// ============================================================================
// Media Extension & Path Helpers
// ============================================================================

/**
 * Returns standard file extension for mediaType.
 */
export function mediaExtension(mediaType: string, fallback = "mp4"): string {
  switch (mediaType) {
    case "audio/mpeg":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/flac":
      return "flac";
    case "audio/mp4":
    case "audio/aac":
      return "m4a";
    case "video/mp4":
      return "mp4";
    case "application/json":
      return "json";
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    default:
      return fallback;
  }
}

/**
 * Returns canonical relative POSIX path: "media/<sha256>.<ext>"
 */
export function mediaRelativePath(digest: ArtifactDigest, mediaType: string): string {
  const cleanDigest = digest.replace(/^sha256:/, "");
  const ext = mediaExtension(mediaType, "mp4");
  return `media/${cleanDigest}.${ext}`;
}

/**
 * Extracts ArtifactDigest from relative POSIX URL "media/<sha256>.<ext>"
 */
export function digestFromTargetUrl(targetUrl: string): ArtifactDigest {
  const basename = path.posix.basename(targetUrl);
  const dotIndex = basename.indexOf(".");
  const hash = dotIndex >= 0 ? basename.slice(0, dotIndex) : basename;
  return (hash.startsWith("sha256:") ? hash : `sha256:${hash}`) as ArtifactDigest;
}

// ============================================================================
// Media Extraction
// ============================================================================

/**
 * Extracts all unique media files referenced by an OTIO timeline.
 */
export function extractMediaReferences(timeline: OtioTimeline): readonly MediaReferenceDescriptor[] {
  const references = new Map<ArtifactDigest, MediaReferenceDescriptor>();

  function scanTrackChildren(children: readonly OtioTrackChild[]) {
    for (const child of children) {
      if (child.OTIO_SCHEMA === "Clip.2") {
        for (const ref of Object.values(child.media_references)) {
          if (ref.OTIO_SCHEMA === "ExternalReference.1" && ref.target_url) {
            const digest = (child.metadata?.backlot?.digest as ArtifactDigest) || digestFromTargetUrl(ref.target_url);
            const kind = child.metadata?.backlot?.kind as MediaReferenceDescriptor["kind"];
            if (!references.has(digest)) {
              references.set(digest, {
                digest,
                targetUrl: ref.target_url,
                kind,
              });
            }
          }
        }
      }
    }
  }

  function scanStack(stack: OtioStack) {
    for (const child of stack.children) {
      if (child.OTIO_SCHEMA === "Track.1") {
        scanTrackChildren(child.children);
      } else if (child.OTIO_SCHEMA === "Stack.1") {
        scanStack(child);
      }
    }
  }

  if (timeline.tracks) {
    scanStack(timeline.tracks);
  }

  // Check metadata for captionsDigest
  const captionsDigest = timeline.metadata?.backlot?.captionsDigest;
  if (captionsDigest && !references.has(captionsDigest)) {
    references.set(captionsDigest, {
      digest: captionsDigest,
      targetUrl: mediaRelativePath(captionsDigest, "application/json"),
      kind: "caption",
      mediaType: "application/json",
    });
  }

  return Array.from(references.values());
}

// ============================================================================
// Encoder: ResolvedAssembly -> OtioTimeline
// ============================================================================

/**
 * Encodes a ResolvedAssembly into a canonical OpenTimelineIO Timeline.1 document.
 *
 * Video geometry rules:
 * - Transitions have ZERO duration in track timeline; overlap is not subtracted twice.
 * - D dissolve offsets: in_offset = floor(D/2), out_offset = D - floor(D/2).
 * - Shorten shot clip body by floor(incomingD/2) + ceil(outgoingD/2).
 * - Source start advances by floor(incomingD/2).
 * - Example: Two 60-frame shots with 12-frame dissolve -> two 54-frame bodies + 6/6 transition = 108 total.
 * - Markers reside on root Stack.1, NEVER Timeline.markers.
 */
export function assemblyToOtio(assembly: ResolvedAssembly): OtioTimeline {
  const { fps, totalFrames } = assembly;

  // 1. Build Video Tracks
  // Support serial shots with cuts/dissolves, as well as explicit layered geometry.
  const videoTracks: OtioTrack[] = [];

  // Group shots by layer (if specified in metadata, else detect concurrent overlaps)
  // For standard backlot assembly, shots are serial on V1.
  const shotList = [...assembly.timeline.shots];

  // We can assign shots to layers:
  interface TrackAssignment {
    name: string;
    shots: TimelineShotPlacement[];
  }
  const trackAssignments: TrackAssignment[] = [{ name: "V1", shots: [] }];

  for (const shot of shotList) {
    let placed = false;
    for (const assignment of trackAssignments) {
      const last = assignment.shots[assignment.shots.length - 1];
      if (!last) {
        assignment.shots.push(shot);
        placed = true;
        break;
      }
      // Check if this shot follows last shot sequentially (or with a dissolve)
      const outgoingD = last.outgoingDissolveFrames ?? 0;
      const expectedStart = last.timelineEndFrame - outgoingD;
      if (shot.timelineStartFrame >= expectedStart) {
        assignment.shots.push(shot);
        placed = true;
        break;
      }
    }
    if (!placed) {
      // Overlapping concurrently without a transition: allocate new layer
      const newLayerName = `V${trackAssignments.length + 1}`;
      trackAssignments.push({ name: newLayerName, shots: [shot] });
    }
  }

  for (const assignment of trackAssignments) {
    const children: OtioTrackChild[] = [];
    let currentTrackFrame = 0;

    for (let i = 0; i < assignment.shots.length; i++) {
      const shot = assignment.shots[i]!;
      const incomingD = shot.incomingDissolveFrames ?? 0;
      const outgoingD = shot.outgoingDissolveFrames ?? 0;

      // Check for leading gap
      if (shot.timelineStartFrame > currentTrackFrame) {
        const gapDuration = shot.timelineStartFrame - currentTrackFrame;
        children.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          metadata: {},
          source_range: createTimeRange(0, gapDuration, fps),
          effects: [],
          markers: [],
          enabled: true,
          color: null,
        });
        currentTrackFrame += gapDuration;
      }

      // Compute clip body duration and source start:
      // Shorten body by floor(incomingD/2) + ceil(outgoingD/2)
      const incomingShorten = Math.floor(incomingD / 2);
      const outgoingShorten = Math.ceil(outgoingD / 2);
      const bodyDuration = Math.max(1, shot.durationInFrames - incomingShorten - outgoingShorten);
      const sourceStart = shot.inFrame + incomingShorten;

      const mediaPath = shot.digest
        ? mediaRelativePath(shot.digest, "video/mp4")
        : `media/${shot.shotId}.mp4`;

      const mediaRef: OtioExternalReference = {
        OTIO_SCHEMA: "ExternalReference.1",
        metadata: {},
        name: "",
        available_range: null,
        available_image_bounds: null,
        target_url: mediaPath,
      };

      const resolvedShotData = assembly.shots.find((s) => s.shotId === shot.shotId);

      const clip: OtioClip = {
        OTIO_SCHEMA: "Clip.2",
        name: shot.shotId,
        metadata: {
          backlot: {
            kind: "shot",
            shotId: shot.shotId,
            digest: shot.digest,
            targetFrames: shot.durationInFrames,
            inFrame: shot.inFrame,
            outFrame: shot.outFrame,
            incomingDissolveFrames: incomingD,
            outgoingDissolveFrames: outgoingD,
            ...(shot.nativeSpeech ? { nativeSpeech: shot.nativeSpeech } : {}),
            ...(resolvedShotData?.metadata ?? {}),
          },
        },
        source_range: createTimeRange(sourceStart, bodyDuration, fps),
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        media_references: {
          DEFAULT_MEDIA: mediaRef,
        },
        active_media_reference_key: "DEFAULT_MEDIA",
      };

      children.push(clip);
      currentTrackFrame += bodyDuration;

      // Insert transition if outgoing dissolve exists
      if (outgoingD > 0 && i < assignment.shots.length - 1) {
        const inOffset = Math.floor(outgoingD / 2);
        const outOffset = outgoingD - inOffset;

        const nextShot = assignment.shots[i + 1]!;
        const transition: OtioTransition = {
          OTIO_SCHEMA: "Transition.1",
          name: "dissolve",
          metadata: {
            backlot: {
              kind: "dissolve",
              frames: outgoingD,
              fromShotId: shot.shotId,
              toShotId: nextShot.shotId,
            },
          },
          transition_type: "SMPTE_Dissolve",
          in_offset: createRationalTime(inOffset, fps),
          out_offset: createRationalTime(outOffset, fps),
        };
        children.push(transition);
        // Note: transition has 0 duration in OTIO track
      }
    }

    videoTracks.push({
      OTIO_SCHEMA: "Track.1",
      name: assignment.name,
      kind: "Video",
      metadata: {},
      source_range: null,
      effects: [],
      markers: [],
      enabled: true,
      color: null,
      children,
    });
  }

  // 2. Build Audio Tracks
  const audioTracks: OtioTrack[] = [];

  // Narration Track(s)
  if (assembly.narration && assembly.narration.length > 0) {
    const narrationCues = [...assembly.narration].sort((a, b) => a.startFrame - b.startFrame);
    const narrationChildren: OtioTrackChild[] = [];
    let currentAudioFrame = 0;

    for (const cue of narrationCues) {
      if (cue.startFrame >= totalFrames) continue;

      if (cue.startFrame > currentAudioFrame) {
        const gapDuration = cue.startFrame - currentAudioFrame;
        narrationChildren.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          metadata: {},
          source_range: createTimeRange(0, gapDuration, fps),
          effects: [],
          markers: [],
          enabled: true,
          color: null,
        });
        currentAudioFrame += gapDuration;
      }

      // Trim cue if it extends beyond totalFrames
      const maxDuration = Math.max(1, totalFrames - cue.startFrame);
      const cueDuration = Math.min(cue.durationFrames, maxDuration);

      const targetUrl = mediaRelativePath(cue.digest, "audio/wav");
      const clip: OtioClip = {
        OTIO_SCHEMA: "Clip.2",
        name: cue.cueId,
        metadata: {
          backlot: {
            kind: "narration",
            cueId: cue.cueId,
            digest: cue.digest,
            speakerId: cue.speakerId,
            text: cue.text,
            volume: cue.volume,
            duckTo: cue.duckTo,
          },
        },
        source_range: createTimeRange(0, cueDuration, fps),
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        media_references: {
          DEFAULT_MEDIA: {
            OTIO_SCHEMA: "ExternalReference.1",
            metadata: {},
            name: "",
            available_range: null,
            available_image_bounds: null,
            target_url: targetUrl,
          },
        },
        active_media_reference_key: "DEFAULT_MEDIA",
      };
      narrationChildren.push(clip);
      currentAudioFrame += cueDuration;
    }

    if (narrationChildren.length > 0) {
      audioTracks.push({
        OTIO_SCHEMA: "Track.1",
        name: "Narration",
        kind: "Audio",
        metadata: {},
        source_range: null,
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        children: narrationChildren,
      });
    }
  }

  // Native Speech Track
  const nativeSpeechShots = assembly.timeline.shots.filter((s) => s.nativeSpeech);
  if (nativeSpeechShots.length > 0) {
    const nativeChildren: OtioTrackChild[] = [];
    let currentNativeFrame = 0;

    for (const shot of nativeSpeechShots) {
      const native = shot.nativeSpeech!;
      const speechStart = shot.timelineStartFrame + (native.fromFrame - shot.inFrame);
      const speechDuration = native.toFrame - native.fromFrame;

      if (speechStart >= totalFrames || speechDuration <= 0) continue;

      if (speechStart > currentNativeFrame) {
        const gapDuration = speechStart - currentNativeFrame;
        nativeChildren.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          metadata: {},
          source_range: createTimeRange(0, gapDuration, fps),
          effects: [],
          markers: [],
          enabled: true,
          color: null,
        });
        currentNativeFrame += gapDuration;
      }

      const maxDuration = Math.max(1, totalFrames - speechStart);
      const actualDuration = Math.min(speechDuration, maxDuration);

      const targetUrl = shot.digest
        ? mediaRelativePath(shot.digest, "video/mp4")
        : `media/${shot.shotId}.mp4`;

      nativeChildren.push({
        OTIO_SCHEMA: "Clip.2",
        name: `native_${shot.shotId}`,
        metadata: {
          backlot: {
            kind: "native_speech",
            shotId: shot.shotId,
            nativeSpeech: native,
          },
        },
        source_range: createTimeRange(native.fromFrame, actualDuration, fps),
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        media_references: {
          DEFAULT_MEDIA: {
            OTIO_SCHEMA: "ExternalReference.1",
            metadata: {},
            name: "",
            available_range: null,
            available_image_bounds: null,
            target_url: targetUrl,
          },
        },
        active_media_reference_key: "DEFAULT_MEDIA",
      });
      currentNativeFrame += actualDuration;
    }

    if (nativeChildren.length > 0) {
      audioTracks.push({
        OTIO_SCHEMA: "Track.1",
        name: "Native_Speech",
        kind: "Audio",
        metadata: {},
        source_range: null,
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        children: nativeChildren,
      });
    }
  }

  // Music Track
  if (assembly.music && totalFrames > 0) {
    const targetUrl = mediaRelativePath(assembly.music.digest, "audio/mp3");
    audioTracks.push({
      OTIO_SCHEMA: "Track.1",
      name: "Music",
      kind: "Audio",
      metadata: {},
      source_range: null,
      effects: [],
      markers: [],
      enabled: true,
      color: null,
      children: [
        {
          OTIO_SCHEMA: "Clip.2",
          name: "music",
          metadata: {
            backlot: {
              kind: "music",
              digest: assembly.music.digest,
              volume: assembly.music.volume,
              duckedVolume: assembly.music.duckedVolume,
            },
          },
          source_range: createTimeRange(0, totalFrames, fps),
          effects: [],
          markers: [],
          enabled: true,
          color: null,
          media_references: {
            DEFAULT_MEDIA: {
              OTIO_SCHEMA: "ExternalReference.1",
              metadata: {},
              name: "",
              available_range: null,
              available_image_bounds: null,
              target_url: targetUrl,
            },
          },
          active_media_reference_key: "DEFAULT_MEDIA",
        },
      ],
    });
  }

  // Ambient Beds Track
  if (assembly.ambientBeds && assembly.ambientBeds.length > 0) {
    const bedChildren: OtioTrackChild[] = [];
    let currentBedFrame = 0;

    for (const bed of assembly.ambientBeds) {
      if (bed.startFrame >= totalFrames) continue;

      if (bed.startFrame > currentBedFrame) {
        const gapDuration = bed.startFrame - currentBedFrame;
        bedChildren.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          metadata: {},
          source_range: createTimeRange(0, gapDuration, fps),
          effects: [],
          markers: [],
          enabled: true,
          color: null,
        });
        currentBedFrame += gapDuration;
      }

      const maxDuration = Math.max(1, totalFrames - bed.startFrame);
      const bedDuration = Math.min(bed.durationInFrames, maxDuration);
      const targetUrl = mediaRelativePath(bed.digest, "audio/wav");

      bedChildren.push({
        OTIO_SCHEMA: "Clip.2",
        name: bed.id,
        metadata: {
          backlot: {
            kind: "bed",
            ...bed,
          },
        },
        source_range: createTimeRange(0, bedDuration, fps),
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        media_references: {
          DEFAULT_MEDIA: {
            OTIO_SCHEMA: "ExternalReference.1",
            metadata: {},
            name: "",
            available_range: null,
            available_image_bounds: null,
            target_url: targetUrl,
          },
        },
        active_media_reference_key: "DEFAULT_MEDIA",
      });
      currentBedFrame += bedDuration;
    }

    if (bedChildren.length > 0) {
      audioTracks.push({
        OTIO_SCHEMA: "Track.1",
        name: "Ambient_Beds",
        kind: "Audio",
        metadata: {},
        source_range: null,
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        children: bedChildren,
      });
    }
  }

  // Sound Effects Track
  if (assembly.soundEffects && assembly.soundEffects.length > 0) {
    const sfxChildren: OtioTrackChild[] = [];
    let currentSfxFrame = 0;

    for (const sfx of assembly.soundEffects) {
      if (sfx.triggerFrame >= totalFrames) continue;

      if (sfx.triggerFrame > currentSfxFrame) {
        const gapDuration = sfx.triggerFrame - currentSfxFrame;
        sfxChildren.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          metadata: {},
          source_range: createTimeRange(0, gapDuration, fps),
          effects: [],
          markers: [],
          enabled: true,
          color: null,
        });
        currentSfxFrame += gapDuration;
      }

      const nominalDuration = sfx.durationInFrames ?? 30;
      const maxDuration = Math.max(1, totalFrames - sfx.triggerFrame);
      const sfxDuration = Math.min(nominalDuration, maxDuration);
      const targetUrl = mediaRelativePath(sfx.digest, "audio/wav");

      sfxChildren.push({
        OTIO_SCHEMA: "Clip.2",
        name: sfx.id,
        metadata: {
          backlot: {
            kind: "effect",
            ...sfx,
          },
        },
        source_range: createTimeRange(0, sfxDuration, fps),
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        media_references: {
          DEFAULT_MEDIA: {
            OTIO_SCHEMA: "ExternalReference.1",
            metadata: {},
            name: "",
            available_range: null,
            available_image_bounds: null,
            target_url: targetUrl,
          },
        },
        active_media_reference_key: "DEFAULT_MEDIA",
      });
      currentSfxFrame += sfxDuration;
    }

    if (sfxChildren.length > 0) {
      audioTracks.push({
        OTIO_SCHEMA: "Track.1",
        name: "Sound_Effects",
        kind: "Audio",
        metadata: {},
        source_range: null,
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        children: sfxChildren,
      });
    }
  }

  // 3. Stack Markers (Root stack markers, NEVER Timeline.markers)
  const stackMarkers: OtioMarker[] = [];

  // Shot boundary markers
  for (const shot of assembly.timeline.shots) {
    stackMarkers.push({
      OTIO_SCHEMA: "Marker.2",
      name: shot.shotId,
      color: "BLUE",
      marked_range: createTimeRange(shot.timelineStartFrame, 1, fps),
      comment: `Shot ${shot.shotId}`,
      metadata: {},
    });
  }

  // Narration markers
  for (const cue of assembly.narration) {
    stackMarkers.push({
      OTIO_SCHEMA: "Marker.2",
      name: cue.cueId,
      color: "GREEN",
      marked_range: createTimeRange(cue.startFrame, cue.durationFrames, fps),
      comment: cue.text ?? `Narration ${cue.cueId}`,
      metadata: {},
    });
  }

  // 4. Backlot Metadata Namespace
  const backlotMetadata: BacklotMetadata = {
    schemaVersion: 1,
    productionId: assembly.productionId,
    width: assembly.width,
    height: assembly.height,
    fps: assembly.fps,
    totalFrames: assembly.totalFrames,
    seed: assembly.seed,
    ...(assembly.resolveFrames !== undefined ? { resolveFrames: assembly.resolveFrames } : {}),
    ...(assembly.musicResolveFrames !== undefined ? { musicResolveFrames: assembly.musicResolveFrames } : {}),
    ...(assembly.persistComposite !== undefined ? { persistComposite: assembly.persistComposite } : {}),
    ...(assembly.filmLook !== undefined ? { filmLook: assembly.filmLook } : {}),
    ...(assembly.loudness !== undefined ? { loudness: assembly.loudness } : {}),
    ...(assembly.captions !== undefined ? { captions: assembly.captions } : {}),
    ...(assembly.captionsDigest !== undefined ? { captionsDigest: assembly.captionsDigest } : {}),
    ...(assembly.graphics !== undefined ? { graphics: assembly.graphics } : {}),
    ...(assembly.provenance !== undefined ? { provenance: assembly.provenance } : {}),
    ...(assembly.music !== undefined ? { music: assembly.music } : {}),
    ...(assembly.ambientBeds !== undefined ? { ambientBeds: assembly.ambientBeds } : {}),
    ...(assembly.soundEffects !== undefined ? { soundEffects: assembly.soundEffects } : {}),
  };

  const stack: OtioStack = {
    OTIO_SCHEMA: "Stack.1",
    name: "tracks",
    metadata: {},
    source_range: null,
    effects: [],
    markers: stackMarkers,
    enabled: true,
    color: null,
    children: [...videoTracks, ...audioTracks],
  };

  return {
    OTIO_SCHEMA: "Timeline.1",
    name: `backlot_${assembly.productionId}`,
    global_start_time: null,
    metadata: {
      backlot: backlotMetadata,
    },
    tracks: stack,
  };
}

// ============================================================================
// Decoder: OtioTimeline -> ResolvedAssembly
// ============================================================================

/**
 * Decodes an OpenTimelineIO Timeline.1 document back into a ResolvedAssembly.
 *
 * Derives geometry strictly from standard OTIO tracks and markers, allowing
 * official OTIO tools/parsers to edit durations, trims, and transitions authoritatively.
 */
export function otioToAssembly(timeline: OtioTimeline): ResolvedAssembly {
  if (timeline.OTIO_SCHEMA !== "Timeline.1") {
    throw new Error(`Expected Timeline.1 OTIO_SCHEMA, got ${timeline.OTIO_SCHEMA}`);
  }

  const meta = timeline.metadata?.backlot;
  if (!meta || meta.schemaVersion !== 1) {
    throw new Error(
      `Invalid or missing metadata.backlot.schemaVersion (expected 1, got ${meta?.schemaVersion})`,
    );
  }

  const fps = meta.fps;
  const width = meta.width;
  const height = meta.height;
  const productionId = meta.productionId;
  const seed = meta.seed;

  const tracks = timeline.tracks?.children || [];
  const videoTracks = tracks.filter((t): t is OtioTrack => t.OTIO_SCHEMA === "Track.1" && t.kind === "Video");
  const audioTracks = tracks.filter((t): t is OtioTrack => t.OTIO_SCHEMA === "Track.1" && t.kind === "Audio");

  // 1. Decode Video Tracks (derive shots, trims, transitions)
  const shotPlacements: TimelineShotPlacement[] = [];
  const transitionPlacements: TimelineTransitionPlacement[] = [];
  const resolvedShots: ResolvedAssemblyShot[] = [];

  for (let trackIdx = 0; trackIdx < videoTracks.length; trackIdx++) {
    const vTrack = videoTracks[trackIdx]!;
    const children = vTrack.children;

    // Track running timeline start frame
    let currentStartFrame = 0;

    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;

      if (child.OTIO_SCHEMA === "Gap.1") {
        const gapFrames = child.source_range ? Math.round(child.source_range.duration.value) : 0;
        currentStartFrame += gapFrames;
        continue;
      }

      if (child.OTIO_SCHEMA === "Clip.2") {
        const clip = child;
        const shotId = (clip.metadata?.backlot?.shotId as ShotId) || (clip.name as ShotId);

        // Find adjacent transitions
        const prevChild = i > 0 ? children[i - 1] : null;
        const nextChild = i < children.length - 1 ? children[i + 1] : null;

        let incomingD = 0;
        if (prevChild && prevChild.OTIO_SCHEMA === "Transition.1") {
          const trans = prevChild;
          if (trans.transition_type === "SMPTE_Dissolve" || trans.name === "dissolve") {
            incomingD = Math.round(trans.in_offset.value + trans.out_offset.value);
          }
        }

        let outgoingD = 0;
        if (nextChild && nextChild.OTIO_SCHEMA === "Transition.1") {
          const trans = nextChild;
          if (trans.transition_type === "SMPTE_Dissolve" || trans.name === "dissolve") {
            outgoingD = Math.round(trans.in_offset.value + trans.out_offset.value);
          }
        }

        // Standard OTIO geometry formulas:
        // durationInFrames = bodyDuration + floor(incomingD/2) + ceil(outgoingD/2)
        // inFrame = sourceStart - floor(incomingD/2)
        // outFrame = inFrame + durationInFrames + outgoingD
        const clipBodyDuration = clip.source_range ? Math.round(clip.source_range.duration.value) : 0;
        const clipSourceStart = clip.source_range ? Math.round(clip.source_range.start_time.value) : 0;

        const incomingShorten = Math.floor(incomingD / 2);
        const outgoingShorten = Math.ceil(outgoingD / 2);
        const durationInFrames = clipBodyDuration + incomingShorten + outgoingShorten;
        const inFrame = Math.max(0, clipSourceStart - incomingShorten);
        const outFrame = inFrame + durationInFrames + outgoingD;

        const timelineStartFrame = currentStartFrame;
        const timelineEndFrame = timelineStartFrame + durationInFrames;

        // Resolve digest
        let digest = clip.metadata?.backlot?.digest as ArtifactDigest | undefined;
        if (!digest) {
          const activeKey = clip.active_media_reference_key || "DEFAULT_MEDIA";
          const ref = clip.media_references[activeKey];
          if (ref && ref.target_url) {
            digest = digestFromTargetUrl(ref.target_url);
          }
        }

        // Native speech
        let placedNativeSpeech: TimelineShotPlacement["nativeSpeech"];
        const rawNative = clip.metadata?.backlot?.nativeSpeech as NativeSpeech | undefined;
        if (rawNative) {
          const window = resolveNativeSpeechWindow(
            shotId,
            rawNative,
            inFrame,
            inFrame + durationInFrames,
          );
          placedNativeSpeech = {
            speakerId: rawNative.speakerId,
            text: rawNative.text,
            ...window,
          };
        }

        const placement: TimelineShotPlacement = {
          shotId,
          digest,
          timelineStartFrame,
          timelineEndFrame,
          durationInFrames,
          inFrame,
          outFrame,
          incomingDissolveFrames: incomingD,
          outgoingDissolveFrames: outgoingD,
          ...(placedNativeSpeech ? { nativeSpeech: placedNativeSpeech } : {}),
        };
        shotPlacements.push(placement);

        resolvedShots.push({
          shotId,
          digest: digest || ("" as ArtifactDigest),
          inFrame,
          outFrame,
          timelineStartFrame,
          durationInFrames,
          incomingDissolveFrames: incomingD,
          outgoingDissolveFrames: outgoingD,
          nativeSpeech: placedNativeSpeech,
          metadata: clip.metadata?.backlot as Record<string, unknown> | undefined,
        });

        // Record transition placement if outgoing dissolve
        if (outgoingD > 0 && nextChild && nextChild.OTIO_SCHEMA === "Transition.1") {
          // Look ahead to next clip
          const nextClipIdx = i + 2;
          const nextClip = nextClipIdx < children.length ? children[nextClipIdx] : null;
          const toShotId = nextClip && nextClip.OTIO_SCHEMA === "Clip.2"
            ? ((nextClip.metadata?.backlot?.shotId as ShotId) || (nextClip.name as ShotId))
            : ("" as ShotId);

          transitionPlacements.push({
            fromShotId: shotId,
            toShotId,
            kind: "dissolve",
            frames: outgoingD,
            startFrame: timelineEndFrame - outgoingD,
          });

          // Next shot begins at timelineEndFrame minus outgoingD (dissolve overlap)
          currentStartFrame = timelineEndFrame - outgoingD;
        } else {
          // Direct cut
          currentStartFrame = timelineEndFrame;
        }
      }
    }
  }

  // 2. Decode Audio Tracks
  const narrationPlacements: TimelineNarrationPlacement[] = [];
  const resolvedNarration: ResolvedAssemblyNarration[] = [];
  let decodedMusic: ResolvedAssembly["music"] = meta.music ?? null;
  const decodedBeds: AssemblyBedPlacement[] = [];
  const decodedEffects: AssemblyEffectPlacement[] = [];

  for (const aTrack of audioTracks) {
    let currentAudioFrame = 0;
    const isNarration = aTrack.name.toLowerCase().includes("narration");
    const isMusic = aTrack.name.toLowerCase().includes("music");
    const isBed = aTrack.name.toLowerCase().includes("bed");
    const isSfx = aTrack.name.toLowerCase().includes("effect");

    for (const child of aTrack.children) {
      if (child.OTIO_SCHEMA === "Gap.1") {
        const gapFrames = child.source_range ? Math.round(child.source_range.duration.value) : 0;
        currentAudioFrame += gapFrames;
        continue;
      }

      if (child.OTIO_SCHEMA === "Clip.2") {
        const clip = child;
        const clipDuration = clip.source_range ? Math.round(clip.source_range.duration.value) : 0;
        const startFrame = currentAudioFrame;
        const endFrame = startFrame + clipDuration;

        let digest = clip.metadata?.backlot?.digest as ArtifactDigest | undefined;
        if (!digest) {
          const activeKey = clip.active_media_reference_key || "DEFAULT_MEDIA";
          const ref = clip.media_references[activeKey];
          if (ref && ref.target_url) {
            digest = digestFromTargetUrl(ref.target_url);
          }
        }

        if (isNarration || clip.metadata?.backlot?.kind === "narration" || clip.metadata?.backlot?.cueId) {
          const cueId = (clip.metadata?.backlot?.cueId as string) || clip.name;
          const speakerId = clip.metadata?.backlot?.speakerId as string | undefined;
          const text = clip.metadata?.backlot?.text as string | undefined;
          const volume = clip.metadata?.backlot?.volume as number | undefined;
          const duckTo = clip.metadata?.backlot?.duckTo as number | undefined;

          narrationPlacements.push({
            cueId,
            digest,
            startFrame,
            durationInFrames: clipDuration,
            endFrame,
            duckTo,
          });

          resolvedNarration.push({
            cueId,
            digest: digest || ("" as ArtifactDigest),
            startFrame,
            durationFrames: clipDuration,
            endFrame,
            speakerId,
            text,
            volume,
            duckTo,
          });
        } else if (isMusic || clip.metadata?.backlot?.kind === "music") {
          decodedMusic = {
            digest: digest || ("" as ArtifactDigest),
            volume: clip.metadata?.backlot?.volume as number | undefined,
            duckedVolume: clip.metadata?.backlot?.duckedVolume as number | undefined,
          };
        } else if (isBed || clip.metadata?.backlot?.kind === "bed") {
          decodedBeds.push({
            id: clip.name,
            digest: digest || ("" as ArtifactDigest),
            startFrame,
            durationInFrames: clipDuration,
            volume: clip.metadata?.backlot?.volume as number | undefined,
            fadeInFrames: clip.metadata?.backlot?.fadeInFrames as number | undefined,
            fadeOutFrames: clip.metadata?.backlot?.fadeOutFrames as number | undefined,
          });
        } else if (isSfx || clip.metadata?.backlot?.kind === "effect") {
          decodedEffects.push({
            id: clip.name,
            digest: digest || ("" as ArtifactDigest),
            triggerFrame: startFrame,
            durationInFrames: clipDuration,
            volume: clip.metadata?.backlot?.volume as number | undefined,
          });
        }

        currentAudioFrame += clipDuration;
      }
    }
  }

  // Determine computed total frames from video track (authoritative)
  let computedTotalFrames = 0;
  for (const s of shotPlacements) {
    if (s.timelineEndFrame > computedTotalFrames) {
      computedTotalFrames = s.timelineEndFrame;
    }
  }
  if (computedTotalFrames === 0) {
    computedTotalFrames = meta.totalFrames || 0;
  }

  // 3. Assemble Timeline and ResolvedAssembly
  const timelineBeds: readonly AmbientBedSpec[] = decodedBeds.map((b) => ({
    id: b.id,
    audioSrc: mediaRelativePath(b.digest, "audio/wav"),
    startFrame: b.startFrame,
    durationInFrames: b.durationInFrames,
    ...(b.volume !== undefined ? { volume: b.volume } : {}),
    ...(b.fadeInFrames !== undefined ? { fadeInFrames: b.fadeInFrames } : {}),
    ...(b.fadeOutFrames !== undefined ? { fadeOutFrames: b.fadeOutFrames } : {}),
  }));

  const timelineEffects: readonly SoundEffectSpec[] = decodedEffects.map((e) => ({
    id: e.id,
    audioSrc: mediaRelativePath(e.digest, "audio/wav"),
    triggerFrame: e.triggerFrame,
    ...(e.durationInFrames !== undefined ? { durationInFrames: e.durationInFrames } : {}),
    ...(e.volume !== undefined ? { volume: e.volume } : {}),
  }));

  const timelineObj: Timeline = {
    fps,
    totalFrames: computedTotalFrames,
    shots: shotPlacements,
    transitions: transitionPlacements,
    narration: narrationPlacements,
    ...(timelineBeds.length > 0 ? { ambientBeds: timelineBeds } : {}),
    ...(timelineEffects.length > 0 ? { soundEffects: timelineEffects } : {}),
  };

  // Build media descriptors
  const mediaDescriptors: ResolvedMediaDescriptor[] = [];
  const seenMedia = new Set<string>();

  for (const s of resolvedShots) {
    if (s.digest && !seenMedia.has(s.digest)) {
      seenMedia.add(s.digest);
      mediaDescriptors.push({
        digest: s.digest,
        mediaType: "video/mp4",
        relativePath: mediaRelativePath(s.digest, "video/mp4"),
        kind: "shot",
        shotId: s.shotId,
      });
    }
  }

  for (const n of resolvedNarration) {
    if (n.digest && !seenMedia.has(n.digest)) {
      seenMedia.add(n.digest);
      mediaDescriptors.push({
        digest: n.digest,
        mediaType: "audio/wav",
        relativePath: mediaRelativePath(n.digest, "audio/wav"),
        kind: "narration",
        cueId: n.cueId,
      });
    }
  }

  if (decodedMusic && decodedMusic.digest && !seenMedia.has(decodedMusic.digest)) {
    seenMedia.add(decodedMusic.digest);
    mediaDescriptors.push({
      digest: decodedMusic.digest,
      mediaType: "audio/mp3",
      relativePath: mediaRelativePath(decodedMusic.digest, "audio/mp3"),
      kind: "music",
    });
  }

  for (const b of decodedBeds) {
    if (b.digest && !seenMedia.has(b.digest)) {
      seenMedia.add(b.digest);
      mediaDescriptors.push({
        digest: b.digest,
        mediaType: "audio/wav",
        relativePath: mediaRelativePath(b.digest, "audio/wav"),
        kind: "bed",
        id: b.id,
      });
    }
  }

  for (const e of decodedEffects) {
    if (e.digest && !seenMedia.has(e.digest)) {
      seenMedia.add(e.digest);
      mediaDescriptors.push({
        digest: e.digest,
        mediaType: "audio/wav",
        relativePath: mediaRelativePath(e.digest, "audio/wav"),
        kind: "effect",
        id: e.id,
      });
    }
  }

  if (meta.captionsDigest && !seenMedia.has(meta.captionsDigest)) {
    seenMedia.add(meta.captionsDigest);
    mediaDescriptors.push({
      digest: meta.captionsDigest,
      mediaType: "application/json",
      relativePath: mediaRelativePath(meta.captionsDigest, "application/json"),
      kind: "caption",
    });
  }

  return {
    productionId,
    width,
    height,
    fps,
    totalFrames: computedTotalFrames,
    timeline: timelineObj,
    media: mediaDescriptors,
    shots: resolvedShots,
    narration: resolvedNarration,
    music: decodedMusic,
    ambientBeds: decodedBeds.length > 0 ? decodedBeds : meta.ambientBeds,
    soundEffects: decodedEffects.length > 0 ? decodedEffects : meta.soundEffects,
    captions: meta.captions,
    captionsDigest: meta.captionsDigest,
    graphics: meta.graphics,
    seed,
    resolveFrames: meta.resolveFrames,
    musicResolveFrames: meta.musicResolveFrames,
    filmLook: meta.filmLook,
    loudness: meta.loudness,
    persistComposite: meta.persistComposite,
    provenance: meta.provenance,
  };
}

// ============================================================================
// Serialization / Deserialization Helpers
// ============================================================================

/**
 * Serializes an OtioTimeline or ResolvedAssembly to formatted JSON string.
 */
export function serializeOtio(input: OtioTimeline | ResolvedAssembly): string {
  const otioDoc = "OTIO_SCHEMA" in input ? input : assemblyToOtio(input);
  return JSON.stringify(otioDoc, null, 2);
}

/**
 * Parses an OTIO JSON string into an OtioTimeline.
 */
export function deserializeOtio(json: string): OtioTimeline {
  const parsed = JSON.parse(json);
  if (!parsed || parsed.OTIO_SCHEMA !== "Timeline.1") {
    throw new Error(`Invalid OTIO document: expected OTIO_SCHEMA="Timeline.1"`);
  }
  return parsed as OtioTimeline;
}

/**
 * Parses an OTIO JSON string directly into a ResolvedAssembly.
 */
export function parseOtioToAssembly(json: string): ResolvedAssembly {
  const otio = deserializeOtio(json);
  return otioToAssembly(otio);
}
