// API-compatible JSON schema. Graph relationships and size limits are still
// validated locally; JSON schema cannot ensure that an edge endpoint exists.
// Keep optional fields and union types minimal so Anthropic's structured-output
// grammar compiler stays fast and well within limits.
const text = { type: "string" };
const nodeTypeEnum = { type: "string", enum: ["start", "task", "approval", "decision", "end"] };

const nodeItemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "type", "label", "role", "description", "sla", "condition", "required"],
  properties: {
    id: text,
    type: nodeTypeEnum,
    label: text,
    role: text,
    description: text,
    sla: text,
    condition: text,
    required: { type: "boolean" },
  },
};

const edgeItemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "source", "target", "label", "condition"],
  properties: {
    id: text,
    source: text,
    target: text,
    label: text,
    condition: text,
  },
};

export function buildFlowchartResponseSchema(options?: {
  includeGraphOps?: boolean;
  includeVisualTranscription?: boolean;
}) {
  const includeGraphOps = options?.includeGraphOps ?? true;
  const includeVisualTranscription = options?.includeVisualTranscription ?? true;

  const properties: Record<string, unknown> = {
    workflowAnalysis: {
      type: "object",
      additionalProperties: false,
      required: ["intent", "actors", "branchPoints", "loopTargets"],
      properties: {
        intent: { type: "string", enum: ["create", "edit", "clarify", "answer"] },
        actors: { type: "array", items: text },
        branchPoints: { type: "array", items: text },
        loopTargets: { type: "array", items: text },
      },
    },
  };

  const required = ["workflowAnalysis"];

  if (includeVisualTranscription) {
    properties.visualTranscription = {
      type: "object",
      additionalProperties: false,
      required: ["shapes", "arrows", "unreadable"],
      properties: {
        shapes: { type: "array", items: text },
        arrows: { type: "array", items: text },
        unreadable: { type: "array", items: text },
      },
    };
    required.push("visualTranscription");
  }

  properties.responseMessage = text;
  required.push("responseMessage");

  properties.processUpdate = {
    anyOf: [
      { type: "null" },
      {
        type: "object",
        additionalProperties: false,
        required: ["nodes", "edges"],
        properties: {
          nodes: { type: "array", items: nodeItemSchema },
          edges: { type: "array", items: edgeItemSchema },
        },
      },
    ],
  };
  required.push("processUpdate");

  if (includeGraphOps) {
    properties.graphOps = {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["removeNodeIds", "removeEdgeIds", "upsertNodes", "upsertEdges"],
          properties: {
            removeNodeIds: { type: "array", items: text },
            removeEdgeIds: { type: "array", items: text },
            upsertNodes: { type: "array", items: nodeItemSchema },
            upsertEdges: { type: "array", items: edgeItemSchema },
          },
        },
      ],
    };
    required.push("graphOps");
  }

  properties.suggestedChanges = { type: "array", items: text };
  properties.suggestedPrompts = { type: "array", items: text };
  required.push("suggestedChanges", "suggestedPrompts");

  return {
    type: "object",
    additionalProperties: false,
    required,
    properties,
  };
}

export const flowchartResponseSchema = buildFlowchartResponseSchema();
