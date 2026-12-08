import type {
  AIConversationMessage,
  AIProcessContext,
  AIProcessResponse,
  AITokenUsage,
  ExistingWorkflowSummary,
  ProcessData,
  ProcessEdge,
  ProcessNode,
} from "./types";
import {
  estimateNodeDimensions,
  getConnectedComponents,
  getLayoutedElements,
  layoutSingleComponent,
} from "../process/layout";
import {
  AIServiceError,
  MAX_GRAPH_EDGES,
  MAX_GRAPH_NODES,
  parseAIResponse,
  parseProcessData,
  SemanticValidationError,
  validateFlowchartSemantics,
} from "./validation";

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
 * Summarizes disconnected flowcharts already on the canvas and derives a non-colliding
 * ID prefix so side-by-side additions or single-chart replacements never overwrite siblings.
 */
export function summarizeExistingWorkflows(currentProcess: ProcessData): {
  existingWorkflows: ExistingWorkflowSummary[];
  nextWorkflowPrefix: string;
} {
  const components = getConnectedComponents(currentProcess.nodes, currentProcess.edges);
  const existingWorkflows: ExistingWorkflowSummary[] = components.map((comp, index) => {
    const startNode = comp.nodes.find((node) => node.type === "start") || comp.nodes[0];
    const title = startNode?.label?.trim() || `Flowchart ${index + 1}`;
    return {
      flowchartNumber: index + 1,
      title,
      nodeCount: comp.nodes.length,
      edgeCount: comp.edges.length,
      nodeIds: comp.nodes.map((node) => node.id),
    };
  });

  const existingIds = [
    ...currentProcess.nodes.map((node) => node.id),
    ...currentProcess.edges.map((edge) => edge.id),
  ];
  let prefixNumber = Math.max(2, components.length + 1);
  while (existingIds.some((id) => id.startsWith(`w${prefixNumber}_`))) {
    prefixNumber++;
  }

  return {
    existingWorkflows,
    nextWorkflowPrefix: `w${prefixNumber}_`,
  };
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

  const shouldIncludeWorkflows = currentProcess.nodes.length > 0 && !context?.isStarterStub;
  const workflowSummary = shouldIncludeWorkflows ? summarizeExistingWorkflows(currentProcess) : null;

  if (!context) {
    if (workflowSummary && workflowSummary.existingWorkflows.length > 1) {
      return JSON.stringify({
        request: message,
        processContext: {
          existingWorkflows: workflowSummary.existingWorkflows,
          nextWorkflowPrefix: workflowSummary.nextWorkflowPrefix,
        },
        currentProcess: compactProcess,
      });
    }
    return JSON.stringify({ request: message, currentProcess: compactProcess });
  }

  const processContext = {
    name: context.name,
    ...(context.description ? { description: context.description } : {}),
    department: context.department,
    ownerName: context.ownerName,
    participants: context.participants,
    isStarterStub: Boolean(context.isStarterStub),
    ...(workflowSummary
      ? {
          existingWorkflows: workflowSummary.existingWorkflows,
          nextWorkflowPrefix: workflowSummary.nextWorkflowPrefix,
        }
      : {}),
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

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function measureGraphBounds(nodes: ProcessNode[]): Bounds {
  const boxes = nodes.map((node) => ({
    node,
    ...estimateNodeDimensions(node),
  }));
  return {
    minX: Math.min(...boxes.map((b) => b.node.position.x)),
    minY: Math.min(...boxes.map((b) => b.node.position.y)),
    maxX: Math.max(...boxes.map((b) => b.node.position.x + b.width)),
    maxY: Math.max(...boxes.map((b) => b.node.position.y + b.height)),
  };
}

function translateComponentNodes(
  nodes: ProcessNode[],
  offsetX: number,
  offsetY: number
): ProcessNode[] {
  return nodes.map((node) => ({
    ...node,
    position: {
      x: Math.round(node.position.x + offsetX),
      y: Math.round(node.position.y + offsetY),
    },
  }));
}

export function finalizeProcessLayout(
  processUpdate: ProcessData,
  currentProcess: ProcessData
): ProcessData {
  if (processUpdate.nodes.length === 0) {
    return { nodes: [], edges: [] };
  }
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

  const components = getConnectedComponents(processUpdate.nodes, processUpdate.edges);
  if (currentProcess.nodes.length === 0 || components.length <= 1) {
    return getLayoutedElements(processUpdate.nodes, processUpdate.edges);
  }

  const HORIZONTAL_GAP = 120;
  const VERTICAL_BUFFER = 60;
  const currentNodeById = new Map(currentProcess.nodes.map((node) => [node.id, node]));
  const currentEdgeSigs = new Set(
    currentProcess.edges.map((edge) => `${edge.id}:${edge.source}:${edge.target}`)
  );
  const currentEdgesForNodes = (ids: Set<string>) =>
    currentProcess.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target));

  const oldComponents = getConnectedComponents(currentProcess.nodes, currentProcess.edges)
    .map((comp) => ({
      idSet: new Set(comp.nodes.map((node) => node.id)),
      bounds: measureGraphBounds(comp.nodes),
    }))
    .sort((a, b) => a.bounds.minX - b.bounds.minX);

  const survivingNodeIds = new Set(processUpdate.nodes.map((node) => node.id));
  const vacatedOldSlots = oldComponents
    .filter((oldComp) => !Array.from(oldComp.idSet).some((id) => survivingNodeIds.has(id)))
    .map((oldComp) => oldComp.bounds);

  type PlacedComponent = {
    order: number;
    kind: "unchanged" | "modified" | "replaced" | "added";
    shifted: boolean;
    nodes: ProcessNode[];
    bounds: Bounds;
  };

  const placed: PlacedComponent[] = [];
  const pendingAdded: { order: number; nodes: ProcessNode[]; edges: ProcessData["edges"] }[] = [];
  let hasSurvivingComponent = false;

  components.forEach((comp, order) => {
    const compIds = new Set(comp.nodes.map((n) => n.id));
    const allExisted = comp.nodes.every((n) => currentNodeById.has(n.id));
    const oldEdges = currentEdgesForNodes(compIds);
    const sameEdges =
      allExisted &&
      comp.edges.length === oldEdges.length &&
      comp.edges.every((edge) => currentEdgeSigs.has(`${edge.id}:${edge.source}:${edge.target}`));

    if (allExisted && sameEdges) {
      hasSurvivingComponent = true;
      const anchored = comp.nodes.map((node) => ({
        ...node,
        position: { ...currentNodeById.get(node.id)!.position },
      }));
      placed.push({
        order,
        kind: "unchanged",
        shifted: false,
        nodes: anchored,
        bounds: measureGraphBounds(anchored),
      });
      return;
    }

    const matchedOld = oldComponents.filter((oldComp) =>
      comp.nodes.some((node) => oldComp.idSet.has(node.id))
    );
    if (matchedOld.length > 0) {
      hasSurvivingComponent = true;
      const laidOut = layoutSingleComponent(comp.nodes, comp.edges, "TB");
      const rawBounds = measureGraphBounds(laidOut);
      const anchorX = Math.min(...matchedOld.map((m) => m.bounds.minX));
      const anchorY = Math.min(...matchedOld.map((m) => m.bounds.minY));
      const shiftedNodes = translateComponentNodes(
        laidOut,
        anchorX - rawBounds.minX,
        anchorY - rawBounds.minY
      );
      placed.push({
        order,
        kind: "modified",
        shifted: false,
        nodes: shiftedNodes,
        bounds: measureGraphBounds(shiftedNodes),
      });
      return;
    }

    const vacatedSlot = vacatedOldSlots.shift();
    if (vacatedSlot) {
      const laidOut = layoutSingleComponent(comp.nodes, comp.edges, "TB");
      const rawBounds = measureGraphBounds(laidOut);
      const shiftedNodes = translateComponentNodes(
        laidOut,
        vacatedSlot.minX - rawBounds.minX,
        vacatedSlot.minY - rawBounds.minY
      );
      placed.push({
        order,
        kind: "replaced",
        shifted: false,
        nodes: shiftedNodes,
        bounds: measureGraphBounds(shiftedNodes),
      });
      return;
    }

    pendingAdded.push({ order, nodes: comp.nodes, edges: comp.edges });
  });

  if (!hasSurvivingComponent) {
    return getLayoutedElements(processUpdate.nodes, processUpdate.edges);
  }

  const baseMinY = placed.length > 0 ? Math.min(...placed.map((p) => p.bounds.minY)) : 40;
  let cursorX =
    placed.length > 0 ? Math.max(...placed.map((p) => p.bounds.maxX)) + HORIZONTAL_GAP : 40;

  for (const item of pendingAdded) {
    const laidOut = layoutSingleComponent(item.nodes, item.edges, "TB");
    const rawBounds = measureGraphBounds(laidOut);
    const shiftedNodes = translateComponentNodes(
      laidOut,
      cursorX - rawBounds.minX,
      baseMinY - rawBounds.minY
    );
    const placedBounds = measureGraphBounds(shiftedNodes);
    placed.push({
      order: item.order,
      kind: "added",
      shifted: false,
      nodes: shiftedNodes,
      bounds: placedBounds,
    });
    cursorX = placedBounds.maxX + HORIZONTAL_GAP;
  }

  // Keep left-to-right order and push downstream boxes right only when an altered/new box overlaps.
  placed.sort((a, b) => a.bounds.minX - b.bounds.minX || a.order - b.order);
  for (let i = 0; i < placed.length; i++) {
    let moved = true;
    while (moved) {
      moved = false;
      for (let j = 0; j < i; j++) {
        if (placed[i].kind === "unchanged" && placed[j].kind === "unchanged" && !placed[j].shifted) {
          continue;
        }
        const prev = placed[j].bounds;
        const curr = placed[i].bounds;
        const overlapsY =
          curr.minY < prev.maxY + VERTICAL_BUFFER && curr.maxY + VERTICAL_BUFFER > prev.minY;
        const overlapsX =
          curr.minX < prev.maxX + HORIZONTAL_GAP && curr.maxX + HORIZONTAL_GAP > prev.minX;
        if (overlapsY && overlapsX) {
          const shiftX = prev.maxX + HORIZONTAL_GAP - curr.minX;
          if (shiftX > 0) {
            placed[i].nodes = translateComponentNodes(placed[i].nodes, shiftX, 0);
            placed[i].bounds = {
              ...curr,
              minX: curr.minX + shiftX,
              maxX: curr.maxX + shiftX,
            };
            placed[i].shifted = true;
            moved = true;
            break;
          }
        }
      }
    }
  }

  const positionedById = new Map<string, ProcessNode>();
  for (const comp of placed) {
    for (const node of comp.nodes) {
      positionedById.set(node.id, node);
    }
  }

  return {
    ...processUpdate,
    nodes: processUpdate.nodes.map((node) => positionedById.get(node.id) || node),
  };
}

