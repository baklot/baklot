/**
 * The engine's base studio dependency graph (contracts/studio-dependency-graph.json) as a typed constant: every
 * artifact type, decision, projection, qualifier and finding, and the agent and human evidence nodes. Instrument evidence
 * is supplied by the linked pack (content/evidence.json) and joined by composeStudioGraph. This module reads no pack and
 * no file, so a release generator can use it without linking one.
 * dependency-graph-data.test.ts pins the file bytes and checks the constant against the parsed file.
 * The graph is embedded, never parsed from outside input at runtime (decision L12).
 */

import type { ControlMedium, StudioMedium } from "../../../../core/src/studio/common.ts";

export interface StudioInputRef {
  readonly selector: string;
  readonly edge: string;
  readonly requiredForMedium?: readonly StudioMedium[];
}

export interface StudioArtifactTypeNode {
  readonly idPatterns: readonly string[];
  readonly class: string;
  readonly form: string;
  readonly scopes: readonly string[];
  readonly schema: string | null;
  readonly inputs: readonly StudioInputRef[];
}

/** The production forms of brief.schema.json, which an evidence node may name in requiredFor (L84). */
export type StudioProductionForm = "film" | "commercial" | "episodic" | "podcast";

export interface StudioEvidenceNode {
  readonly station: string;
  readonly unitKind: string;
  readonly unit: string;
  readonly gate: string;
  readonly instrument: string;
  readonly authority: string;
  readonly decides: "required" | "when_armed" | "never";
  readonly media: readonly ControlMedium[];
  readonly inputs: readonly StudioInputRef[];
  readonly requiredFor?: readonly StudioProductionForm[];
  readonly requiredForMedium?: readonly StudioMedium[];
}

export interface StudioDecisionNode {
  readonly stage: string;
  readonly gate: string;
  readonly subject: string;
  readonly inputs: readonly StudioInputRef[];
  readonly voidedBy: readonly string[];
}

export interface StudioProjectionNode {
  readonly source: "artifact" | "binding" | "policy" | "release";
  readonly args: string;
  readonly description: string;
}

export interface StudioResolvedByNode {
  readonly artifactType: string;
  readonly unitKind: string;
  readonly gates: readonly string[];
}

export interface StudioQualifierNode {
  readonly description: string;
  readonly resolvedBy: readonly StudioResolvedByNode[];
}

export interface StudioFindingNode {
  readonly ref: string;
  readonly status: string;
  readonly note: string;
}

export interface StudioDependencyGraph {
  readonly schemaVersion: number;
  readonly artifactTypes: Readonly<Record<string, StudioArtifactTypeNode>>;
  readonly evidence: readonly StudioEvidenceNode[];
  readonly decisions: readonly StudioDecisionNode[];
  readonly projections: Readonly<Record<string, StudioProjectionNode>>;
  readonly qualifiers: Readonly<Record<string, StudioQualifierNode>>;
  readonly findings: readonly StudioFindingNode[];
}

/** The SHA-256 of the bytes of contracts/studio-dependency-graph.json. */
export const STUDIO_DEPENDENCY_GRAPH_BASE_SHA256 = "8a1df825dbe2f96b95eae71e1f93414cdc06c142fd80052d8b1eb5a57f5ef867";
/** The SHA-256 of the bytes of contracts/studio-dependency-graph.schema.json. */
export const STUDIO_DEPENDENCY_GRAPH_SCHEMA_SHA256 = "c6608725a0580987cf376866fbf4d6c063e99e8ff8d67caec3d481eccac379c9";

