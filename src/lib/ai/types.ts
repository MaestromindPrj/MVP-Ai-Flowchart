export type ProcessNodeType =
  | "start"
  | "task"
  | "approval"
  | "decision"
  | "end";

export interface ProcessNode {
  id: string;
  type: ProcessNodeType;
  label: string;
  role?: string;
  description?: string;
  sla?: string;
  required?: boolean;
  condition?: string;
  position: {
    x: number;
    y: number;
  };
}

export interface ProcessEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  condition?: string;
}

export interface ProcessData {
  nodes: ProcessNode[];
  edges: ProcessEdge[];
}

export interface AIProcessMessageRequest {
  processId: string;
  message: string;
  currentProcess: ProcessData;
  image?: AIImageInput;
  images?: AIImageInput[];
}

export interface AIImageInput {
  name: string;
  dataUrl: string;
}

export interface AITokenUsage {
  attempts?: number;
  model: string;
  requestId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalTokens: number;
}

export interface AIProcessResponse {
  usage?: AITokenUsage;
  responseMessage: string;
  processUpdate?: ProcessData;
  suggestedChanges?: string[];
  suggestedPrompts?: string[];
}

export interface AIConversationMessage {
  role: "user" | "assistant";
  content: string;
  suggestedChanges?: string[];
}

export interface AIProcessParticipant {
  name: string;
  role: string;
}

export interface ExistingWorkflowSummary {
  flowchartNumber: number;
  title: string;
  nodeCount: number;
  edgeCount: number;
  nodeIds: string[];
}

export interface AIProcessContext {
  name: string;
  description?: string | null;
  department: string;
  ownerName: string;
  participants: AIProcessParticipant[];
  isStarterStub?: boolean;
  existingWorkflows?: ExistingWorkflowSummary[];
  nextWorkflowPrefix?: string;
}

export interface GraphNodePatch {
  id: string;
  type?: ProcessNodeType;
  label?: string;
  role?: string | null;
  description?: string | null;
  sla?: string | null;
  required?: boolean | null;
  condition?: string | null;
}

export interface GraphEdgePatch {
  id: string;
  source?: string;
  target?: string;
  label?: string | null;
  condition?: string | null;
}

export interface GraphOps {
  updateNodes?: GraphNodePatch[];
  addNodes?: Omit<ProcessNode, "position">[];
  upsertNodes?: Omit<ProcessNode, "position">[];
  removeNodeIds?: string[];
  updateEdges?: GraphEdgePatch[];
  addEdges?: ProcessEdge[];
  upsertEdges?: ProcessEdge[];
  removeEdgeIds?: string[];
}

export interface AIProcessService {
  sendMessage(
    processId: string,
    message: string,
    currentProcess: ProcessData,
    history?: AIConversationMessage[],
    images?: AIImageInput[],
    context?: AIProcessContext
  ): Promise<AIProcessResponse>;
}