export interface ModelGenerationAttempt {
  text: string;
  usage?: AITokenUsage;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "step",
  "start", "end", "task", "check", "process", "workflow", "request",
]);

function normalizeLabelWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .trim()
      .split(/\s+/)
      .filter((word) => word.length >= 3 && !STOP_WORDS.has(word))
  );
}

function labelsMatchSemantically(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA && normA === normB) return true;
  const wordsA = normalizeLabelWords(a);
  const wordsB = normalizeLabelWords(b);
  if (wordsA.size === 0 || wordsB.size === 0) return false;
  let shared = 0;
  wordsA.forEach((word) => {
    if (wordsB.has(word)) shared++;
  });
  return shared > 0 && shared / Math.min(wordsA.size, wordsB.size) >= 0.5;
}

type ExplicitWorkflowAction =
  | { mode: "side-by-side" }
  | { mode: "replace-all" }
  | { mode: "replace-one"; targetFlowchartNumber: number }
  | { mode: "extend-one"; targetFlowchartNumber: number }
  | { mode: "extend" };

function parseExplicitWorkflowAction(
  userMessage?: string,
  history: AIConversationMessage[] = []
): ExplicitWorkflowAction | null {
  const text = (userMessage || "").trim();
  if (!text) return null;

  const replaceOneMatch = text.match(/\breplace flowchart\s+(\d+)\b/i);
  if (replaceOneMatch && !/\breplace all\b/i.test(text)) {
    return { mode: "replace-one", targetFlowchartNumber: Number(replaceOneMatch[1]) };
  }

  const extendOneMatch = text.match(/\bextend flowchart\s+(\d+)\b/i);
  if (extendOneMatch) {
    return { mode: "extend-one", targetFlowchartNumber: Number(extendOneMatch[1]) };
  }

  if (
    /\bside[\s-]*by[\s-]*side\b|\balongside\b|\bnext to (the )?existing\b|\badd as flowchart\s+\d+\b|\bseparate flowchart\b|\bleave (the )?existing (one|flowchart|flowcharts) untouched\b/i.test(text)
  ) {
    return { mode: "side-by-side" };
  }

  const hasStepTarget = /\b(step|node|task|edge|branch|link|arrow|connection|approval|decision)\b/i.test(text);
  if (
    /^\s*replace all existing flowcharts\b/i.test(text) ||
    /^\s*replace the existing flowchart (with the new one|completely)\b/i.test(text) ||
    /\b(replace|overwrite|discard|clear|reset|rebuild|wipe)\b.*\b(existing|current|all|canvas|everything|whole|entire|old)\b/i.test(text) ||
    (!hasStepTarget && /\b(delete|remove|clear|wipe|reset|erase)\b.*\b(existing|current|all|canvas|everything|flowchart|flowcharts|diagram|workflow)\b/i.test(text)) ||
    /\b(start over|from scratch)\b/i.test(text)
  ) {
    return { mode: "replace-all" };
  }

  if (
    /\bcontinue and extend the existing flowchart\b|\bupdate and merge into the current flowchart\b|\bextend the existing flowchart\b|\bmerge into (the )?existing\b/i.test(text)
  ) {
    return { mode: "extend" };
  }

  // Handle concise replies immediately following an AI disambiguation question.
  const lastAssistant = [...history].reverse().find((entry) => entry.role === "assistant")?.content || "";
  const answeredDisambiguation = /side-by-side|extend|replace/i.test(lastAssistant);
  if (answeredDisambiguation) {
    if (/^\s*replace(\s+(it|all|existing))?\s*[.!]?\s*$/i.test(text)) return { mode: "replace-all" };
    if (/^\s*(continue|extend|merge)(\s+(it|existing))?\s*[.!]?\s*$/i.test(text)) return { mode: "extend" };
  }

  return null;
}

