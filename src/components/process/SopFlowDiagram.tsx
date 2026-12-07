"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ProcessEdge, ProcessNode } from "@/lib/ai/types";
import {
  estimateNodeDimensions,
  getConnectedComponents,
  layoutSingleComponent,
} from "@/lib/process/layout";

interface SopFlowDiagramProps {
  nodes: ProcessNode[];
  edges: ProcessEdge[];
}

const NODE_STYLES: Record<
  ProcessNode["type"],
  { border: string; bg: string; badgeBg: string; badgeBorder: string; badgeText: string }
> = {
  start: {
    border: "border-emerald-400",
    bg: "bg-emerald-50/40",
    badgeBg: "#dcfce7",
    badgeBorder: "#bbf7d0",
    badgeText: "#15803d",
  },
  task: {
    border: "border-blue-200",
    bg: "bg-white",
    badgeBg: "#dbeafe",
    badgeBorder: "#bfdbfe",
    badgeText: "#1d4ed8",
  },
  approval: {
    border: "border-amber-400",
    bg: "bg-amber-50/40",
    badgeBg: "#fef3c7",
    badgeBorder: "#fde68a",
    badgeText: "#92400e",
  },
  decision: {
    border: "border-purple-400",
    bg: "bg-purple-50/40",
    badgeBg: "#f3e8ff",
    badgeBorder: "#e9d5ff",
    badgeText: "#6b21a8",
  },
  end: {
    border: "border-slate-700",
    bg: "bg-slate-50",
    badgeBg: "#f1f5f9",
    badgeBorder: "#cbd5e1",
    badgeText: "#334155",
  },
};