export const STUDIO_DEPENDENCY_GRAPH_BASE = {
  "schemaVersion": 1,
  "artifactTypes": {
    "brief": {
      "idPatterns": [
        "brief"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/brief.schema.json",
      "inputs": []
    },
    "audience": {
      "idPatterns": [
        "audience"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/audience.schema.json",
      "inputs": []
    },
    "constraints": {
      "idPatterns": [
        "constraints"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/constraints.schema.json",
      "inputs": []
    },
    "deliverables": {
      "idPatterns": [
        "deliverables"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/deliverables.schema.json",
      "inputs": []
    },
    "premise": {
      "idPatterns": [
        "premise"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/premise.schema.json",
      "inputs": []
    },
    "directions": {
      "idPatterns": [
        "directions"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/directions.schema.json",
      "inputs": []
    },
    "poc-study": {
      "idPatterns": [
        "poc-study/{n}"
      ],
      "class": "W",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": []
    },
    "canon": {
      "idPatterns": [
        "canon"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production",
        "series"
      ],
      "schema": "contracts/studio/documents/canon.schema.json",
      "inputs": []
    },
    "cast": {
      "idPatterns": [
        "cast"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/cast.schema.json",
      "inputs": []
    },
    "references": {
      "idPatterns": [
        "references"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/references.schema.json",
      "inputs": []
    },
    "series-state": {
      "idPatterns": [
        "series-state",
        "series-state/{episodeNumber}"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production",
        "series"
      ],
      "schema": "contracts/studio/documents/series-state.schema.json",
      "inputs": []
    },
    "synopsis": {
      "idPatterns": [
        "synopsis"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/synopsis.schema.json",
      "inputs": []
    },
    "beats": {
      "idPatterns": [
        "beats"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/beats.schema.json",
      "inputs": []
    },
    "treatment": {
      "idPatterns": [
        "treatment"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/treatment.schema.json",
      "inputs": []
    },
    "episode-arc": {
      "idPatterns": [
        "episode-arc"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/episode-arc.schema.json",
      "inputs": []
    },
    "script": {
      "idPatterns": [
        "script"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/script.schema.json",
      "inputs": []
    },
    "voice-direction": {
      "idPatterns": [
        "voice-direction"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/voice-direction.schema.json",
      "inputs": []
    },
    "claims": {
      "idPatterns": [
        "claims"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/claims.schema.json",
      "inputs": []
    },
    "direction-book": {
      "idPatterns": [
        "direction-book"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/direction-book.schema.json",
      "inputs": []
    },
    "shot-contract": {
      "idPatterns": [
        "shot-contract/{shotId}"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/shot-contract.schema.json",
      "inputs": [
        {
          "selector": "direction-book#shot-defaults",
          "edge": "derives"
        },
        {
          "selector": "constraints#picture",
          "edge": "derives"
        },
        {
          "selector": "constraints#prohibitions",
          "edge": "derives"
        }
      ]
    },
    "routing": {
      "idPatterns": [
        "routing/class/{operationClass}",
        "routing/shot/{shotId}"
      ],
      "class": "R",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/routing.schema.json",
      "inputs": []
    },
    "transition": {
      "idPatterns": [
        "transition/{from}~{to}"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/transition.schema.json",
      "inputs": [
        {
          "selector": "shot-contract/{from}",
          "edge": "derives"
        },
        {
          "selector": "shot-contract/{to}",
          "edge": "derives"
        }
      ]
    },
    "transition-intent": {
      "idPatterns": [
        "transition-intent/{from}~{to}"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/transition-intent.schema.json",
      "inputs": [
        {
          "selector": "shot-contract/{from}",
          "edge": "derives"
        },
        {
          "selector": "shot-contract/{to}",
          "edge": "derives"
        }
      ]
    },
    "passage": {
      "idPatterns": [
        "passage/{id}"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/passage.schema.json",
      "inputs": [
        {
          "selector": "shot-contract",
          "edge": "derives"
        }
      ]
    },
    "recording-plan": {
      "idPatterns": [
        "recording-plan"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/recording-plan.schema.json",
      "inputs": [
        {
          "selector": "script",
          "edge": "derives"
        },
        {
          "selector": "voice-direction",
          "edge": "derives"
        },
        {
          "selector": "cast",
          "edge": "derives"
        },
        {
          "selector": "constraints",
          "edge": "derives"
        }
      ]
    },
    "audio-relation": {
      "idPatterns": [
        "audio-relation/{from}~{to}"
      ],
      "class": "W",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/audio-relation.schema.json",
      "inputs": [
        {
          "selector": "recording-plan",
          "edge": "derives"
        }
      ]
    },
    "recording": {
      "idPatterns": [
        "recording/{recordingId}/{n}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": []
    },
    "recording-set": {
      "idPatterns": [
        "recording-set"
      ],
      "class": "D",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/recording-set.schema.json",
      "inputs": [
        {
          "selector": "recording-plan",
          "edge": "derives"
        },
        {
          "selector": "recording",
          "edge": "derives"
        }
      ]
    },
    "transcript": {
      "idPatterns": [
        "transcript/{recordingId}/{n}"
      ],
      "class": "D",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/transcript.schema.json",
      "inputs": [
        {
          "selector": "recording/{recordingId}/{n}",
          "edge": "derives"
        }
      ]
    },
    "bridge-frame": {
      "idPatterns": [
        "bridge-frame/{from}~{to}/{edge}"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "take/{from}@accepted",
          "edge": "derives"
        },
        {
          "selector": "take/{to}@accepted",
          "edge": "derives"
        }
      ]
    },
    "production-plan": {
      "idPatterns": [
        "production-plan"
      ],
      "class": "D",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/production-plan.schema.json",
      "inputs": [
        {
          "selector": "recording-plan",
          "edge": "derives"
        },
        {
          "selector": "brief",
          "edge": "derives"
        },
        {
          "selector": "constraints",
          "edge": "derives"
        },
        {
          "selector": "deliverables",
          "edge": "derives"
        },
        {
          "selector": "canon",
          "edge": "derives"
        },
        {
          "selector": "cast",
          "edge": "derives"
        },
        {
          "selector": "references",
          "edge": "derives"
        },
        {
          "selector": "beats",
          "edge": "derives"
        },
        {
          "selector": "script",
          "edge": "derives"
        },
        {
          "selector": "voice-direction",
          "edge": "derives"
        },
        {
          "selector": "claims",
          "edge": "derives"
        },
        {
          "selector": "direction-book",
          "edge": "derives"
        },
        {
          "selector": "shot-contract",
          "edge": "derives"
        },
        {
          "selector": "transition",
          "edge": "derives"
        },
        {
          "selector": "passage",
          "edge": "derives"
        },
        {
          "selector": "series:series-state",
          "edge": "derives"
        }
      ]
    },
    "board-study": {
      "idPatterns": [
        "board-study/{shotId}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "shot-contract/{shotId}",
          "edge": "generated_from"
        },
        {
          "selector": "shot-contract#design-for-board-study(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "constraints#picture",
          "edge": "generated_from"
        }
      ]
    },
    "board": {
      "idPatterns": [
        "board"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "board-study",
          "edge": "derives"
        },
        {
          "selector": "shot-contract",
          "edge": "derives"
        }
      ]
    },
    "scratch-narration": {
      "idPatterns": [
        "scratch-narration/{lineId}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "script#line({lineId})",
          "edge": "generated_from"
        },
        {
          "selector": "voice-direction#line({lineId})",
          "edge": "generated_from"
        },
        {
          "selector": "cast",
          "edge": "generated_from"
        },
        {
          "selector": "recording-plan",
          "edge": "generated_from",
          "requiredForMedium": [
            "audio"
          ]
        }
      ]
    },
    "temp-score": {
      "idPatterns": [
        "temp-score"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "generated_from"
        },
        {
          "selector": "directions",
          "edge": "generated_from"
        }
      ]
    },
    "animatic": {
      "idPatterns": [
        "animatic"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "derives"
        },
        {
          "selector": "voice-direction",
          "edge": "derives"
        },
        {
          "selector": "board",
          "edge": "derives"
        },
        {
          "selector": "scratch-narration",
          "edge": "derives"
        },
        {
          "selector": "temp-score",
          "edge": "derives"
        },
        {
          "selector": "transition-intent",
          "edge": "derives"
        },
        {
          "selector": "script",
          "edge": "derives",
          "requiredForMedium": [
            "audio"
          ]
        },
        {
          "selector": "recording-plan",
          "edge": "derives",
          "requiredForMedium": [
            "audio"
          ]
        },
        {
          "selector": "audio-relation",
          "edge": "derives",
          "requiredForMedium": [
            "audio"
          ]
        }
      ]
    },
    "source": {
      "idPatterns": [
        "source/{id}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": []
    },
    "shot-still": {
      "idPatterns": [
        "shot-still/{shotId}/{n}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "passage#previous(shot-contract/{shotId})",
          "edge": "derives"
        },
        {
          "selector": "board-study/{shotId}",
          "edge": "derives"
        },
        {
          "selector": "board-study#revision(board-study/{shotId})",
          "edge": "derives"
        },
        {
          "selector": "shot-contract#design-for-shot-still(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "shot-contract/{shotId}",
          "edge": "generated_from"
        },
        {
          "selector": "cast#present(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "canon#refs(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "constraints#picture",
          "edge": "generated_from"
        }
      ]
    },
    "take": {
      "idPatterns": [
        "take/{shotId}/{n}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "shot-still/{shotId}@approved",
          "edge": "generated_from"
        },
        {
          "selector": "shot-contract#design-for-take(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "shot-contract/{shotId}",
          "edge": "generated_from"
        },
        {
          "selector": "cast#present(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "voice-direction#cues(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "canon#refs(shot-contract/{shotId})",
          "edge": "generated_from"
        },
        {
          "selector": "constraints#picture",
          "edge": "generated_from"
        }
      ]
    },
    "bridge-take": {
      "idPatterns": [
        "bridge-take/{from}~{to}/{n}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "transition/{from}~{to}",
          "edge": "generated_from"
        },
        {
          "selector": "take/{from}@accepted",
          "edge": "generated_from"
        },
        {
          "selector": "take/{to}@accepted",
          "edge": "generated_from"
        },
        {
          "selector": "constraints#picture",
          "edge": "generated_from"
        }
      ]
    },
    "voice-take": {
      "idPatterns": [
        "voice-take/{cueId}/{n}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "script#line({cueId})",
          "edge": "generated_from"
        },
        {
          "selector": "voice-direction#line({cueId})",
          "edge": "generated_from"
        },
        {
          "selector": "cast",
          "edge": "generated_from"
        }
      ]
    },
    "score-take": {
      "idPatterns": [
        "score-take/{n}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "derives"
        }
      ]
    },
    "sound": {
      "idPatterns": [
        "sound/{id}/{n}"
      ],
      "class": "P",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "derives"
        }
      ]
    },
    "takes-reel": {
      "idPatterns": [
        "reel/takes"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "take",
          "edge": "derives"
        },
        {
          "selector": "production-plan",
          "edge": "derives"
        }
      ]
    },
    "voice-reel": {
      "idPatterns": [
        "reel/voice"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "voice-take",
          "edge": "derives"
        },
        {
          "selector": "production-plan",
          "edge": "derives"
        }
      ]
    },
    "score-reel": {
      "idPatterns": [
        "reel/score"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "score-take",
          "edge": "derives"
        },
        {
          "selector": "production-plan",
          "edge": "derives"
        }
      ]
    },
    "sound-reel": {
      "idPatterns": [
        "reel/sound"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "sound",
          "edge": "derives"
        },
        {
          "selector": "production-plan",
          "edge": "derives"
        }
      ]
    },
    "cut-proxy": {
      "idPatterns": [
        "cut-proxy"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "edit-decision",
          "edge": "derives"
        }
      ]
    },
    "program-mix": {
      "idPatterns": [
        "program-mix"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "edit-decision@locked",
          "edge": "derives"
        },
        {
          "selector": "mix",
          "edge": "derives"
        }
      ]
    },
    "finished-cut": {
      "idPatterns": [
        "finished-cut"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "edit-decision@locked",
          "edge": "derives"
        },
        {
          "selector": "picture-treatment",
          "edge": "derives"
        },
        {
          "selector": "titles",
          "edge": "derives"
        },
        {
          "selector": "program-mix",
          "edge": "derives"
        }
      ]
    },
    "master": {
      "idPatterns": [
        "master/{deliverable}"
      ],
      "class": "D",
      "form": "media",
      "scopes": [
        "production"
      ],
      "schema": null,
      "inputs": [
        {
          "selector": "edit-decision@locked",
          "edge": "derives"
        },
        {
          "selector": "finished-cut",
          "edge": "derives"
        },
        {
          "selector": "program-mix",
          "edge": "derives"
        },
        {
          "selector": "master-spec",
          "edge": "derives"
        },
        {
          "selector": "captions",
          "edge": "derives"
        },
        {
          "selector": "script",
          "edge": "derives"
        }
      ]
    },
    "timeline": {
      "idPatterns": [
        "timeline"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/timeline.schema.json",
      "inputs": [
        {
          "selector": "take@accepted",
          "edge": "derives"
        },
        {
          "selector": "transition",
          "edge": "derives"
        },
        {
          "selector": "transition-intent",
          "edge": "derives"
        },
        {
          "selector": "passage",
          "edge": "derives"
        },
        {
          "selector": "recording-set",
          "edge": "derives",
          "requiredForMedium": [
            "audio"
          ]
        }
      ]
    },
    "sound-edit": {
      "idPatterns": [
        "sound-edit"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/sound-edit.schema.json",
      "inputs": [
        {
          "selector": "timeline",
          "edge": "derives"
        },
        {
          "selector": "voice-take",
          "edge": "derives"
        },
        {
          "selector": "score-take",
          "edge": "derives"
        },
        {
          "selector": "sound",
          "edge": "derives"
        },
        {
          "selector": "recording-set",
          "edge": "derives",
          "requiredForMedium": [
            "audio"
          ]
        }
      ]
    },
    "edit-decision": {
      "idPatterns": [
        "edit-decision"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/edit-decision.schema.json",
      "inputs": [
        {
          "selector": "timeline",
          "edge": "derives"
        },
        {
          "selector": "sound-edit",
          "edge": "derives"
        }
      ]
    },
    "picture-treatment": {
      "idPatterns": [
        "picture-treatment"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/picture-treatment.schema.json",
      "inputs": [
        {
          "selector": "direction-book",
          "edge": "derives"
        }
      ]
    },
    "mix": {
      "idPatterns": [
        "mix"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/mix.schema.json",
      "inputs": [
        {
          "selector": "edit-decision@locked",
          "edge": "derives"
        },
        {
          "selector": "sound-edit",
          "edge": "derives"
        }
      ]
    },
    "titles": {
      "idPatterns": [
        "titles"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/titles.schema.json",
      "inputs": [
        {
          "selector": "edit-decision@locked",
          "edge": "derives"
        },
        {
          "selector": "brief",
          "edge": "derives"
        },
        {
          "selector": "cast",
          "edge": "derives"
        }
      ]
    },
    "captions": {
      "idPatterns": [
        "captions"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/captions.schema.json",
      "inputs": [
        {
          "selector": "sound-edit",
          "edge": "derives"
        },
        {
          "selector": "script",
          "edge": "derives"
        },
        {
          "selector": "edit-decision@locked",
          "edge": "derives"
        },
        {
          "selector": "transcript",
          "edge": "derives",
          "requiredForMedium": [
            "audio"
          ]
        }
      ]
    },
    "master-spec": {
      "idPatterns": [
        "master-spec/{deliverable}"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/master-spec.schema.json",
      "inputs": [
        {
          "selector": "deliverables",
          "edge": "derives"
        }
      ]
    },
    "delivery-manifest": {
      "idPatterns": [
        "delivery-manifest"
      ],
      "class": "D",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/delivery-manifest.schema.json",
      "inputs": [
        {
          "selector": "master",
          "edge": "derives"
        },
        {
          "selector": "master-spec",
          "edge": "derives"
        }
      ]
    },
    "destinations": {
      "idPatterns": [
        "destinations"
      ],
      "class": "P",
      "form": "document",
      "scopes": [
        "production"
      ],
      "schema": "contracts/studio/documents/destinations.schema.json",
      "inputs": [
        {
          "selector": "deliverables",
          "edge": "derives"
        }
      ]
    },
    "brand": {
      "idPatterns": [
        "brand"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "client"
      ],
      "schema": "contracts/studio/documents/brand.schema.json",
      "inputs": []
    },
    "product": {
      "idPatterns": [
        "product/{productId}"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "client",
        "campaign",
        "production"
      ],
      "schema": "contracts/studio/documents/product.schema.json",
      "inputs": []
    },
    "ident": {
      "idPatterns": [
        "ident/{identId}"
      ],
      "class": "C",
      "form": "document",
      "scopes": [
        "client",
        "campaign"
      ],
      "schema": "contracts/studio/documents/ident.schema.json",
      "inputs": []
    }
  },
  "evidence": [
    {
      "station": "references",
      "unitKind": "intent",
      "unit": "intent",
      "gate": "plan",
      "instrument": "source-capture-citation-assessment",
      "authority": "agent",
      "decides": "when_armed",
      "media": [
        "document"
      ],
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "binds"
        },
        {
          "selector": "references",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "storyboard",
      "unitKind": "intent",
      "unit": "intent",
      "gate": "greenlight",
      "instrument": "greenlight-decision",
      "authority": "human",
      "decides": "required",
      "media": [],
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "binds"
        },
        {
          "selector": "board",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "screening",
      "unitKind": "intent",
      "unit": "intent",
      "gate": "screening",
      "instrument": "screening-decision",
      "authority": "human",
      "decides": "required",
      "media": [],
      "inputs": [
        {
          "selector": "animatic",
          "edge": "binds"
        },
        {
          "selector": "production-plan",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "sources",
      "unitKind": "shot",
      "unit": "shot/{shotId}",
      "gate": "still",
      "instrument": "still-decision",
      "authority": "human",
      "decides": "required",
      "requiredForMedium": [
        "picture"
      ],
      "media": [],
      "inputs": [
        {
          "selector": "shot-still/{shotId}/{n}",
          "edge": "binds"
        },
        {
          "selector": "shot-contract/{shotId}",
          "edge": "binds"
        },
        {
          "selector": "canon#refs(shot-contract/{shotId})",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "voice",
      "unitKind": "audio",
      "unit": "audio",
      "gate": "review",
      "instrument": "audio-review",
      "authority": "agent",
      "decides": "when_armed",
      "media": [
        "audio"
      ],
      "inputs": [
        {
          "selector": "voice-take",
          "edge": "binds"
        },
        {
          "selector": "recording",
          "edge": "binds"
        },
        {
          "selector": "rubric",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "shot-review",
      "unitKind": "shot",
      "unit": "shot/{shotId}",
      "gate": "review",
      "instrument": "shot-semantic-review",
      "authority": "agent",
      "decides": "never",
      "requiredForMedium": [
        "picture"
      ],
      "media": [
        "cel_animation",
        "photoreal"
      ],
      "inputs": [
        {
          "selector": "take/{shotId}/{n}",
          "edge": "binds"
        },
        {
          "selector": "shot-contract/{shotId}",
          "edge": "binds"
        },
        {
          "selector": "shot-still/{shotId}@approved",
          "edge": "binds"
        },
        {
          "selector": "rubric",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "shot-review",
      "unitKind": "shot",
      "unit": "shot/{shotId}",
      "gate": "review",
      "instrument": "produce-assessment",
      "authority": "agent",
      "decides": "required",
      "requiredForMedium": [
        "picture"
      ],
      "media": [
        "cel_animation",
        "photoreal"
      ],
      "inputs": [
        {
          "selector": "take/{shotId}/{n}",
          "edge": "binds"
        },
        {
          "selector": "shot-contract/{shotId}",
          "edge": "binds"
        },
        {
          "selector": "shot-still/{shotId}@approved",
          "edge": "binds"
        },
        {
          "selector": "rubric",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "shot-review",
      "unitKind": "shot",
      "unit": "shot/{shotId}",
      "gate": "review",
      "instrument": "shot-escalation-decision",
      "authority": "human",
      "decides": "required",
      "media": [],
      "inputs": [
        {
          "selector": "shot-contract/{shotId}",
          "edge": "binds"
        },
        {
          "selector": "shot-still/{shotId}/{n}",
          "edge": "binds"
        },
        {
          "selector": "take/{shotId}/{n}",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "cut-review",
      "unitKind": "cut",
      "unit": "cut",
      "gate": "cut_lock",
      "instrument": "cut-lock-decision",
      "authority": "human",
      "decides": "required",
      "media": [],
      "inputs": [
        {
          "selector": "edit-decision",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "continuity",
      "unitKind": "cut",
      "unit": "cut",
      "gate": "cut_lock",
      "instrument": "identity-garment-continuity",
      "authority": "agent",
      "decides": "when_armed",
      "requiredForMedium": [
        "picture"
      ],
      "media": [
        "cel_animation",
        "photoreal"
      ],
      "inputs": [
        {
          "selector": "cut-proxy",
          "edge": "binds"
        },
        {
          "selector": "timeline",
          "edge": "binds"
        },
        {
          "selector": "cast",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "bridges",
      "unitKind": "passage",
      "unit": "passage/{id}",
      "gate": "review",
      "instrument": "join-review-agent",
      "authority": "agent",
      "decides": "when_armed",
      "requiredForMedium": [
        "picture"
      ],
      "media": [
        "cel_animation",
        "photoreal"
      ],
      "inputs": [
        {
          "selector": "passage/{id}",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "bridges",
      "unitKind": "bridge",
      "unit": "bridge/{from}~{to}",
      "gate": "review",
      "instrument": "join-review-agent",
      "authority": "agent",
      "decides": "when_armed",
      "requiredForMedium": [
        "picture"
      ],
      "media": [
        "cel_animation",
        "photoreal"
      ],
      "inputs": [
        {
          "selector": "bridge-take/{from}~{to}/{n}",
          "edge": "binds"
        },
        {
          "selector": "transition/{from}~{to}",
          "edge": "binds"
        }
      ]
    },
    {
      "station": "release",
      "unitKind": "deliver",
      "unit": "deliver",
      "gate": "package",
      "instrument": "release-decision",
      "authority": "human",
      "decides": "required",
      "media": [],
      "inputs": [
        {
          "selector": "delivery-manifest",
          "edge": "binds"
        },
        {
          "selector": "master/{deliverable}",
          "edge": "binds"
        }
      ]
    }
  ],
  "decisions": [
    {
      "stage": "board",
      "gate": "greenlight",
      "subject": "production",
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "binds"
        },
        {
          "selector": "board",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "production-plan",
        "board"
      ]
    },
    {
      "stage": "plan",
      "gate": "greenlight",
      "subject": "production",
      "inputs": [
        {
          "selector": "production-plan",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "production-plan"
      ]
    },
    {
      "stage": "screening",
      "gate": "screening",
      "subject": "production",
      "inputs": [
        {
          "selector": "animatic",
          "edge": "binds"
        },
        {
          "selector": "production-plan",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "animatic",
        "production-plan"
      ]
    },
    {
      "stage": "still",
      "gate": "still",
      "subject": "shot",
      "inputs": [
        {
          "selector": "shot-still/{shotId}/{n}",
          "edge": "binds"
        },
        {
          "selector": "shot-contract/{shotId}",
          "edge": "binds"
        },
        {
          "selector": "canon#refs(shot-contract/{shotId})",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "shot-still/{shotId}/{n}",
        "shot-contract/{shotId}",
        "canon#refs(shot-contract/{shotId})"
      ]
    },
    {
      "stage": "take",
      "gate": "review",
      "subject": "shot",
      "inputs": [
        {
          "selector": "take/{shotId}/{n}",
          "edge": "binds"
        },
        {
          "selector": "shot-contract/{shotId}",
          "edge": "binds"
        },
        {
          "selector": "shot-still/{shotId}@approved",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "take/{shotId}/{n}",
        "shot-contract/{shotId}"
      ]
    },
    {
      "stage": "escalation",
      "gate": "review",
      "subject": "shot",
      "inputs": [
        {
          "selector": "shot-contract/{shotId}",
          "edge": "binds"
        },
        {
          "selector": "shot-still/{shotId}/{n}",
          "edge": "binds"
        },
        {
          "selector": "take/{shotId}/{n}",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "shot-still/{shotId}/{n}",
        "take/{shotId}/{n}"
      ]
    },
    {
      "stage": "cut",
      "gate": "cut_lock",
      "subject": "production",
      "inputs": [
        {
          "selector": "edit-decision",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "edit-decision"
      ]
    },
    {
      "stage": "package",
      "gate": "package",
      "subject": "production",
      "inputs": [
        {
          "selector": "delivery-manifest",
          "edge": "binds"
        },
        {
          "selector": "master/{deliverable}",
          "edge": "binds"
        },
        {
          "selector": "master-spec/{deliverable}",
          "edge": "binds"
        },
        {
          "selector": "master-spec/{deliverable}#revision",
          "edge": "binds"
        },
        {
          "selector": "deliverables",
          "edge": "binds"
        },
        {
          "selector": "edit-decision",
          "edge": "binds"
        },
        {
          "selector": "finished-cut",
          "edge": "binds"
        },
        {
          "selector": "program-mix",
          "edge": "binds"
        },
        {
          "selector": "captions",
          "edge": "binds"
        },
        {
          "selector": "script",
          "edge": "binds"
        }
      ],
      "voidedBy": [
        "delivery-manifest",
        "master/{deliverable}",
        "master-spec/{deliverable}",
        "master-spec/{deliverable}#revision",
        "deliverables",
        "edit-decision",
        "finished-cut",
        "program-mix",
        "captions",
        "script"
      ]
    }
  ],
  "projections": {
    "production-plan#shared-layers": {
      "source": "binding",
      "args": "none",
      "description": "The placement and normalized effective shared content used by the inheritance check."
    },
    "passage#previous": {
      "source": "artifact",
      "args": "selector",
      "description": "The accepted previous segment take for a stitched passage shot."
    },
    "passage#takes": {
      "source": "artifact",
      "args": "selector",
      "description": "The accepted takes of a passage's segments."
    },
    "board-study#revision": {
      "source": "artifact",
      "args": "selector",
      "description": "The revision of the same-shot study, independent of its content digest."
    },
    "shot-contract#design-for-board-study": {
      "source": "artifact",
      "args": "selector",
      "description": "The optional design parameters read by the shot's sketch."
    },
    "shot-contract#design-for-shot-still": {
      "source": "artifact",
      "args": "selector",
      "description": "The optional design parameters read by the shot's still."
    },
    "shot-contract#design-for-take": {
      "source": "artifact",
      "args": "selector",
      "description": "The optional design parameters read by the shot's take."
    },
    "script#line": {
      "source": "artifact",
      "args": "selector",
      "description": "The script line with the id named by the argument."
    },
    "voice-direction#line": {
      "source": "artifact",
      "args": "selector",
      "description": "The voice direction for the line with the id named by the argument."
    },
    "direction-book#shot-defaults": {
      "source": "artifact",
      "args": "none",
      "description": "The shot defaults of the direction book, which every compiled shot contract inherits."
    },
    "cast#present": {
      "source": "artifact",
      "args": "selector",
      "description": "The cast entries present in the shot named by the argument."
    },
    "voice-direction#cues": {
      "source": "artifact",
      "args": "selector",
      "description": "The narration cues placed on the shot named by the argument."
    },
    "canon#refs": {
      "source": "artifact",
      "args": "selector",
      "description": "The canon entries the shot named by the argument references by key."
    },
    "constraints#picture": {
      "source": "artifact",
      "args": "none",
      "description": "The picture format: aspect, resolution and fps."
    },
    "constraints#prohibitions": {
      "source": "artifact",
      "args": "none",
      "description": "The production-scope prohibitions of the constraints document, which every compiled shot contract inherits."
    },
    "master-spec#revision": {
      "source": "artifact",
      "args": "none",
      "description": "The current revision of each master specification, which a delivery manifest records and the package check compares."
    },
    "edit-decision#locked-revision": {
      "source": "artifact",
      "args": "none",
      "description": "The current revision of the locked edit decision, which a delivery manifest records and the package check compares."
    },
    "production-plan#voice-lines": {
      "source": "artifact",
      "args": "none",
      "description": "Each line the compiled plan voices, by id, with whether it is narration and its words: what the voice check requires takes of and measures them against."
    },
    "rubric": {
      "source": "policy",
      "args": "none",
      "description": "The review rubric in the production's policy snapshot."
    },
    "controls#": {
      "source": "release",
      "args": "names",
      "description": "The control digests of the gate's instruments for the media they judge, from the release the process runs."
    },
    "implementation#": {
      "source": "release",
      "args": "names",
      "description": "The implementation digests of the gate's instruments, from the release the process runs."
    }
  },
  "qualifiers": {
    "approved": {
      "description": "The revision a person approved: a still in a shot still decision, or a greenlight.",
      "resolvedBy": [
        {
          "artifactType": "shot-still",
          "unitKind": "shot",
          "gates": [
            "still"
          ]
        }
      ]
    },
    "accepted": {
      "description": "The take a shot unit has selected as accepted.",
      "resolvedBy": [
        {
          "artifactType": "take",
          "unitKind": "shot",
          "gates": [
            "still",
            "technical",
            "review"
          ]
        }
      ]
    },
    "locked": {
      "description": "The revision a lock binds, such as the edit decision under cut lock.",
      "resolvedBy": [
        {
          "artifactType": "edit-decision",
          "unitKind": "cut",
          "gates": [
            "cut_lock"
          ]
        }
      ]
    }
  },
  "findings": [
    {
      "ref": "docs/plans/studio-application/12-transitions-passages.md section 3",
      "status": "closed_by_schema",
      "note": "The accepted bridge take is the bridge-take artifact type (12-transitions-passages section 3, Output). The bridge unit binds it first, and the type takes the accepted take at each end as an input."
    },
    {
      "ref": "docs/plans/studio-application/03-station-map.md section 2 row 27 and section 4",
      "status": "open",
      "note": "artifactTypes entries carry no operation class, so the still-first walk takes its shot-video and lip-sync output list (take) from its test table rather than from the graph."
    },
    {
      "ref": "docs/plans/studio-application/02-contracts.md section 4.1",
      "status": "closed_by_schema",
      "note": "The section 4.1 example evidence node is the entry whose instrument is shot-inspection: kind is implied by the evidence array, id is the instrument, and its inputs are the example's, as objects."
    },
    {
      "ref": "docs/plans/studio-application/02-contracts.md section 7.3 (voided by)",
      "status": "open",
      "note": "voidedBy names input selectors only; a later reject or a newer review version voids a decision through decision currency (02 section 4.3), not through a graph input."
    },
    {
      "ref": "docs/plans/studio-application/03-station-map.md section 1.1 (audio factory)",
      "status": "closed_by_schema",
      "note": "Both greenlight stages have their own decision node (board for film, plan for audio), so the graph covers both factories."
    },
    {
      "ref": "docs/plans/studio-application/03-station-map.md section 9 (phase 2)",
      "status": "closed_by_schema",
      "note": "poc-study is an input to nothing, which is stricter than the produce, evidence and decision scope that section 9 states."
    },
    {
      "ref": "docs/plans/studio-application/phase-c2/DISPATCH.md section 4 (L17, media table)",
      "status": "open",
      "note": "Two media entries are choices that no source states, both document: source-capture-citation-assessment (an agent judging documents) and animatic-render-otio (structural render facts and bundle digests). A review may change them."
    }
  ]
} as const satisfies StudioDependencyGraph;