export function buildDisambiguationResponse(
  existingWorkflows: ExistingWorkflowSummary[],
  usage?: AITokenUsage
): AIProcessResponse {
  if (existingWorkflows.length <= 1) {
    const title = existingWorkflows[0]?.title || "an existing workflow";
    return {
      ...(usage ? { usage } : {}),
      responseMessage: `You already have "${title}" on this canvas. Would you like to create the new flowchart side-by-side alongside it, continue and extend the existing flowchart, or replace it?`,
      suggestedChanges: [],
      suggestedPrompts: [
        "Create the new flowchart side-by-side alongside the existing one",
        "Continue and extend the existing flowchart with this workflow",
        "Replace the existing flowchart with the new one",
      ],
    };
  }

  const listSummary = existingWorkflows
    .map((wf) => `Flowchart ${wf.flowchartNumber}: ${wf.title}`)
    .join(", ");

  const suggestedPrompts: string[] = [
    `Add as Flowchart ${existingWorkflows.length + 1} side-by-side alongside the existing flowcharts`,
    ...existingWorkflows.map((wf) => `Extend Flowchart ${wf.flowchartNumber} (${wf.title}) with this workflow`),
    ...existingWorkflows.map((wf) => `Replace Flowchart ${wf.flowchartNumber} (${wf.title}) and keep the others`),
    "Replace all existing flowcharts on the canvas with this new one",
  ];

  return {
    ...(usage ? { usage } : {}),
    responseMessage: `You already have ${existingWorkflows.length} flowcharts on this canvas (${listSummary}). Choose how to proceed with this new workflow:`,
    suggestedChanges: [],
    suggestedPrompts: suggestedPrompts.slice(0, 12),
  };
}

