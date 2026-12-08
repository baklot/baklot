import type { OxenVideoModelFacts } from "../oxen-request-shape.ts";

export interface OxenPricedModelFacts extends OxenVideoModelFacts {
 readonly costPerSecond: number;
 readonly costPerSecondByResolution: Readonly<Record<string, number>> | null;
}

export interface TextModelDocument {
 readonly provider: "openai" | "gemini";
 readonly model: string;
 readonly page: string;
 readonly rates?: string;
 readonly guide: string;
}
export interface TextModelSource {
 readonly url: string;
 readonly sha256: string;
 readonly observedAt: string;
 readonly text: string;
}

export interface PegasusReferenceImage {
 readonly name: string;
 readonly url?: string | undefined;
 readonly base64?: string | undefined;
}
export type PegasusVideoSource =
 | { readonly videoUrl: string; readonly videoBase64?: never }
 | { readonly videoUrl?: never; readonly videoBase64: string };
export type PegasusAnalyzeRequest<TSchema = Record<string, unknown>> = PegasusVideoSource & {
 readonly prompt: string;
 readonly referenceImages?: readonly PegasusReferenceImage[] | undefined;
 readonly responseSchema?: TSchema | undefined;
 readonly temperature?: number | undefined;
 readonly maxTokens?: number | undefined;
};
export interface PegasusAnalyzeResponse<T = unknown> {
 readonly id?: string | undefined;
 readonly finishReason?: string | undefined;
 readonly rawText: string;
 readonly data: T;
 readonly usage?: { readonly inputTokens?: number | undefined; readonly outputTokens?: number | undefined } | undefined;
}
export interface PegasusVerdictPayload {
 readonly result: "pass" | "fail";
 readonly confidence: number;
 readonly reason: string;
 readonly detectedDefects?: readonly string[] | undefined;
}
export type PegasusVerdictRequest = PegasusVideoSource & {
 readonly prompt: string;
 readonly passCriteria: string;
 readonly failIndicators?: readonly string[] | undefined;
 readonly referenceImages?: readonly PegasusReferenceImage[] | undefined;
 readonly minConfidence?: number | undefined;
 readonly temperature?: number | undefined;
 readonly maxTokens?: number | undefined;
};
export interface PegasusVerdictResult {
 readonly ok: boolean;
 readonly passed: boolean;
 readonly status: "pass" | "reject";
 readonly confidence: number;
 readonly reason: string;
 readonly detectedDefects: readonly string[];
 readonly failures: readonly string[];
 readonly rawText: string;
 readonly id?: string | undefined;
}
export interface TwelveLabsTransport {
 readonly id: string;
 analyze<T = unknown>(req: PegasusAnalyzeRequest): Promise<PegasusAnalyzeResponse<T>>;
 analyzeVerdict(req: PegasusVerdictRequest): Promise<PegasusVerdictResult>;
}
