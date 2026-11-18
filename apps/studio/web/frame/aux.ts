export interface StudioAuxLink {
  readonly id: string;
  readonly group: "notes" | "workspace" | "checkpoints";
  readonly order: number;
  readonly label: string;
  readonly path: string;
  readonly for: "everyone" | "owner" | "owner-and-delegate";
}

export const STUDIO_AUX_LINKS: readonly StudioAuxLink[] = [
  { id: "notes", group: "notes", order: 20, label: "Notes & calls", path: "notes", for: "everyone" },
  { id: "history", group: "workspace", order: 10, label: "History", path: "history", for: "owner-and-delegate" },
  { id: "operations", group: "workspace", order: 20, label: "Activity", path: "operations", for: "owner" },
  { id: "models-spend", group: "workspace", order: 30, label: "Keys & spend", path: "models-spend", for: "owner" },
];
