import type {
  AIConversationMessage,
  AIProcessContext,
  AIProcessResponse,
  AITokenUsage,
  ProcessData,
} from "./types";
import { estimateNodeDimensions, getConnectedComponents, getLayoutedElements } from "../process/layout";
import { AIServiceError, parseAIResponse, SemanticValidationError } from "./validation";

const MAX_HISTORY_MESSAGES = 8;
const DEFAULT_HISTORY_CHAR_LIMIT = 1000;
const LATEST_LONG_USER_CHAR_LIMIT = 4500;
const TOTAL_HISTORY_CHAR_BUDGET = 8000;

/**
 * Detects whether a process graph is still the unmodified 3-node blank starter stub
 * created by POST /api/processes when no templateId is selected.
 */
export function isStarterStubProcess(graph: ProcessData): boolean {
  if (graph.nodes.length !== 3 || graph.edges.length !== 2) return false;
  const start = graph.nodes.find((node) => node.type === "start");
  const task = graph.nodes.find((node) => node.type === "task");
  const end = graph.nodes.find((node) => node.type === "end");
  if (!start || !task || !end) return false;
  if (task.label !== "Initial Execution Step") return false;
  if (!start.label.endsWith(" Initiated") || !end.label.endsWith(" Completed")) return false;
  const [firstEdge, secondEdge] = graph.edges;
  const hasStartToTask = graph.edges.some(
    (edge) => edge.source === start.id && edge.target === task.id && !edge.label && !edge.condition
  );
  const hasTaskToEnd = graph.edges.some(
    (edge) => edge.source === task.id && edge.target === end.id && !edge.label && !edge.condition
  );
  return Boolean(firstEdge && secondEdge && hasStartToTask && hasTaskToEnd);
}

