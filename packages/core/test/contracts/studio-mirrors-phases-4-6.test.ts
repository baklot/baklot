import { BEATS_SCHEMA_SHA256, validateBeats } from "../../src/studio/documents/beats.ts";
import { CLAIMS_SCHEMA_SHA256, validateClaims } from "../../src/studio/documents/claims.ts";
import { DIRECTION_BOOK_SCHEMA_SHA256, validateDirectionBook } from "../../src/studio/documents/direction-book.ts";
import { PASSAGE_SCHEMA_SHA256, validatePassage } from "../../src/studio/documents/passage.ts";
import { SCRIPT_SCHEMA_SHA256, validateScript } from "../../src/studio/documents/script.ts";
import { TRANSITION_SCHEMA_SHA256, validateTransition } from "../../src/studio/documents/transition.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

/** Phase C1 slice S2: the mirrors for phases 4 to 6, except the shot contract and voice direction (slice S3). */

runMirrorAgreement("contracts/studio/documents/beats.schema.json", zodMirror(validateBeats), BEATS_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/documents/script.schema.json", zodMirror(validateScript), SCRIPT_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/documents/claims.schema.json", zodMirror(validateClaims), CLAIMS_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/documents/direction-book.schema.json", zodMirror(validateDirectionBook), DIRECTION_BOOK_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/documents/transition.schema.json", zodMirror(validateTransition), TRANSITION_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/documents/passage.schema.json", zodMirror(validatePassage), PASSAGE_SCHEMA_SHA256);
