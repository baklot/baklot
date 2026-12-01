import { DELIVERY_LINK_SCHEMA_SHA256, validateDeliveryLink } from "../../src/studio/delivery-link.ts";
import { DELIVERY_WORK_SCHEMA_SHA256, validateDeliveryWork } from "../../src/studio/delivery-work.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

runMirrorAgreement("contracts/studio/delivery-link.schema.json", zodMirror(validateDeliveryLink), DELIVERY_LINK_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/delivery-work.schema.json", zodMirror(validateDeliveryWork), DELIVERY_WORK_SCHEMA_SHA256);