interface ComputedDiagram {
  title: string;
  stepCount: number;
  edgeCount: number;
  boxes: {
    node: ProcessNode;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
  edges: {
    edge: ProcessEdge;
    path: string;
    label: string;
    labelX: number;
    labelY: number;
    isBackward: boolean;
  }[];
  naturalWidth: number;
  naturalHeight: number;
  fitScale: number;
  renderWidth: number;
  renderHeight: number;
}

function computeComponentDiagram(
  compNodes: ProcessNode[],
  compEdges: ProcessEdge[],
  index: number,
  maxWidth: number
): ComputedDiagram {
  const posKeys = new Set(
    compNodes.map((n) => `${Math.round(n.position?.x || 0)}:${Math.round(n.position?.y || 0)}`)
  );
  const hasValidPositions =
    compNodes.every(
      (n) =>
        n.position &&
        Number.isFinite(n.position.x) &&
        Number.isFinite(n.position.y)
    ) && posKeys.size === compNodes.length;

  let positionedNodes = hasValidPositions
    ? compNodes
    : layoutSingleComponent(compNodes, compEdges, "TB", { nodesep: 56, ranksep: 80 });

  const measureBoxes = (items: ProcessNode[]) =>
    items.map((node) => {
      const dims = estimateNodeDimensions(node);
      return {
        node,
        x: node.position.x,
        y: node.position.y,
        width: dims.width,
        height: dims.height,
      };
    });

  let rawBoxes = measureBoxes(positionedNodes);
  let boxPosMap = new Map(rawBoxes.map((b) => [b.node.id, b]));
  const hasBackwardEdges = compEdges.some((edge) => {
    const s = boxPosMap.get(edge.source);
    const t = boxPosMap.get(edge.target);
    return s && t && t.y + t.height / 2 <= s.y + s.height / 2 + 8;
  });
  const padX = hasBackwardEdges ? 96 : 32;
  const padY = 24;

  const rawWidth = (boxes: typeof rawBoxes) =>
    Math.max(...boxes.map((b) => b.x + b.width)) - Math.min(...boxes.map((b) => b.x)) + padX * 2;

  // Reflow overly wide (e.g. Left-Right) single-flowchart layouts into compact Top-Down so
  // the diagram fits cleanly inside the page without excessive downscaling.
  if (hasValidPositions && maxWidth > 0 && rawWidth(rawBoxes) > maxWidth) {
    const compact = layoutSingleComponent(compNodes, compEdges, "TB", {
      nodesep: 48,
      ranksep: 76,
    });
    const compactBoxes = measureBoxes(compact);
    if (rawWidth(compactBoxes) < rawWidth(rawBoxes)) {
      positionedNodes = compact;
      rawBoxes = compactBoxes;
      boxPosMap = new Map(rawBoxes.map((b) => [b.node.id, b]));
    }
  }

  const minX = Math.min(...rawBoxes.map((b) => b.x));
  const minY = Math.min(...rawBoxes.map((b) => b.y));
  const boxes = rawBoxes.map((b) => ({
    ...b,
    x: b.x - minX + padX,
    y: b.y - minY + padY,
  }));

  const boxMap = new Map(boxes.map((b) => [b.node.id, b]));
  const outgoingCount = new Map<string, number>();
  const outgoingIndex = new Map<string, number>();
  for (const edge of compEdges) {
    outgoingCount.set(edge.source, (outgoingCount.get(edge.source) || 0) + 1);
  }

  let loopCounter = 0;
  const renderedEdges = compEdges
    .map((edge) => {
      const src = boxMap.get(edge.source);
      const tgt = boxMap.get(edge.target);
      if (!src || !tgt) return null;

      const outTotal = outgoingCount.get(edge.source) || 1;
      const outIdx = outgoingIndex.get(edge.source) || 0;
      outgoingIndex.set(edge.source, outIdx + 1);

      const isBackward = tgt.y + tgt.height / 2 <= src.y + src.height / 2 + 8;
      const label = (edge.label || edge.condition || "").trim();

      if (isBackward) {
        const lane = loopCounter++;
        const useLeft = tgt.x <= src.x;
        const startX = useLeft ? src.x : src.x + src.width;
        const startY = src.y + src.height * 0.5;
        const endX = useLeft ? tgt.x : tgt.x + tgt.width;
        const endY = tgt.y + tgt.height * 0.5;
        const offset = 36 + (lane % 4) * 18;
        const ctrlX = useLeft
          ? Math.min(startX, endX) - offset
          : Math.max(startX, endX) + offset;

        const path = `M ${startX} ${startY} C ${ctrlX} ${startY}, ${ctrlX} ${endY}, ${endX} ${endY}`;
        const labelX = 0.125 * startX + 0.375 * ctrlX + 0.375 * ctrlX + 0.125 * endX;
        const labelY = (startY + endY) / 2;
        return { edge, path, label, labelX, labelY, isBackward };
      }

      const useRightExit = outTotal >= 2 && outIdx >= 1 && tgt.x > src.x + 20;
      const useLeftExit = outTotal >= 2 && outIdx >= 1 && tgt.x < src.x - 20;
      const startX = useRightExit
        ? src.x + src.width
        : useLeftExit
          ? src.x
          : src.x + src.width / 2;
      const startY =
        useRightExit || useLeftExit ? src.y + src.height * 0.5 : src.y + src.height;
      const endX = tgt.x + tgt.width / 2;
      const endY = tgt.y;

      const midY = startY + Math.max(20, (endY - startY) * 0.5);
      const path =
        useRightExit || useLeftExit
          ? `M ${startX} ${startY} C ${endX} ${startY}, ${endX} ${startY + (endY - startY) * 0.5}, ${endX} ${endY}`
          : `M ${startX} ${startY} C ${startX} ${midY}, ${endX} ${midY}, ${endX} ${endY}`;

      const labelX = (startX + endX) / 2;
      const labelY = useRightExit || useLeftExit ? startY + (endY - startY) * 0.28 : (startY + endY) / 2;
      return { edge, path, label, labelX, labelY, isBackward };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const maxX = Math.max(...boxes.map((b) => b.x + b.width));
  const maxY = Math.max(...boxes.map((b) => b.y + b.height));
  const naturalWidth = Math.max(320, maxX + padX);
  const naturalHeight = Math.max(180, maxY + padY + 12);
  const fitScale = maxWidth > 0 && naturalWidth > maxWidth ? maxWidth / naturalWidth : 1;

  const startNode = compNodes.find((n) => n.type === "start");
  const title = startNode?.label ? `Flowchart ${index + 1}: ${startNode.label}` : `Flowchart ${index + 1}`;

  return {
    title,
    stepCount: compNodes.length,
    edgeCount: compEdges.length,
    boxes,
    edges: renderedEdges,
    naturalWidth,
    naturalHeight,
    fitScale,
    renderWidth: Math.floor(naturalWidth * fitScale),
    renderHeight: Math.ceil(naturalHeight * fitScale),
  };
}

export function SopFlowDiagram({ nodes, edges }: SopFlowDiagramProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(820);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const diagrams = useMemo(() => {
    if (nodes.length === 0) return [];
    const components = getConnectedComponents(nodes, edges);
    const maxWidth = components.length > 1 ? Math.max(240, containerWidth - 24) : containerWidth;
    return components.map((comp, index) =>
      computeComponentDiagram(comp.nodes, comp.edges, index, maxWidth)
    );
  }, [nodes, edges, containerWidth]);

  if (nodes.length === 0) {
    return (
      <div className="text-xs text-slate-400 italic py-8 text-center">
        No steps mapped in this process yet.
      </div>
    );
  }

  const multiple = diagrams.length > 1;

  return (
    <div ref={containerRef} className="w-full space-y-6">
      {diagrams.map((diagram, diagramIndex) => {
        const s = diagram.fitScale;
        const padX = Math.max(6, Math.round(14 * s));
        const padY = Math.max(5, Math.round(10 * s));
        const badgeFont = Math.max(7, Number((9 * s).toFixed(1)));
        const labelFont = Math.max(9, Number((12 * s).toFixed(1)));
        const metaFont = Math.max(8, Number((10 * s).toFixed(1)));
        const ruleFont = Math.max(7.5, Number((9 * s).toFixed(1)));

        return (
          <div
            key={diagramIndex}
            className={
              multiple
                ? "rounded-xl border border-slate-200/80 bg-white/70 p-3 space-y-2"
                : ""
            }
          >
            {multiple && (
              <div className="flex items-center justify-between border-b border-slate-200/70 pb-2 px-1">
                <span className="text-[11px] font-bold text-slate-700 truncate">
                  {diagram.title}
                </span>
                <span className="text-[10px] font-medium text-slate-500 shrink-0 ml-2">
                  {diagram.stepCount} Steps • {diagram.edgeCount} Transitions
                </span>
              </div>
            )}

            <div
              className="relative mx-auto overflow-hidden"
              style={{ width: diagram.renderWidth, height: diagram.renderHeight }}
            >
              <svg
                width={diagram.renderWidth}
                height={diagram.renderHeight}
                viewBox={`0 0 ${diagram.naturalWidth} ${diagram.naturalHeight}`}
                className="absolute inset-0 pointer-events-none"
              >
                <defs>
                  <marker
                    id={`sop-flow-arrow-${diagramIndex}`}
                    markerWidth="10"
                    markerHeight="10"
                    refX="8"
                    refY="5"
                    orient="auto"
                  >
                    <path d="M 0 1 L 8 5 L 0 9 z" fill="#64748b" />
                  </marker>
                  <marker
                    id={`sop-loop-arrow-${diagramIndex}`}
                    markerWidth="10"
                    markerHeight="10"
                    refX="8"
                    refY="5"
                    orient="auto"
                  >
                    <path d="M 0 1 L 8 5 L 0 9 z" fill="#7c3aed" />
                  </marker>
                </defs>

                {diagram.edges.map(({ edge, path, label, labelX, labelY, isBackward }) => {
                  const pillW = label ? Math.min(180, Math.max(44, label.length * 6.4 + 16)) : 0;
                  return (
                    <g key={edge.id}>
                      <path
                        d={path}
                        fill="none"
                        stroke={isBackward ? "#7c3aed" : "#64748b"}
                        strokeWidth={1.75}
                        strokeDasharray={isBackward ? "5 3" : undefined}
                        markerEnd={
                          isBackward
                            ? `url(#sop-loop-arrow-${diagramIndex})`
                            : `url(#sop-flow-arrow-${diagramIndex})`
                        }
                      />
                      {label && (
                        <g transform={`translate(${labelX}, ${labelY})`}>
                          <rect
                            x={-pillW / 2}
                            y={-10}
                            width={pillW}
                            height={20}
                            rx={10}
                            fill="#ffffff"
                            stroke={isBackward ? "#c4b5fd" : "#cbd5e1"}
                            strokeWidth={1}
                          />
                          <text
                            x={0}
                            y={1}
                            textAnchor="middle"
                            dominantBaseline="central"
                            fontSize={10}
                            fontWeight={600}
                            fill={isBackward ? "#6d28d9" : "#334155"}
                            fontFamily='-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'
                          >
                            {label.length > 26 ? `${label.slice(0, 24)}…` : label}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>

              {diagram.boxes.map(({ node, x, y, width, height }) => {
                const style = NODE_STYLES[node.type] || NODE_STYLES.task;
                return (
                  <div
                    key={node.id}
                    style={{
                      left: x * s,
                      top: y * s,
                      width: width * s,
                      minHeight: height * s,
                      padding: `${padY}px ${padX}px`,
                    }}
                    className={`absolute rounded-xl border-2 shadow-subtle ${style.border} ${style.bg}`}
                  >
                    <div className="flex items-center justify-between gap-1 mb-0.5">
                      <span
                        style={{
                          backgroundColor: style.badgeBg,
                          borderColor: style.badgeBorder,
                          color: style.badgeText,
                          fontSize: badgeFont,
                        }}
                        className="inline-flex items-center px-1.5 py-0.5 rounded border font-bold uppercase tracking-wide leading-none"
                      >
                        {node.type}
                      </span>
                      {node.sla && (
                        <span
                          style={{ fontSize: badgeFont }}
                          className="inline-flex items-center px-1.5 py-0.5 rounded border border-slate-200 bg-slate-100 font-mono font-semibold text-slate-600 leading-none"
                        >
                          SLA: {node.sla}
                        </span>
                      )}
                    </div>
                    <div
                      style={{ fontSize: labelFont }}
                      className="font-bold text-slate-900 leading-snug break-words"
                    >
                      {node.label}
                    </div>
                    {node.role && (
                      <div
                        style={{ fontSize: metaFont }}
                        className="text-slate-500 mt-0.5 truncate"
                      >
                        Role: {node.role}
                      </div>
                    )}
                    {node.condition && (
                      <div
                        style={{ fontSize: ruleFont }}
                        className="mt-1 px-1.5 py-0.5 rounded border border-purple-200 bg-purple-50 font-mono text-purple-700 truncate"
                      >
                        Rule: {node.condition}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
