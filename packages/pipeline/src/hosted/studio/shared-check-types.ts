export interface BrandKit {
 readonly brandId: string;
 readonly palette: Readonly<Record<string, string>>;
 readonly markPath: string;
 readonly minMarkCoveragePct: number;
 readonly requiredMarkFrames: readonly number[];
}

export interface ProductAnchor {
 readonly productId: string;
 readonly category: string;
 readonly referenceImagePaths: readonly string[];
 readonly aspectRatioRange: readonly [number, number];
 readonly prohibitedForms: readonly string[];
}