function prefixNewGraph(
  newNodes: ProcessNode[],
  newEdges: ProcessEdge[],
  existingNodes: ProcessNode[],
  existingEdges: ProcessEdge[],
  preferredPrefix: string
): ProcessData {
  const existingNodeIds = new Set(existingNodes.map((node) => node.id));
  const existingEdgeIds = new Set(existingEdges.map((edge) => edge.id));
  let prefix = preferredPrefix;
  let suffix = 2;
  while (
    newNodes.some((node) => existingNodeIds.has(node.id.startsWith(prefix) ? node.id : `${prefix}${node.id}`)) ||
    newEdges.some((edge) => existingEdgeIds.has(edge.id.startsWith(prefix) ? edge.id : `${prefix}${edge.id}`))
  ) {
    prefix = `w${suffix++}_`;
  }

  const usedNodeIds = new Set(existingNodeIds);
  const hasAnyNodeCollision = newNodes.some((node) => usedNodeIds.has(node.id));
  const nodeIdMap = new Map<string, string>();
  const prefixedNodes = newNodes.map((node, idx) => {
    let nextId = (hasAnyNodeCollision || usedNodeIds.has(node.id)) && !node.id.startsWith(prefix)
      ? `${prefix}${node.id}`
      : node.id;
    while (usedNodeIds.has(nextId)) {
      nextId = `${prefix}n_${idx}_${usedNodeIds.size}`;
    }
    usedNodeIds.add(nextId);
    nodeIdMap.set(node.id, nextId);
    return { ...node, id: nextId };
  });

  const usedEdgeIds = new Set(existingEdgeIds);
  const prefixedEdges = newEdges.map((edge, idx) => {
    let nextId = usedEdgeIds.has(edge.id) ? `${prefix}${edge.id}` : edge.id;
    while (usedEdgeIds.has(nextId)) {
      nextId = `${prefix}e_${idx}_${usedEdgeIds.size}`;
    }
    usedEdgeIds.add(nextId);
    return {
      ...edge,
      id: nextId,
      source: nodeIdMap.get(edge.source) || edge.source,
      target: nodeIdMap.get(edge.target) || edge.target,
    };
  });

  const combined = {
    nodes: [...existingNodes, ...prefixedNodes],
    edges: [...existingEdges, ...prefixedEdges],
  };

  if (combined.nodes.length > MAX_GRAPH_NODES || combined.edges.length > MAX_GRAPH_EDGES) {
    throw new AIServiceError(
      `Combined flowcharts exceed the ${MAX_GRAPH_NODES}-node / ${MAX_GRAPH_EDGES}-connection canvas limit. Remove steps or replace an existing flowchart instead.`,
      400
    );
  }

  return parseProcessData(combined, false);
}

