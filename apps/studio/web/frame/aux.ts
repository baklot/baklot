export interface StudioAuxLink {
  readonly id: string;
  readonly group: "notes" | "workspace" | "checkpoints";
  readonly order: number;
  readonly label: string;
  readonly path: string;
  readonly for: "everyone" | "owner" | "owner-and-delegate";
}

export const STUDIO_AUX_LINKS: readonly StudioAuxLink[] = [
  { id: "library", group: "notes", order: 10, label: "Library", path: "library", for: "owner-and-delegate" },
  { id: "notes", group: "notes", order: 20, label: "Notes & calls", path: "notes", for: "everyone" },
  { id: "shared", group: "workspace", order: 5, label: "Shared", path: "shared", for: "owner" },
  { id: "history", group: "workspace", order: 10, label: "History", path: "history", for: "owner-and-delegate" },
  { id: "operations", group: "workspace", order: 20, label: "Activity", path: "operations", for: "owner" },
  { id: "models-spend", group: "workspace", order: 30, label: "Keys & spend", path: "models-spend", for: "owner" },
  { id: "team", group: "workspace", order: 40, label: "Team", path: "team", for: "owner-and-delegate" },
  { id: "settings", group: "workspace", order: 50, label: "Production settings", path: "settings", for: "owner-and-delegate" },
  { id: "checkpoint-intent", group: "checkpoints", order: 10, label: "Intent", path: "checkpoints/intent", for: "owner-and-delegate" },
  { id: "checkpoint-produce", group: "checkpoints", order: 20, label: "Produce", path: "checkpoints/produce", for: "owner-and-delegate" },
  { id: "checkpoint-deliver", group: "checkpoints", order: 30, label: "Deliver", path: "checkpoints/deliver", for: "owner-and-delegate" },
];
