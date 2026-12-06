"use client";

import React, { useMemo } from "react";
import type { ProcessEdge, ProcessNode } from "@/lib/ai/types";
import { estimateNodeDimensions, getLayoutedElements } from "@/lib/process/layout";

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

export function SopFlowDiagram({ nodes, edges }: SopFlowDiagramProps) {
  const layout = useMemo(() => {
    if (nodes.length === 0) {
      return { boxes: [], edges: [], width: 400, height: 180 };
    }

    const posKeys = new Set(
      nodes.map((n) => `${Math.round(n.position?.x || 0)}:${Math.round(n.position?.y || 0)}`)
    );
    const hasValidPositions =
      nodes.every(
        (n) =>
          n.position &&
          Number.isFinite(n.position.x) &&
          Number.isFinite(n.position.y)
      ) && posKeys.size === nodes.length;

    const positionedNodes = hasValidPositions
      ? nodes
      : getLayoutedElements(nodes, edges, "TB").nodes;

    const rawBoxes = positionedNodes.map((node) => {
      const dims = estimateNodeDimensions(node);
      return {
        node,
        x: node.position.x,
        y: node.position.y,
        width: dims.width,
        height: dims.height,
      };
    });

    const minX = Math.min(...rawBoxes.map((b) => b.x));
    const minY = Math.min(...rawBoxes.map((b) => b.y));
    const boxPosMap = new Map(rawBoxes.map((b) => [b.node.id, b]));
    const hasBackwardEdges = edges.some((edge) => {
      const s = boxPosMap.get(edge.source);
      const t = boxPosMap.get(edge.target);
      return s && t && t.y + t.height / 2 <= s.y + s.height / 2 + 8;
    });
    const padX = hasBackwardEdges ? 136 : 64;
    const padY = 32;

    const boxes = rawBoxes.map((b) => ({
      ...b,
      x: b.x - minX + padX,
      y: b.y - minY + padY,
    }));

    const boxMap = new Map(boxes.map((b) => [b.node.id, b]));
    const outgoingCount = new Map<string, number>();
    const outgoingIndex = new Map<string, number>();
    for (const edge of edges) {
      outgoingCount.set(edge.source, (outgoingCount.get(edge.source) || 0) + 1);
    }

    let loopCounter = 0;
    const renderedEdges = edges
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
          const offset = 36 + (lane % 4) * 22;
          const ctrlX = useLeft
            ? Math.min(startX, endX) - offset
            : Math.max(startX, endX) + offset;

          const path = `M ${startX} ${startY} C ${ctrlX} ${startY}, ${ctrlX} ${endY}, ${endX} ${endY}`;
          const labelX = 0.125 * startX + 0.375 * ctrlX + 0.375 * ctrlX + 0.125 * endX;
          const labelY = (startY + endY) / 2;
          return { edge, path, label, labelX, labelY, isBackward };
        }

        // Distribute multi-branch exits cleanly between bottom and side handles.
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

        const labelX = useRightExit || useLeftExit ? (startX + endX) / 2 : (startX + endX) / 2;
        const labelY = useRightExit || useLeftExit ? startY + (endY - startY) * 0.28 : (startY + endY) / 2;
        return { edge, path, label, labelX, labelY, isBackward };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const maxX = Math.max(...boxes.map((b) => b.x + b.width));
    const maxY = Math.max(...boxes.map((b) => b.y + b.height));

    return {
      boxes,
      edges: renderedEdges,
      width: Math.max(480, maxX + padX),
      height: Math.max(220, maxY + padY),
    };
  }, [nodes, edges]);

  if (nodes.length === 0) {
    return (
      <div className="text-xs text-slate-400 italic py-8">
        No steps mapped in this process yet.
      </div>
    );
  }

  return (
    <div
      className="relative mx-auto"
      style={{ width: layout.width, height: layout.height }}
    >
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="absolute inset-0 pointer-events-none"
      >
        <defs>
          <marker
            id="sop-flow-arrow"
            markerWidth="10"
            markerHeight="10"
            refX="8"
            refY="5"
            orient="auto"
          >
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#64748b" />
          </marker>
          <marker
            id="sop-loop-arrow"
            markerWidth="10"
            markerHeight="10"
            refX="8"
            refY="5"
            orient="auto"
          >
            <path d="M 0 1 L 8 5 L 0 9 z" fill="#7c3aed" />
          </marker>
        </defs>

        {layout.edges.map(({ edge, path, label, labelX, labelY, isBackward }) => {
          const pillW = label ? Math.min(180, Math.max(44, label.length * 6.4 + 16)) : 0;
          return (
            <g key={edge.id}>
              <path
                d={path}
                fill="none"
                stroke={isBackward ? "#7c3aed" : "#64748b"}
                strokeWidth={1.75}
                strokeDasharray={isBackward ? "5 3" : undefined}
                markerEnd={isBackward ? "url(#sop-loop-arrow)" : "url(#sop-flow-arrow)"}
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

      {layout.boxes.map(({ node, x, y, width, height }) => {
        const style = NODE_STYLES[node.type] || NODE_STYLES.task;
        return (
          <div
            key={node.id}
            style={{ left: x, top: y, width, minHeight: height }}
            className={`absolute px-3.5 py-2.5 rounded-xl border-2 shadow-subtle ${style.border} ${style.bg}`}
          >
            <div className="flex items-center justify-between gap-1.5 mb-1">
              <span
                style={{
                  backgroundColor: style.badgeBg,
                  borderColor: style.badgeBorder,
                  color: style.badgeText,
                }}
                className="inline-flex items-center px-1.5 py-0.5 rounded border text-[9px] font-bold uppercase tracking-wide"
              >
                {node.type}
              </span>
              {node.sla && (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-slate-200 bg-slate-100 text-[9px] font-mono font-semibold text-slate-600">
                  SLA: {node.sla}
                </span>
              )}
            </div>
            <div className="text-xs font-bold text-slate-900 leading-snug break-words">
              {node.label}
            </div>
            {node.role && (
              <div className="text-[10px] text-slate-500 mt-1 truncate">
                Role: {node.role}
              </div>
            )}
            {node.condition && (
              <div className="mt-1 px-1.5 py-0.5 rounded border border-purple-200 bg-purple-50 text-[9px] font-mono text-purple-700 truncate">
                Rule: {node.condition}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