function trySpliceWorkflowExtension(
  targetNodes: ProcessNode[],
  targetEdges: ProcessEdge[],
  newNodes: ProcessNode[],
  newEdges: ProcessEdge[],
  preferredPrefix: string
): ProcessData | null {
  const prefixed = prefixNewGraph(newNodes, newEdges, targetNodes, targetEdges, preferredPrefix);
  const appendedNodes = prefixed.nodes.slice(targetNodes.length);
  const appendedEdges = prefixed.edges.slice(targetEdges.length);

  const incomingToTarget = new Map<string, number>();
  for (const edge of targetEdges) {
    incomingToTarget.set(edge.target, (incomingToTarget.get(edge.target) || 0) + 1);
  }
  const endCandidates = targetNodes.filter(
    (node) => node.type === "end" && (incomingToTarget.get(node.id) || 0) > 0
  );
  const primaryEnd =
    endCandidates.find((node) => !/reject|fail|cancel|deny/i.test(node.label)) ||
    endCandidates[0];

  const startNode = appendedNodes.find((node) => node.type === "start");
  if (!primaryEnd || !startNode) return null;

  const startOutgoing = appendedEdges.filter((edge) => edge.source === startNode.id);
  if (startOutgoing.length === 0) return null;

  const splicedNodes = [
    ...targetNodes.filter((node) => node.id !== primaryEnd.id),
    ...appendedNodes.filter((node) => node.id !== startNode.id),
  ];

  const firstTargetId = startOutgoing[0].target;
  const rewiringEdges = targetEdges.map((edge) =>
    edge.target === primaryEnd.id ? { ...edge, target: firstTargetId } : edge
  );
  const splicedEdges = [
    ...rewiringEdges,
    ...appendedEdges.filter((edge) => edge.source !== startNode.id),
  ];

  const candidate = { nodes: splicedNodes, edges: splicedEdges };
  if (validateFlowchartSemantics(candidate).length > 0) return null;
  return candidate;
}

/**
 * Prevents non-starter flowcharts from being silently overwritten when a model
 * ignores clarification or side-by-side rules and emits a replacement processUpdate.
 */
