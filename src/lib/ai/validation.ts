import { AIProcessResponse, ProcessData, ProcessNode, ProcessEdge } from "./types";

export const MAX_GRAPH_NODES = 120;
export const MAX_GRAPH_EDGES = 240;

export class AIServiceError extends Error {
  constructor(message: string, public readonly status = 502, public readonly retryAfter?: number) {
    super(message);
    this.name = "AIServiceError";
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function string(value: unknown, max = 2000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid text field");
  return value;
}

function optionalStrings(value: Record<string, unknown>, keys: string[], skipEmpty = false) {
  const result: Record<string, string> = {};
  for (const key of keys) {
    if (value[key] !== undefined && value[key] !== null) {
      if (typeof value[key] !== "string" || (value[key] as string).length > 2000) throw new Error("Invalid text field");
      const raw = value[key] as string;
      if (skipEmpty && !raw.trim()) continue;
      result[key] = skipEmpty ? raw.trim() : raw;
    }
  }
  return result;
}

export function parseProcessData(value: unknown, generated = false, allowEmpty = false): ProcessData {
  const data = object(value);
  if (!Array.isArray(data.nodes) || !Array.isArray(data.edges) || data.nodes.length > MAX_GRAPH_NODES || data.edges.length > MAX_GRAPH_EDGES) {
    throw new Error(`A flowchart must contain at most ${MAX_GRAPH_NODES} nodes and ${MAX_GRAPH_EDGES} connections`);
  }
  const ids = new Set<string>();
  const nodes: ProcessNode[] = data.nodes.map((raw) => {
    const node = object(raw);
    const id = string(node.id, 160).trim();
    if (ids.has(id)) throw new Error("Duplicate node ID");
    ids.add(id);
    if (!["start", "task", "approval", "decision", "end"].includes(node.type as string)) throw new Error("Unsupported node type");
    const position = node.position == null && generated ? { x: 0, y: 0 } : object(node.position);
    if (typeof position.x !== "number" || typeof position.y !== "number" || !Number.isFinite(position.x) || !Number.isFinite(position.y)) throw new Error("Invalid node position");
    if (node.required != null && typeof node.required !== "boolean") throw new Error("Invalid required flag");
    return {
      id, type: node.type as ProcessNode["type"], label: string(node.label, 300).trim(),
      ...optionalStrings(node, ["role", "description", "sla", "condition"], generated),
      ...(typeof node.required === "boolean" ? { required: node.required } : {}),
      position: { x: position.x, y: position.y },
    };
  });
  const edgeIds = new Set<string>();
  const edges: ProcessEdge[] = data.edges.map((raw) => {
    const edge = object(raw);
    const id = string(edge.id, 160).trim();
    const source = string(edge.source, 160).trim();
    const target = string(edge.target, 160).trim();
    if (edgeIds.has(id) || !ids.has(source) || !ids.has(target)) throw new Error("Invalid connection or duplicate connection ID");
    edgeIds.add(id);
    const meta = optionalStrings(edge, ["label", "condition"], generated);
    if ((!meta.label || !meta.label.trim()) && meta.condition?.trim()) {
      meta.label = meta.condition.trim();
    }
    return { id, source, target, ...meta };
  });
  // Deduplicate exact parallel edges with identical source, target, and label.
  const seenEdgeSignatures = new Set<string>();
  const uniqueEdges = edges.filter((edge) => {
    const sig = `${edge.source}->${edge.target}::${(edge.label || "").trim().toLowerCase()}`;
    if (seenEdgeSignatures.has(sig)) return false;
    seenEdgeSignatures.add(sig);
    return true;
  });
  if (generated && !allowEmpty && nodes.length === 0) throw new Error("AI returned an empty flowchart");
  return { nodes, edges: uniqueEdges };
}

export class SemanticValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(issues.join(" "));
    this.name = "SemanticValidationError";
  }
}

/**
 * Validates business flowchart connectivity, boundary nodes, and branch labeling.
 * When `scopedNodeIds` is provided (for incremental graphOps), only components
 * containing at least one touched node are checked, so untouched side-by-side charts
 * are never blocked by pre-existing manual edits.
 */
