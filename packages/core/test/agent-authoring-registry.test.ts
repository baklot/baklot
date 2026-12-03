import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, owningStation, type OperationClass } from "../src/operation-classes.ts";
import { studioRouteFor } from "../src/provider-endpoints.ts";
import { operationClassSchema, statusReasonCodeSchema } from "../src/studio/common.ts";
import { STUDIO_AGENT_ROLES, validateStudioAgentRoles } from "../src/studio/agent-roles.ts";
import { readJson, schemaIdOf, validatorFor } from "./contracts/harness.ts";
import { readHouseContent } from "./house-pack.ts";

describe("agent authoring registry", () => {
  test("authoring has a requesting stage and the two priced text routes", () => {
    const name = "agent-authoring" as OperationClass;
    expect(operationClassSchema.safeParse(name).success).toBe(true);
    expect(OPERATION_CLASSES[name]).toEqual({
      serviceCapabilities: ["text"], spendClass: "analysis", owningStation: { kind: "requesting" },
      routedByPrice: true, launchProviders: ["gemini", "openai"], job: "Making the work",
      sharedLibrary: true, requiredCapabilities: ["structuredOutput"],
    });
    expect(() => owningStation(name)).toThrow("must be given");
    expect(owningStation(name, "pages")).toBe("pages");
    for (const provider of ["gemini", "openai"]) {
      const route = studioRouteFor(provider, name);
      expect(route?.transport).toBe("model");
      expect(route?.quote).toBe("provider_facts");
      expect(route?.settles).toBe("usage-receipt");
    }
  });

  test("new reasons and the brand role are registered without rejecting older records", () => {
    const reasons = readJson("contracts/status-reasons.json") as { reasons: Record<string, { statuses: string[] }> };
    for (const reason of ["work_unusable", "context_too_large", "no_technique"]) {
      expect(statusReasonCodeSchema.safeParse(reason).success).toBe(true);
      expect(reasons.reasons[reason]?.statuses).toEqual(["held"]);
      delete reasons.reasons[reason];
    }
    expect(validatorFor(schemaIdOf("contracts/status-reasons.schema.json"))(reasons)).toBe(true);
    const classes = readJson("contracts/operation-classes.json") as { classes: Record<string, unknown> };
    delete classes.classes["agent-authoring"];
    expect(validatorFor(schemaIdOf("contracts/operation-classes.schema.json"))(classes)).toBe(true);
    expect((STUDIO_AGENT_ROLES as Record<string, { label: string; does: string }>).brand).toEqual({
      label: "Brand agent", does: "Holds every piece to the client's marks, colours and products.",
    });
    const roles = readHouseContent("agent-roles.json") as { roles: Record<string, unknown> };
    delete roles.roles.brand;
    expect(validateStudioAgentRoles(roles).valid).toBe(true);
    expect(validatorFor(schemaIdOf("contracts/studio/agent-roles.schema.json"))(roles)).toBe(true);
  });
});