export function enforceMultiFlowchartSafety(
  result: AIProcessResponse,
  currentProcess: ProcessData,
  userMessage?: string,
  history: AIConversationMessage[] = [],
  isStarterStub = false
): AIProcessResponse {
  if (currentProcess.nodes.length === 0 || isStarterStub || !result.processUpdate) {
    return result;
  }

  const { existingWorkflows, nextWorkflowPrefix } = summarizeExistingWorkflows(currentProcess);
  if (existingWorkflows.length === 0) return result;

  const existingNodesByWf = existingWorkflows.map((wf) => ({
    wf,
    nodes: currentProcess.nodes.filter((node) => wf.nodeIds.includes(node.id)),
  }));

  const droppedWorkflows: ExistingWorkflowSummary[] = [];
  for (const { wf, nodes } of existingNodesByWf) {
    const semanticMatches = nodes.filter((oldNode) =>
      result.processUpdate!.nodes.some((newNode) => labelsMatchSemantically(oldNode.label, newNode.label))
    ).length;
    const minRequiredMatches =
      wf.nodeCount <= 2 ? 1 : Math.max(2, Math.ceil(wf.nodeCount * 0.4));
    if (semanticMatches < minRequiredMatches) {
      droppedWorkflows.push(wf);
    }
  }

  if (droppedWorkflows.length === 0) return result;

  const explicitAction = parseExplicitWorkflowAction(userMessage, history);
  if (!explicitAction) {
    return buildDisambiguationResponse(existingWorkflows, result.usage);
  }

  if (explicitAction.mode === "replace-all") {
    return result;
  }

  if (explicitAction.mode === "side-by-side") {
    const survivingExistingIds = new Set(
      existingWorkflows
        .filter((wf) => !droppedWorkflows.some((d) => d.flowchartNumber === wf.flowchartNumber))
        .flatMap((wf) => wf.nodeIds)
    );
    const candidateNewNodes = result.processUpdate.nodes.filter((node) => !survivingExistingIds.has(node.id));
    const candidateNewNodeIds = new Set(candidateNewNodes.map((node) => node.id));
    const candidateNewEdges = result.processUpdate.edges.filter(
      (edge) => candidateNewNodeIds.has(edge.source) && candidateNewNodeIds.has(edge.target)
    );
    const merged = prefixNewGraph(
      candidateNewNodes,
      candidateNewEdges,
      currentProcess.nodes,
      currentProcess.edges,
      nextWorkflowPrefix
    );
    return {
      ...result,
      processUpdate: merged,
    };
  }

  if (explicitAction.mode === "replace-one") {
    const siblingDropped = droppedWorkflows.filter(
      (wf) => wf.flowchartNumber !== explicitAction.targetFlowchartNumber
    );
    if (siblingDropped.length === 0) return result;

    const keepNodeIds = new Set(
      existingWorkflows
        .filter((wf) => wf.flowchartNumber !== explicitAction.targetFlowchartNumber)
        .flatMap((wf) => wf.nodeIds)
    );
    const keptSiblingNodes = currentProcess.nodes.filter((node) => keepNodeIds.has(node.id));
    const keptSiblingEdges = currentProcess.edges.filter(
      (edge) => keepNodeIds.has(edge.source) && keepNodeIds.has(edge.target)
    );
    const replacementNodes = result.processUpdate.nodes.filter((node) => !keepNodeIds.has(node.id));
    const replacementIds = new Set(replacementNodes.map((node) => node.id));
    const replacementEdges = result.processUpdate.edges.filter(
      (edge) => replacementIds.has(edge.source) && replacementIds.has(edge.target)
    );
    return {
      ...result,
      processUpdate: prefixNewGraph(
        replacementNodes,
        replacementEdges,
        keptSiblingNodes,
        keptSiblingEdges,
        nextWorkflowPrefix
      ),
    };
  }

  // extend / extend-one
  const targetNum = explicitAction.mode === "extend-one" ? explicitAction.targetFlowchartNumber : 1;
  const targetWf = existingWorkflows.find((wf) => wf.flowchartNumber === targetNum) || existingWorkflows[0];
  const siblingIds = new Set(
    existingWorkflows
      .filter((wf) => wf.flowchartNumber !== targetWf.flowchartNumber)
      .flatMap((wf) => wf.nodeIds)
  );
  const keptSiblingNodes = currentProcess.nodes.filter((node) => siblingIds.has(node.id));
  const keptSiblingEdges = currentProcess.edges.filter(
    (edge) => siblingIds.has(edge.source) && siblingIds.has(edge.target)
  );

  const targetWasDropped = droppedWorkflows.some((wf) => wf.flowchartNumber === targetWf.flowchartNumber);
  if (targetWasDropped) {
    const targetIdSet = new Set(targetWf.nodeIds);
    const targetNodes = currentProcess.nodes.filter((node) => targetIdSet.has(node.id));
    const targetEdges = currentProcess.edges.filter(
      (edge) => targetIdSet.has(edge.source) && targetIdSet.has(edge.target)
    );
    const spliced = trySpliceWorkflowExtension(
      targetNodes,
      targetEdges,
      result.processUpdate.nodes,
      result.processUpdate.edges,
      nextWorkflowPrefix
    );
    const baseForMerge = spliced || { nodes: result.processUpdate.nodes, edges: result.processUpdate.edges };
    if (spliced) {
      return {
        ...result,
        processUpdate:
          keptSiblingNodes.length > 0
            ? prefixNewGraph(
                spliced.nodes,
                spliced.edges,
                keptSiblingNodes,
                keptSiblingEdges,
                nextWorkflowPrefix
              )
            : spliced,
      };
    }
    return {
      ...result,
      processUpdate: prefixNewGraph(
        baseForMerge.nodes,
        baseForMerge.edges,
        currentProcess.nodes,
        currentProcess.edges,
        nextWorkflowPrefix
      ),
    };
  }

  if (keptSiblingNodes.length > 0) {
    const candidateNodes = result.processUpdate.nodes.filter((node) => !siblingIds.has(node.id));
    const candidateIds = new Set(candidateNodes.map((node) => node.id));
    const candidateEdges = result.processUpdate.edges.filter(
      (edge) => candidateIds.has(edge.source) && candidateIds.has(edge.target)
    );
    return {
      ...result,
      processUpdate: prefixNewGraph(
        candidateNodes,
        candidateEdges,
        keptSiblingNodes,
        keptSiblingEdges,
        nextWorkflowPrefix
      ),
    };
  }

  return result;
}