export function parseSuggestedChanges(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const items = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    return items.length ? items : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Formats recent conversation turns for the AI provider, preserving applied-change summaries
 * and retaining extra detail for the most recent long user/document message within a token budget.
 */
export function formatConversationHistory(
  history: AIConversationMessage[] = []
): { role: "user" | "assistant"; content: string }[] {
  const recent = history.slice(-MAX_HISTORY_MESSAGES);
  const latestLongUserIndex = recent.reduce((found, entry, idx) => {
    if (entry.role === "user" && entry.content.length > DEFAULT_HISTORY_CHAR_LIMIT) return idx;
    return found;
  }, -1);

  const formatted = recent.map((entry, idx) => {
    let text = entry.content;
    if (entry.role === "assistant" && entry.suggestedChanges?.length) {
      const summary = `\n[Applied updates: ${entry.suggestedChanges.join("; ")}]`;
      const maxBase = Math.max(200, DEFAULT_HISTORY_CHAR_LIMIT - summary.length);
      text = `${text.slice(0, maxBase)}${summary}`;
    } else {
      const limit =
        idx === latestLongUserIndex ? LATEST_LONG_USER_CHAR_LIMIT : DEFAULT_HISTORY_CHAR_LIMIT;
      text = text.slice(0, limit);
    }
    return { role: entry.role, content: text };
  });

  // Enforce overall character budget by trimming oldest turns first if needed.
  let totalChars = formatted.reduce((sum, item) => sum + item.content.length, 0);
  for (let i = 0; i < formatted.length && totalChars > TOTAL_HISTORY_CHAR_BUDGET; i++) {
    if (i === latestLongUserIndex) continue;
    const excess = totalChars - TOTAL_HISTORY_CHAR_BUDGET;
    const minKeep = 250;
    const currentLen = formatted[i].content.length;
    if (currentLen > minKeep) {
      const targetLen = Math.max(minKeep, currentLen - excess);
      formatted[i] = { ...formatted[i], content: formatted[i].content.slice(0, targetLen) };
      totalChars -= currentLen - targetLen;
    }
  }

  return formatted;
}

/**
 * Serializes the user request, compact diagram state, and optional process metadata/participants.
 */
export function buildProcessUserPayload(
  message: string,
  currentProcess: ProcessData,
  context?: AIProcessContext
): string {
  const compactProcess = {
    ...currentProcess,
    nodes: currentProcess.nodes.map(({ position: _position, ...node }) => node),
  };

  if (!context) {
    return JSON.stringify({ request: message, currentProcess: compactProcess });
  }

  const processContext = {
    name: context.name,
    ...(context.description ? { description: context.description } : {}),
    department: context.department,
    ownerName: context.ownerName,
    participants: context.participants,
    isStarterStub: Boolean(context.isStarterStub),
  };

  return JSON.stringify({
    request: message,
    processContext,
    currentProcess: compactProcess,
  });
}

export function stripJsonCodeFences(rawText: string): string {
  return rawText.trim().replace(/^```(?:json)?\s*\n?/, "").replace(/\s*```$/, "");
}

export function buildRepairPrompt(rawText: string, reason: string): string {
  return [
    "Your previous JSON response failed flowchart validation. Fix ONLY the issues listed below while preserving valid steps, labels, and IDs from the request.",
    `Validation errors:\n- ${reason}`,
    `Previous output (truncated if long):\n${rawText.slice(0, 6000)}`,
    "Return ONLY a single valid JSON object matching the required schema.",
  ].join("\n\n");
}

export function mergeTokenUsage(
  first?: AITokenUsage,
  second?: AITokenUsage
): AITokenUsage | undefined {
  if (!first) return second;
  if (!second) return first;
  return {
    model: second.model || first.model,
    requestId: second.requestId ?? first.requestId,
    attempts: (first.attempts ?? 1) + (second.attempts ?? 1),
    inputTokens: first.inputTokens + second.inputTokens,
    outputTokens: first.outputTokens + second.outputTokens,
    cacheReadInputTokens: first.cacheReadInputTokens + second.cacheReadInputTokens,
    cacheCreationInputTokens: first.cacheCreationInputTokens + second.cacheCreationInputTokens,
    totalTokens: first.totalTokens + second.totalTokens,
  };
}

export function finalizeProcessLayout(
  processUpdate: ProcessData,
  currentProcess: ProcessData
): ProcessData {
  // Preserve hand-positioned diagrams for label/metadata-only edits.
  const topology = (graph: ProcessData) =>
    JSON.stringify({
      nodes: graph.nodes.map((node) => node.id).sort(),
      edges: graph.edges.map((edge) => `${edge.id}:${edge.source}:${edge.target}`).sort(),
    });
  if (topology(processUpdate) === topology(currentProcess)) {
    const positions = new Map(currentProcess.nodes.map((node) => [node.id, node.position]));
    return {
      ...processUpdate,
      nodes: processUpdate.nodes.map((node) => ({
        ...node,
        position: positions.get(node.id) ?? node.position,
      })),
    };
  }

  // When a new disconnected flowchart component is added side-by-side onto an existing
  // chart without altering existing components, keep existing component positions intact
  // and lay out only the new component(s) to the right.
  if (currentProcess.nodes.length > 0) {
    const currentNodeById = new Map(currentProcess.nodes.map((node) => [node.id, node]));
    const currentEdgeSigs = new Set(
      currentProcess.edges.map((edge) => `${edge.id}:${edge.source}:${edge.target}`)
    );
    const currentEdgesForNodes = (ids: Set<string>) =>
      currentProcess.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target));

    const components = getConnectedComponents(processUpdate.nodes, processUpdate.edges);
    if (components.length > 1) {
      const anchoredNodes: ProcessData["nodes"] = [];
      const newComponents: { nodes: ProcessData["nodes"]; edges: ProcessData["edges"] }[] = [];

      for (const comp of components) {
        const compIds = new Set(comp.nodes.map((n) => n.id));
        const allExisted = comp.nodes.every((n) => currentNodeById.has(n.id));
        const oldEdges = currentEdgesForNodes(compIds);
        const sameEdges =
          allExisted &&
          comp.edges.length === oldEdges.length &&
          comp.edges.every((edge) => currentEdgeSigs.has(`${edge.id}:${edge.source}:${edge.target}`));

        if (allExisted && sameEdges) {
          for (const node of comp.nodes) {
            anchoredNodes.push({ ...node, position: { ...currentNodeById.get(node.id)!.position } });
          }
        } else {
          newComponents.push(comp);
        }
      }

      if (anchoredNodes.length > 0 && newComponents.length > 0) {
        const anchoredBoxes = anchoredNodes.map((node) => ({
          node,
          ...estimateNodeDimensions(node),
        }));
        const baseMinY = Math.min(...anchoredBoxes.map((b) => b.node.position.y));
        let cursorX = Math.max(...anchoredBoxes.map((b) => b.node.position.x + b.width)) + 120;
        const positionedById = new Map(anchoredNodes.map((n) => [n.id, n]));

        for (const comp of newComponents) {
          const laidOut = getLayoutedElements(comp.nodes, comp.edges, "TB").nodes;
          const compBoxes = laidOut.map((node) => ({
            node,
            ...estimateNodeDimensions(node),
          }));
          const compMinX = Math.min(...compBoxes.map((b) => b.node.position.x));
          const compMinY = Math.min(...compBoxes.map((b) => b.node.position.y));
          const compMaxX = Math.max(...compBoxes.map((b) => b.node.position.x + b.width));
          const offsetX = cursorX - compMinX;
          const offsetY = baseMinY - compMinY;

          for (const node of laidOut) {
            positionedById.set(node.id, {
              ...node,
              position: {
                x: Math.round(node.position.x + offsetX),
                y: Math.round(node.position.y + offsetY),
              },
            });
          }
          cursorX += compMaxX - compMinX + 120;
        }

        return {
          ...processUpdate,
          nodes: processUpdate.nodes.map((node) => positionedById.get(node.id) || node),
        };
      }
    }
  }

  return getLayoutedElements(processUpdate.nodes, processUpdate.edges);
}

