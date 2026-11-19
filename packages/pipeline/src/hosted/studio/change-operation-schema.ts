/** The strict JSON schema of one change operation in a model or agent answer. A leaf module so the interpreter and the agent answers share one object without importing each other. */
export const OPERATION_OPS = ["set", "insert", "remove", "move", "replace_text"] as const;
export const VALUE_TYPES = ["string", "number", "boolean", "object", "array", "null"];

export const CHANGE_OPERATION_ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["op", "path", "from", "before", "value"],
  properties: {
    op: { type: "string", enum: [...OPERATION_OPS] },
    path: { type: "string" },
    from: { type: ["string", "null"] },
    before: { type: VALUE_TYPES },
    value: { type: VALUE_TYPES },
  },
};