export function validateFlowchartSemantics(
  graph: ProcessData,
  scopedNodeIds?: Set<string>
): string[] {
  const issues: string[] = [];
  if (graph.nodes.length === 0) return issues;

  let activeNodes = graph.nodes;
  let activeEdges = graph.edges;
  if (scopedNodeIds && scopedNodeIds.size > 0) {
    const adj = new Map<string, string[]>();
    for (const node of graph.nodes) adj.set(node.id, []);
    for (const edge of graph.edges) {
      adj.get(edge.source)?.push(edge.target);
      adj.get(edge.target)?.push(edge.source);
    }
    const scopedComponentIds = new Set<string>();
    const queue: string[] = [];
    scopedNodeIds.forEach((id) => {
      if (adj.has(id) && !scopedComponentIds.has(id)) {
        scopedComponentIds.add(id);
        queue.push(id);
      }
    });
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nxt of adj.get(cur) || []) {
        if (!scopedComponentIds.has(nxt)) {
          scopedComponentIds.add(nxt);
          queue.push(nxt);
        }
      }
    }
    if (scopedComponentIds.size === 0) return issues;
    activeNodes = graph.nodes.filter((n) => scopedComponentIds.has(n.id));
    activeEdges = graph.edges.filter(
      (e) => scopedComponentIds.has(e.source) && scopedComponentIds.has(e.target)
    );
  }

  const nodesById = new Map(activeNodes.map((node) => [node.id, node]));
  const incoming = new Map<string, ProcessEdge[]>();
  const outgoing = new Map<string, ProcessEdge[]>();
  for (const node of activeNodes) {
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
  }

  for (const edge of activeEdges) {
    if (edge.source === edge.target) {
      const label = nodesById.get(edge.source)?.label || edge.source;
      issues.push(`Edge '${edge.id}' creates a self-loop on '${edge.source}' (${label}).`);
    }
    incoming.get(edge.target)?.push(edge);
    outgoing.get(edge.source)?.push(edge);
  }

  if (activeNodes.length >= 2) {
    const starts = activeNodes.filter((node) => node.type === "start");
    const ends = activeNodes.filter((node) => node.type === "end");

    if (starts.length === 0) {
      issues.push("Complete workflows must include at least one 'start' node.");
    }
    if (ends.length === 0) {
      issues.push("Complete workflows must include at least one 'end' node.");
    }

    for (const start of starts) {
      if ((incoming.get(start.id)?.length || 0) > 0) {
        issues.push(`Start node '${start.id}' (${start.label}) must not have incoming edges; route loops back to a task/review step.`);
      }
    }
    for (const end of ends) {
      if ((outgoing.get(end.id)?.length || 0) > 0) {
        issues.push(`End node '${end.id}' (${end.label}) must not have outgoing edges.`);
      }
    }

    if (starts.length > 0) {
      const visited = new Set<string>();
      const queue = starts.map((s) => s.id);
      for (const s of queue) visited.add(s);
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const edge of outgoing.get(current) || []) {
          if (!visited.has(edge.target)) {
            visited.add(edge.target);
            queue.push(edge.target);
          }
        }
      }
      for (const node of activeNodes) {
        if (!visited.has(node.id)) {
          issues.push(`Node '${node.id}' (${node.label}) is disconnected or unreachable from start.`);
        }
      }
    }

    for (const node of activeNodes) {
      if (node.type !== "end" && (outgoing.get(node.id)?.length || 0) === 0) {
        issues.push(`Non-end node '${node.id}' (${node.label}) is a dead end with no outgoing connection.`);
      }
    }
  }

  for (const node of activeNodes) {
    const out = outgoing.get(node.id) || [];
    if (node.type === "decision") {
      if (out.length < 2) {
        issues.push(`Decision node '${node.id}' (${node.label}) must have at least 2 outgoing branches (currently ${out.length}).`);
      }
      const labels = new Set<string>();
      for (const edge of out) {
        const lbl = (edge.label || edge.condition || "").trim();
        if (!lbl) {
          issues.push(`Outgoing edge '${edge.id}' from decision '${node.id}' (${node.label}) requires a branch label (e.g. 'Yes', 'No', 'Approved', 'Rejected').`);
        } else {
          const norm = lbl.toLowerCase();
          if (labels.has(norm)) {
            issues.push(`Decision node '${node.id}' (${node.label}) has duplicate branch label '${lbl}'.`);
          }
          labels.add(norm);
        }
      }
    } else if (node.type === "approval" && out.length >= 2) {
      const labels = new Set<string>();
      for (const edge of out) {
        const lbl = (edge.label || edge.condition || "").trim();
        if (!lbl) {
          issues.push(`Multi-branch approval '${node.id}' (${node.label}) edge '${edge.id}' requires a branch label (e.g. 'Approved', 'Rejected').`);
        } else {
          const norm = lbl.toLowerCase();
          if (labels.has(norm)) {
            issues.push(`Approval node '${node.id}' (${node.label}) has duplicate branch label '${lbl}'.`);
          }
          labels.add(norm);
        }
      }
    }
  }

  return issues;
}