const DELETE_PROMPT_PATTERN =
  /^(?:please\s+)?(?:confirm[,:]?\s*)?(?:delete|remove|clear|wipe|reset|erase|empty|drop)\s+(?:the\s+|this\s+|all\s+|every\s+|entire\s+|whole\s+|current\s+|existing\s+)*(?:flowchart|flowcharts|diagram|diagrams|workflow|workflows|canvas|everything|all nodes|it)\s*[.!]?$/i;

const CONFIRMED_CLEAR_ALL_PATTERN =
  /^(?:yes,\s*delete\s+".*"\s+and clear the canvas|delete all flowcharts and clear the canvas|(?:please\s+)?(?:confirm[,:]?\s*)?(?:delete|remove|clear|wipe|reset|erase)\s+(?:all\s+(?:existing\s+)?(?:flowcharts|diagrams|workflows|nodes)|everything|the entire canvas))\s*[.!]?$/i;

const DELETE_ONE_FLOWCHART_PATTERN =
  /^(?:please\s+)?(?:confirm[,:]?\s*)?(?:delete|remove|clear|drop|erase)\s+(?:the\s+)?flowchart\s+(\d+)\b(?:\s*\([^)]*\))?(?:\s+and keep the others)?\s*[.!]?$/i;

export function isClearAllRequest(userMessage?: string): boolean {
  const text = (userMessage || "").trim();
  if (!text || /[?]/.test(text)) return false;
  return CONFIRMED_CLEAR_ALL_PATTERN.test(text) || DELETE_PROMPT_PATTERN.test(text);
}

/**
 * Handles pure flowchart delete/clear commands and confirmation clicks deterministically
 * with zero AI tokens and without falling into the Side-by-Side/Extend/Replace loop.
 */
