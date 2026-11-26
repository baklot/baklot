import { STUDIO_ASSET_NOTE_SCHEMA_SHA256, studioAssetNoteDefValidators, validateAssetNote } from "../../src/studio/asset-note.ts";
import { studioAssetVersionRefSchema } from "../../src/studio/asset-ref.ts";
import { STUDIO_SHARED_PROPOSAL_DECISION_SCHEMA_SHA256, STUDIO_SHARED_PROPOSAL_SCHEMA_SHA256, validateSharedProposal, validateSharedProposalDecision } from "../../src/studio/shared-proposal.ts";
import { STUDIO_SHARED_REQUEST_SCHEMA_SHA256, validateSharedRequest } from "../../src/studio/shared-request.ts";
import { validateWithZod } from "../../src/studio/validation.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

runMirrorAgreement("contracts/studio/shared-proposal.schema.json", zodMirror(validateSharedProposal, {
  "#/$defs/assetVersion": (value) => validateWithZod(studioAssetVersionRefSchema, value),
}), STUDIO_SHARED_PROPOSAL_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/shared-proposal-decision.schema.json", zodMirror(validateSharedProposalDecision), STUDIO_SHARED_PROPOSAL_DECISION_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/asset-note.schema.json", zodMirror(validateAssetNote, studioAssetNoteDefValidators), STUDIO_ASSET_NOTE_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/shared-request.schema.json", zodMirror(validateSharedRequest), STUDIO_SHARED_REQUEST_SCHEMA_SHA256);