function optionalStringArray(value: unknown, maxItems: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) throw new Error("Invalid patch ID list");
  return value.map((item) => string(item, 160).trim());
}

function applyOptionalPatchFields(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
  keys: string[]
) {
  for (const key of keys) {
    if (patch[key] === undefined) continue;
    if (patch[key] === null) {
      delete target[key];
      continue;
    }
    if (typeof patch[key] !== "string" || (patch[key] as string).length > 2000) {
      throw new Error("Invalid text field");
    }
    target[key] = patch[key];
  }
}

/**
 * Applies incremental AI patch operations deterministically onto an existing flowchart,
 * guaranteeing untouched IDs and metadata remain intact.
 */
export function applyGraphOps(currentProcess: ProcessData, rawOps: unknown, allowEmpty = false): ProcessData {
  if (!currentProcess || currentProcess.nodes.length === 0) {
    throw new Error("Cannot apply graphOps to an empty flowchart; return a full processUpdate instead.");
  }
  const ops = object(rawOps);
  const removeNodeIds = optionalStringArray(ops.removeNodeIds, MAX_GRAPH_NODES);
  const removeEdgeIds = optionalStringArray(ops.removeEdgeIds, MAX_GRAPH_EDGES);

  const nodeMap = new Map<string, ProcessNode>(
    currentProcess.nodes.map((node) => [node.id, { ...node, position: { ...node.position } }])
  );
  const edgeMap = new Map<string, ProcessEdge>(
    currentProcess.edges.map((edge) => [edge.id, { ...edge }])
  );

  const removedNodeSet = new Set<string>();
  for (const id of removeNodeIds) {
    if (!nodeMap.has(id)) throw new Error(`Cannot remove unknown node '${id}'`);
    nodeMap.delete(id);
    removedNodeSet.add(id);
  }
  // Automatically drop edges attached to deleted nodes.
  edgeMap.forEach((edge, edgeId) => {
    if (removedNodeSet.has(edge.source) || removedNodeSet.has(edge.target)) {
      edgeMap.delete(edgeId);
    }
  });
  for (const id of removeEdgeIds) {
    if (!edgeMap.has(id)) {
      // Allow referencing an edge that was already pruned because its endpoint node was removed.
      const original = currentProcess.edges.find((edge) => edge.id === id);
      if (!original || (!removedNodeSet.has(original.source) && !removedNodeSet.has(original.target))) {
        throw new Error(`Cannot remove unknown edge '${id}'`);
      }
      continue;
    }
    edgeMap.delete(id);
  }

  if (ops.updateNodes !== undefined && ops.updateNodes !== null) {
    if (!Array.isArray(ops.updateNodes) || ops.updateNodes.length > MAX_GRAPH_NODES) throw new Error("Invalid updateNodes list");
    for (const rawPatch of ops.updateNodes) {
      const patch = object(rawPatch);
      const id = string(patch.id, 160).trim();
      const existing = nodeMap.get(id);
      if (!existing) throw new Error(`Cannot update unknown node '${id}'`);
      const next: ProcessNode = { ...existing };
      if (patch.type !== undefined) {
        if (!["start", "task", "approval", "decision", "end"].includes(patch.type as string)) {
          throw new Error("Unsupported node type");
        }
        next.type = patch.type as ProcessNode["type"];
      }
      if (patch.label !== undefined) {
        next.label = string(patch.label, 300).trim();
      }
      if (patch.required !== undefined) {
        if (patch.required === null) delete next.required;
        else if (typeof patch.required === "boolean") next.required = patch.required;
        else throw new Error("Invalid required flag");
      }
      applyOptionalPatchFields(next as unknown as Record<string, unknown>, patch, ["role", "description", "sla", "condition"]);
      nodeMap.set(id, next);
    }
  }

  if (ops.addNodes !== undefined && ops.addNodes !== null) {
    if (!Array.isArray(ops.addNodes) || ops.addNodes.length > MAX_GRAPH_NODES) throw new Error("Invalid addNodes list");
    for (const rawNode of ops.addNodes) {
      const node = object(rawNode);
      const id = string(node.id, 160).trim();
      if (nodeMap.has(id)) throw new Error(`Duplicate node ID '${id}' in addNodes`);
      if (!["start", "task", "approval", "decision", "end"].includes(node.type as string)) {
        throw new Error("Unsupported node type");
      }
      if (node.required != null && typeof node.required !== "boolean") throw new Error("Invalid required flag");
      nodeMap.set(id, {
        id,
        type: node.type as ProcessNode["type"],
        label: string(node.label, 300).trim(),
        ...optionalStrings(node, ["role", "description", "sla", "condition"], true),
        ...(typeof node.required === "boolean" ? { required: node.required } : {}),
        position: { x: 0, y: 0 },
      });
    }
  }

  if (ops.upsertNodes !== undefined && ops.upsertNodes !== null) {
    if (!Array.isArray(ops.upsertNodes) || ops.upsertNodes.length > MAX_GRAPH_NODES) throw new Error("Invalid upsertNodes list");
    for (const rawNode of ops.upsertNodes) {
      const node = object(rawNode);
      const id = string(node.id, 160).trim();
      if (!["start", "task", "approval", "decision", "end"].includes(node.type as string)) {
        throw new Error("Unsupported node type");
      }
      if (node.required != null && typeof node.required !== "boolean") throw new Error("Invalid required flag");
      const existing = nodeMap.get(id);
      nodeMap.set(id, {
        id,
        type: node.type as ProcessNode["type"],
        label: string(node.label, 300).trim(),
        ...optionalStrings(node, ["role", "description", "sla", "condition"], true),
        ...(typeof node.required === "boolean" ? { required: node.required } : {}),
        position: existing ? { ...existing.position } : { x: 0, y: 0 },
      });
    }
  }

  if (ops.updateEdges !== undefined && ops.updateEdges !== null) {
    if (!Array.isArray(ops.updateEdges) || ops.updateEdges.length > MAX_GRAPH_EDGES) throw new Error("Invalid updateEdges list");
    for (const rawPatch of ops.updateEdges) {
      const patch = object(rawPatch);
      const id = string(patch.id, 160).trim();
      const existing = edgeMap.get(id);
      if (!existing) throw new Error(`Cannot update unknown edge '${id}'`);
      const next: ProcessEdge = { ...existing };
      if (patch.source !== undefined) next.source = string(patch.source, 160).trim();
      if (patch.target !== undefined) next.target = string(patch.target, 160).trim();
      applyOptionalPatchFields(next as unknown as Record<string, unknown>, patch, ["label", "condition"]);
      edgeMap.set(id, next);
    }
  }

  if (ops.addEdges !== undefined && ops.addEdges !== null) {
    if (!Array.isArray(ops.addEdges) || ops.addEdges.length > MAX_GRAPH_EDGES) throw new Error("Invalid addEdges list");
    for (const rawEdge of ops.addEdges) {
      const edge = object(rawEdge);
      const id = string(edge.id, 160).trim();
      if (edgeMap.has(id)) throw new Error(`Duplicate edge ID '${id}' in addEdges`);
      edgeMap.set(id, {
        id,
        source: string(edge.source, 160).trim(),
        target: string(edge.target, 160).trim(),
        ...optionalStrings(edge, ["label", "condition"], true),
      });
    }
  }

  if (ops.upsertEdges !== undefined && ops.upsertEdges !== null) {
    if (!Array.isArray(ops.upsertEdges) || ops.upsertEdges.length > MAX_GRAPH_EDGES) throw new Error("Invalid upsertEdges list");
    for (const rawEdge of ops.upsertEdges) {
      const edge = object(rawEdge);
      const id = string(edge.id, 160).trim();
      edgeMap.set(id, {
        id,
        source: string(edge.source, 160).trim(),
        target: string(edge.target, 160).trim(),
        ...optionalStrings(edge, ["label", "condition"], true),
      });
    }
  }

  return parseProcessData(
    {
      nodes: Array.from(nodeMap.values()),
      edges: Array.from(edgeMap.values()),
    },
    true,
    allowEmpty
  );
}

