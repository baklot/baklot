export interface TextModelSource {
  readonly url: string;
  readonly sha256: string;
  readonly observedAt: string;
  readonly text: string;
}

/** No captured provider documents are bundled with the engine. */
export const TEXT_MODEL_SOURCES: Readonly<Record<string, TextModelSource>> = {};
