export interface StudioAuxLink {
  readonly id: string;
  readonly group: "notes" | "workspace" | "checkpoints";
  readonly order: number;
  readonly label: string;
  readonly path: string;
  readonly for: "everyone" | "owner" | "owner-and-delegate";
}

export const STUDIO_AUX_LINKS: readonly StudioAuxLink[] = [];
