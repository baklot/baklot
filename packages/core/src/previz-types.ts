export interface PrevizSubjectPlacement {
  /** World position [x, y, z] in meters. */
  readonly position: readonly [number, number, number];
  /** Euler rotation [pitch, yaw, roll] in degrees. */
  readonly rotation?: readonly [number, number, number] | undefined;
  /** Rotation around vertical Z axis in degrees. */
  readonly yawDeg?: number | undefined;
  /** Deployed state (e.g. kickstand deployed). Default true. */
  readonly deployed?: boolean | undefined;
  /** Elevation angle from horizontal in degrees. Product-specific values are supplied by the production. */
  readonly faceElevationDeg?: number | undefined;
  /** Canon GLB asset path or canonical product name. */
  readonly modelAsset?: string | undefined;
  /** Primitive bounding box dimensions in meters when using a proxy. */
  readonly bounds?: {
    readonly width: number;
    readonly height: number;
    readonly depth: number;
  } | undefined;
}

export type PrevizCameraMoveKind =
  | "dolly"
  | "pan"
  | "tilt"
  | "pedestal"
  | "truck"
  | "compound"
  | "static";

export interface PrevizCameraMove {
  readonly kind: PrevizCameraMoveKind;
  /** Forward/backward distance along viewing axis in meters. Positive = push-in. */
  readonly dollyMeters?: number | undefined;
  /** Horizontal pan angle in degrees. Positive = left to right. */
  readonly panDegrees?: number | undefined;
  /** Vertical tilt angle in degrees. Positive = tilt up. */
  readonly tiltDegrees?: number | undefined;
  /** Vertical pedestal move in meters. */
  readonly pedestalMeters?: number | undefined;
  /** Horizontal truck move in meters. */
  readonly truckMeters?: number | undefined;
  /** Explicit end position in world coordinates [x, y, z] in meters. */
  readonly endPosition?: readonly [number, number, number] | undefined;
  /** Explicit end rotation [pitch, yaw, roll] in degrees. */
  readonly endRotation?: readonly [number, number, number] | undefined;
}

export interface PrevizCameraDeclaration {
  readonly lens: {
    readonly focalLengthMm: number;
    readonly sensorWidthMm?: number | undefined;
    readonly sensorHeightMm?: number | undefined;
  };
  /** Camera start position [x, y, z] in meters. */
  readonly startPosition: readonly [number, number, number];
  /** Optional start rotation [pitch, yaw, roll] in degrees. */
  readonly startRotation?: readonly [number, number, number] | undefined;
  /** Optional look-at target [x, y, z] in meters. */
  readonly lookAt?: readonly [number, number, number] | undefined;
  /** Camera movement definition. */
  readonly move: PrevizCameraMove;
}

export interface PrevizDuration {
  readonly frames: number;
  readonly fps?: number | undefined;
}

export interface ShotPrevizDeclaration {
  readonly shotId?: string | undefined;
  readonly subject: {
    readonly name: string;
    readonly placement: PrevizSubjectPlacement;
  };
  readonly camera: PrevizCameraDeclaration;
  readonly duration: PrevizDuration;
  readonly resolution?: {
    readonly width: number;
    readonly height: number;
  } | undefined;
  readonly ground?: {
    readonly sizeMeters?: number | undefined;
    readonly shadowCatcher?: boolean | undefined;
  } | undefined;
}

// ---------------------------------------------------------------------------
// 2. Previz Artifacts (persisted in previz.json)
// ---------------------------------------------------------------------------

export interface PrevizIntrinsics {
  readonly focalLengthMm: number;
  readonly sensorWidthMm: number;
  readonly sensorHeightMm: number;
  readonly width: number;
  readonly height: number;
  readonly fovXDeg: number;
  readonly fovYDeg: number;
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;
}

export interface PrevizNormalizedBoundingBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly area: number;
}

export interface PrevizCameraExtrinsics {
  readonly position: readonly [number, number, number];
  readonly rotationEulerDeg: readonly [number, number, number];
  readonly forward: readonly [number, number, number];
  readonly matrixWorld: readonly (readonly number[])[];
}

export interface PrevizFrameRecord {
  readonly frameIndex: number;
  readonly timestampSeconds: number;
  readonly camera: PrevizCameraExtrinsics;
  readonly subjectBoundingBox: PrevizNormalizedBoundingBox;
}

export interface PrevizMotionSignature {
  readonly durationFrames: number;
  readonly durationSeconds: number;
  readonly fps: number;
  readonly moveType: string;
  readonly totalCameraDisplacementMeters: number;
  readonly meanCameraSpeedMps: number;
  readonly totalRotationDeg: readonly [number, number, number];
  readonly expectedScaleChange: number;
  readonly expectedMeanFlowX: number;
  readonly expectedMeanFlowY: number;
  readonly subjectScaleChange: number;
  readonly subjectCenterDrift: { readonly dx: number; readonly dy: number };
  readonly startBoundingBox: PrevizNormalizedBoundingBox;
  readonly endBoundingBox: PrevizNormalizedBoundingBox;
}

export interface PrevizArtifact {
  readonly version: string;
  readonly shotId?: string | undefined;
  readonly intrinsics: PrevizIntrinsics;
  readonly cameraMove: Record<string, unknown>;
  readonly frames: readonly PrevizFrameRecord[];
  readonly motionSignature: PrevizMotionSignature;
}