export function tryHandleDirectDeleteCommand(
  userMessage: string | undefined,
  currentProcess: ProcessData,
  hasImages = false
): AIProcessResponse | null {
  if (hasImages) return null;
  const text = (userMessage || "").trim();
  if (!text) return null;

  if (/^keep (?:the current flowchart|all flowcharts)\s*\(cancel\)$/i.test(text)) {
    return {
      responseMessage: "Kept the existing flowchart unchanged.",
      suggestedChanges: [],
      suggestedPrompts: [],
    };
  }

  if (
    /[?]|^(how|what|why|when|where|can|could|should|would|is|are|do|does|will|explain)\b/i.test(text)
  ) {
    return null;
  }

  const hasCompoundBuildVerb =
    /\b(create|build|make|generate|map|design|draw|add|insert|update|replace|with a new|instead)\b/i.test(text);
  const isActionButton =
    /^yes,\s*delete\b/i.test(text) ||
    /^delete all flowcharts and clear the canvas$/i.test(text) ||
    DELETE_ONE_FLOWCHART_PATTERN.test(text);
  if (hasCompoundBuildVerb && !isActionButton) {
    return null;
  }

  const deleteOneMatch = text.match(DELETE_ONE_FLOWCHART_PATTERN);
  if (deleteOneMatch) {
    if (currentProcess.nodes.length === 0) {
      return {
        responseMessage: "The canvas is already empty.",
        suggestedChanges: [],
        suggestedPrompts: [],
      };
    }

    const targetNumber = Number(deleteOneMatch[1]);
    const { existingWorkflows } = summarizeExistingWorkflows(currentProcess);
    const targetWf = existingWorkflows.find((wf) => wf.flowchartNumber === targetNumber);
    if (!targetWf) {
      const listSummary = existingWorkflows
        .map((wf) => `Flowchart ${wf.flowchartNumber}: ${wf.title}`)
        .join(", ");
      return {
        responseMessage: `Could not find Flowchart ${targetNumber}. Current charts on this canvas: ${listSummary}. Choose which one to delete:`,
        suggestedChanges: [],
        suggestedPrompts: [
          ...existingWorkflows.map(
            (wf) => `Delete Flowchart ${wf.flowchartNumber} (${wf.title.replace(/"/g, "'")}) and keep the others`
          ),
          "Delete all flowcharts and clear the canvas",
          "Keep all flowcharts (cancel)",
        ].slice(0, 12),
      };
    }

    if (existingWorkflows.length === 1) {
      return {
        responseMessage: `Deleted Flowchart 1 ("${targetWf.title}") and cleared the canvas.`,
        processUpdate: { nodes: [], edges: [] },
        suggestedChanges: [`Cleared Flowchart 1: ${targetWf.title}`],
        suggestedPrompts: ["Map a new business workflow from scratch"],
      };
    }

    const removedIds = new Set(targetWf.nodeIds);
    return {
      responseMessage: `Deleted Flowchart ${targetNumber} ("${targetWf.title}") and kept the remaining flowchart(s).`,
      processUpdate: {
        nodes: currentProcess.nodes.filter((node) => !removedIds.has(node.id)),
        edges: currentProcess.edges.filter(
          (edge) => !removedIds.has(edge.source) && !removedIds.has(edge.target)
        ),
      },
      suggestedChanges: [`Removed Flowchart ${targetNumber}: ${targetWf.title}`],
      suggestedPrompts: [],
    };
  }

  const isConfirmedClear = CONFIRMED_CLEAR_ALL_PATTERN.test(text);
  const isDeletePrompt = isConfirmedClear || DELETE_PROMPT_PATTERN.test(text);
  if (!isDeletePrompt) return null;

  if (currentProcess.nodes.length === 0) {
    return {
      responseMessage: "The canvas is already empty.",
      suggestedChanges: [],
      suggestedPrompts: [],
    };
  }

  if (isConfirmedClear) {
    return {
      responseMessage: "Deleted all flowcharts and cleared the canvas.",
      processUpdate: { nodes: [], edges: [] },
      suggestedChanges: ["Cleared all nodes and transitions from canvas"],
      suggestedPrompts: ["Map a new business workflow from scratch"],
    };
  }

  const { existingWorkflows } = summarizeExistingWorkflows(currentProcess);
  if (existingWorkflows.length <= 1) {
    const safeTitle = (existingWorkflows[0]?.title || "this flowchart").replace(/"/g, "'");
    return {
      responseMessage: `Are you sure you want to delete "${safeTitle}" and clear the canvas?`,
      suggestedChanges: [],
      suggestedPrompts: [
        `Yes, delete "${safeTitle}" and clear the canvas`,
        "Keep the current flowchart (cancel)",
      ],
    };
  }

  const listSummary = existingWorkflows
    .map((wf) => `Flowchart ${wf.flowchartNumber}: ${wf.title}`)
    .join(", ");
  return {
    responseMessage: `You have ${existingWorkflows.length} flowcharts on this canvas (${listSummary}). Choose what to delete:`,
    suggestedChanges: [],
    suggestedPrompts: [
      ...existingWorkflows.map(
        (wf) => `Delete Flowchart ${wf.flowchartNumber} (${wf.title.replace(/"/g, "'")}) and keep the others`
      ),
      "Delete all flowcharts and clear the canvas",
      "Keep all flowcharts (cancel)",
    ].slice(0, 12),
  };
}

export async function runValidatedWithRepair(
  generate: (repairContext?: { previousText: string; repairPrompt: string }) => Promise<ModelGenerationAttempt>,
  currentProcess: ProcessData,
  providerLabel: string,
  layoutErrorMessage = "Unable to arrange the generated flowchart. Your saved diagram has not changed.",
  invalidErrorMessage = "AI returned an invalid flowchart. Your saved diagram has not changed. Please try rephrasing your request.",
  options?: { userMessage?: string; history?: AIConversationMessage[]; isStarterStub?: boolean; hasImages?: boolean }
): Promise<AIProcessResponse> {
  const directDelete = tryHandleDirectDeleteCommand(
    options?.userMessage,
    currentProcess,
    options?.hasImages
  );
  if (directDelete) return directDelete;

  const first = await generate();
  let combinedUsage = first.usage;
  let candidateText = first.text;
  const allowEmpty = isClearAllRequest(options?.userMessage);

  for (let repairAttempt = 0; repairAttempt < 2; repairAttempt++) {
    let stage = "json";
    try {
      const payload: unknown = JSON.parse(stripJsonCodeFences(candidateText));
      stage = "validation";
      const parsed = parseAIResponse(payload, true, currentProcess, allowEmpty);
      if (combinedUsage) parsed.usage = combinedUsage;
      stage = "layout";
      const result = enforceMultiFlowchartSafety(
        parsed,
        currentProcess,
        options?.userMessage,
        options?.history,
        options?.isStarterStub
      );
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