export function parseAIResponse(
  value: unknown,
  validateSemantics = false,
  currentProcess?: ProcessData,
  allowEmpty = false
): AIProcessResponse {
  const data = object(value);
  const result: AIProcessResponse = { responseMessage: string(data.responseMessage, 6000) };
  if (data.processUpdate != null && data.graphOps != null) {
    throw new Error("Provide either processUpdate or graphOps, not both.");
  }
  if (data.processUpdate != null) {
    const graph = parseProcessData(data.processUpdate, true, allowEmpty);
    if (validateSemantics) {
      const semanticIssues = validateFlowchartSemantics(graph);
      if (semanticIssues.length > 0) throw new SemanticValidationError(semanticIssues);
    }
    result.processUpdate = graph;
  } else if (data.graphOps != null) {
    if (!currentProcess) {
      throw new Error("Cannot apply graphOps without currentProcess.");
    }
    const merged = applyGraphOps(currentProcess, data.graphOps, allowEmpty);
    if (validateSemantics) {
      const opsObj = object(data.graphOps);
      const touchedIds = new Set<string>();
      for (const key of ["updateNodes", "addNodes", "upsertNodes"] as const) {
        if (Array.isArray(opsObj[key])) {
          for (const item of opsObj[key] as unknown[]) {
            if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
              touchedIds.add(((item as { id: string }).id).trim());
            }
          }
        }
      }
      for (const key of ["addEdges", "upsertEdges", "updateEdges"] as const) {
        if (Array.isArray(opsObj[key])) {
          for (const item of opsObj[key] as unknown[]) {
            if (item && typeof item === "object") {
              const e = item as { source?: unknown; target?: unknown };
              if (typeof e.source === "string") touchedIds.add(e.source.trim());
              if (typeof e.target === "string") touchedIds.add(e.target.trim());
            }
          }
        }
      }
      if (Array.isArray(opsObj.removeNodeIds)) {
        const removedSet = new Set(
          (opsObj.removeNodeIds as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.trim())
        );
        for (const edge of currentProcess.edges) {
          if (removedSet.has(edge.source) && !removedSet.has(edge.target)) touchedIds.add(edge.target);
          if (removedSet.has(edge.target) && !removedSet.has(edge.source)) touchedIds.add(edge.source);
        }
      }
      if (Array.isArray(opsObj.removeEdgeIds)) {
        const removedEdges = new Set(
          (opsObj.removeEdgeIds as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.trim())
        );
        for (const edge of currentProcess.edges) {
          if (removedEdges.has(edge.id)) {
            touchedIds.add(edge.source);
            touchedIds.add(edge.target);
          }
        }
      }
      const semanticIssues = validateFlowchartSemantics(merged, touchedIds);
      if (semanticIssues.length > 0) throw new SemanticValidationError(semanticIssues);
    }
    result.processUpdate = merged;
  }
  for (const key of ["suggestedChanges", "suggestedPrompts"] as const) {
    if (data[key] != null) {
      if (!Array.isArray(data[key]) || data[key].length > 12) throw new Error("Invalid suggestions");
      result[key] = data[key].map((item) => string(item, 500));
    }
  }
  return result;
}
