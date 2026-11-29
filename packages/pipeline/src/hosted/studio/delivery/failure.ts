import type { DeliveryFailureCode } from "../../../../../core/src/studio/delivery-work.ts";

export class StudioDeliveryFailure extends Error {
  constructor(readonly code: DeliveryFailureCode, readonly detail: string, readonly deliverableId: string | null = null) {
    super(detail);
    this.name = "StudioDeliveryFailure";
  }
}
