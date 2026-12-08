import dagre from "dagre";
import { ProcessNode, ProcessEdge } from "../ai/types";

export function estimateNodeDimensions(node: ProcessNode): { width: number; height: number } {
  const width = node.type === "decision" ? 240 : node.type === "start" || node.type === "end" ? 220 : 260;
  let height = node.type === "start" || node.type === "end" ? 72 : 96;
  const labelLines = Math.max(1, Math.ceil((node.label?.length || 12) / 26));
  height += (labelLines - 1) * 16;
  if (node.role) height += 20;
  if (node.condition) height += 28;
  else if (node.description) height += 26;
  return { width, height };
}

export function getConnectedComponents(
  nodes: ProcessNode[],
  edges: ProcessEdge[]
): { nodes: ProcessNode[]; edges: ProcessEdge[] }[] {
  if (nodes.length === 0) return [];
  const nodeIndex = new Map(nodes.map((n, idx) => [n.id, idx]));
  const adj = new Map<string, string[]>();
  for (const node of nodes) adj.set(node.id, []);
  for (const edge of edges) {
    if (adj.has(edge.source) && adj.has(edge.target)) {
      adj.get(edge.source)!.push(edge.target);
      adj.get(edge.target)!.push(edge.source);
    }
  }

  const visited = new Set<string>();
  const components: { nodes: ProcessNode[]; edges: ProcessEdge[] }[] = [];

  for (const node of nodes) {
    if (visited.has(node.id)) continue;
    const compIds = new Set<string>();
    const queue = [node.id];
    visited.add(node.id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      compIds.add(cur);
      for (const nxt of adj.get(cur) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    const compNodes = Array.from(compIds)
      .sort((a, b) => (nodeIndex.get(a) ?? 0) - (nodeIndex.get(b) ?? 0))
      .map((id) => nodes[nodeIndex.get(id)!]);
    const compEdges = edges.filter(
      (edge) => compIds.has(edge.source) && compIds.has(edge.target)
    );
    components.push({ nodes: compNodes, edges: compEdges });
  }

  return components;
}

export function layoutSingleComponent(
  nodes: ProcessNode[],
  edges: ProcessEdge[],
  direction: "TB" | "LR",
  spacing: { nodesep?: number; ranksep?: number } = {}
): ProcessNode[] {
  const dagreGraph = new dagre.graphlib.Graph({ multigraph: true });
  dagreGraph.setDefaultEdgeLabel(() => ({}));

  dagreGraph.setGraph({
    rankdir: direction,
    nodesep: spacing.nodesep ?? 85,
    ranksep: spacing.ranksep ?? 100,
    marginx: 40,
    marginy: 40,
  });

  const dimensions = new Map<string, { width: number; height: number }>();
  nodes.forEach((node) => {
    const dims = estimateNodeDimensions(node);
    dimensions.set(node.id, dims);
    dagreGraph.setNode(node.id, dims);
  });

  edges.forEach((edge) => {
    const labelText = (edge.label || edge.condition || "").trim();
    dagreGraph.setEdge(
      edge.source,
      edge.target,
      labelText
        ? {
            label: labelText,
            width: Math.min(180, Math.max(48, labelText.length * 7 + 16)),
            height: 24,
            labelpos: "c",
          }
        : {},
      edge.id
    );
  });

  dagre.layout(dagreGraph);

  return nodes.map((node) => {
    const nodeWithPosition = dagreGraph.node(node.id);
    const { width, height } = dimensions.get(node.id) || { width: 260, height: 110 };

    return {
      ...node,
      position: {
        x: Math.round(nodeWithPosition.x - width / 2),
        y: Math.round(nodeWithPosition.y - height / 2),
      },
    };
  });
}

export function getLayoutedElements(
  nodes: ProcessNode[],
  edges: ProcessEdge[],
  direction: "TB" | "LR" = "TB"
): { nodes: ProcessNode[]; edges: ProcessEdge[] } {
  const components = getConnectedComponents(nodes, edges);
  if (components.length <= 1) {
    return { nodes: layoutSingleComponent(nodes, edges, direction), edges };
  }

  const gap = 120;
  let cursorX = 40;
  let cursorY = 40;
  const positionedById = new Map<string, ProcessNode>();

  for (const comp of components) {
    const laidOut = layoutSingleComponent(comp.nodes, comp.edges, direction);
    const boxes = laidOut.map((node) => ({
      node,
      ...estimateNodeDimensions(node),
    }));
    const minX = Math.min(...boxes.map((b) => b.node.position.x));
    const minY = Math.min(...boxes.map((b) => b.node.position.y));
    const maxX = Math.max(...boxes.map((b) => b.node.position.x + b.width));
    const maxY = Math.max(...boxes.map((b) => b.node.position.y + b.height));

    const offsetX = (direction === "TB" ? cursorX : 40) - minX;
    const offsetY = (direction === "TB" ? 40 : cursorY) - minY;

    for (const item of laidOut) {
      positionedById.set(item.id, {
        ...item,
        position: {
          x: Math.round(item.position.x + offsetX),
          y: Math.round(item.position.y + offsetY),
        },
      });
    }

    if (direction === "TB") {
      cursorX += maxX - minX + gap;
    } else {
      cursorY += maxY - minY + gap;
    }
  }

  return {
    nodes: nodes.map((node) => positionedById.get(node.id) || node),
    edges,
  };
}