export interface ModelGenerationAttempt {
  text: string;
  usage?: AITokenUsage;
}

export async function runValidatedWithRepair(
  generate: (repairContext?: { previousText: string; repairPrompt: string }) => Promise<ModelGenerationAttempt>,
  currentProcess: ProcessData,
  providerLabel: string,
  layoutErrorMessage = "Unable to arrange the generated flowchart. Your saved diagram has not changed.",
  invalidErrorMessage = "AI returned an invalid flowchart. Your saved diagram has not changed. Please try rephrasing your request."
): Promise<AIProcessResponse> {
  const first = await generate();
  let combinedUsage = first.usage;
  let candidateText = first.text;

  for (let repairAttempt = 0; repairAttempt < 2; repairAttempt++) {
    let stage = "json";
    try {
      const payload: unknown = JSON.parse(stripJsonCodeFences(candidateText));
      stage = "validation";
      const result = parseAIResponse(payload, true, currentProcess);
      if (combinedUsage) result.usage = combinedUsage;
      stage = "layout";
      if (result.processUpdate) {
        result.processUpdate = finalizeProcessLayout(result.processUpdate, currentProcess);
      }
      return result;
    } catch (error) {
      if (error instanceof AIServiceError) throw error;
      const reason =
        stage === "validation" && error instanceof SemanticValidationError
          ? error.issues.join("\n- ")
          : stage === "validation" && error instanceof Error
            ? error.message
            : "Output was not valid JSON.";

      if (repairAttempt === 0 && stage !== "layout") {
        const repaired = await generate({
          previousText: candidateText,
          repairPrompt: buildRepairPrompt(candidateText, reason),
        });
        combinedUsage = mergeTokenUsage(combinedUsage, repaired.usage);
        candidateText = repaired.text;
        continue;
      }

      console.warn(`${providerLabel} flowchart rejected`, {
        stage,
        reason: stage === "validation" && error instanceof Error ? error.message : stage,
      });
      if (stage === "layout") throw new AIServiceError(layoutErrorMessage);
      throw new AIServiceError(invalidErrorMessage);
    }
  }

  throw new AIServiceError(invalidErrorMessage);
}
