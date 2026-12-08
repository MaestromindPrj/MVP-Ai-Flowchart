"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ProcessEdge, ProcessNode } from "@/lib/ai/types";
import {
  buildSopComponentDiagrams,
  type SopNodeBox,
} from "@/lib/process/sop-diagram-layout";

interface SopFlowDiagramProps {
  nodes: ProcessNode[];
  edges: ProcessEdge[];
}

const FONT_FAMILY = '"Segoe UI", Arial, Helvetica, sans-serif';

function renderSvgLines(
  lines: string[],
  x: number,
  centerY: number,
  lineHeight: number,
  fontSize: number,
  fontWeight: number,
  fill: string
) {
  if (lines.length === 0) return null;
  const blockSpan = (lines.length - 1) * lineHeight;
  const firstBaselineY = Math.round(centerY - blockSpan / 2 + fontSize * 0.36);

  return (
    <text
      x={x}
      y={firstBaselineY}
      textAnchor="middle"
      fontSize={fontSize}
      fontWeight={fontWeight}
      fill={fill}
      fontFamily={FONT_FAMILY}
    >
      {lines.map((line, i) => (
        <tspan key={i} x={x} y={firstBaselineY + i * lineHeight}>
          {line}
        </tspan>
      ))}
    </text>
  );
}

function renderNodeShape(box: SopNodeBox) {
  const { node, x, y, width, height, cx, cy, titleLines, subtitleLines } = box;

  if (node.type === "start" || node.type === "end") {
    const rx = height / 2;
    return (
      <g key={node.id}>
        <rect
          x={x}
          y={y}
          width={width}
          height={height}
          rx={rx}
          ry={rx}
          fill="#EDEDEA"
          stroke="#9A9A92"
          strokeWidth={1.3}
        />
        {renderSvgLines(titleLines, cx, cy, 17, 12.5, 600, "#2B2B27")}
      </g>
    );
  }

  if (node.type === "decision") {
    const points = `${cx},${y} ${x + width},${cy} ${cx},${y + height} ${x},${cy}`;
    return (
      <g key={node.id}>
        <polygon
          points={points}
          fill="#F5E9D8"
          stroke="#B9976E"
          strokeWidth={1.3}
          strokeLinejoin="round"
        />
        {renderSvgLines(titleLines, cx, cy, 17, 12, 600, "#5D3A1A")}
      </g>
    );
  }

  // Task and approval nodes share the crisp lavender rounded-rectangle reference style.
  const titleBlockH = titleLines.length * 17;
  const subBlockH = subtitleLines.length ? subtitleLines.length * 15 + 4 : 0;
  const combinedH = titleBlockH + subBlockH;
  const titleCenterY = cy - combinedH / 2 + titleBlockH / 2;
  const subCenterY = cy + combinedH / 2 - subBlockH / 2 + 2;

  return (
    <g key={node.id}>
      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        rx={9}
        ry={9}
        fill="#E8E8FC"
        stroke="#8C8AE6"
        strokeWidth={1.3}
      />
      {renderSvgLines(titleLines, cx, titleCenterY, 17, 12.5, 600, "#2B2A7B")}
      {renderSvgLines(subtitleLines, cx, subCenterY, 15, 10.5, 500, "#4A48A3")}
    </g>
  );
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

  const diagrams = useMemo(
    () => buildSopComponentDiagrams(nodes, edges),
    [nodes, edges]
  );

  if (nodes.length === 0) {
    return (
      <div className="text-xs text-slate-400 italic py-8 text-center">
        No steps mapped in this process yet.
      </div>
    );
  }

  const multiple = diagrams.length > 1;
  const maxAvailableWidth = multiple ? Math.max(240, containerWidth - 32) : containerWidth;

  return (
    <div ref={containerRef} className="w-full space-y-6">
      {diagrams.map((diagram, diagramIndex) => {
        const renderWidth = Math.min(diagram.width, maxAvailableWidth);
        const renderHeight = Math.ceil(diagram.height * (renderWidth / diagram.width));
        return (
          <div
            key={diagramIndex}
            data-pdf-block="flowchart"
            className={
              multiple
                ? "rounded-xl border border-slate-200/80 bg-white p-4 space-y-3 print:break-inside-avoid"
                : "w-full print:break-inside-avoid"
            }
          >
            {multiple && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/70 pb-2">
                <span className="text-[11px] font-bold text-slate-700 break-words">
                  {diagram.title}
                </span>
                <span className="text-[10px] font-medium text-slate-500 shrink-0">
                  {diagram.stepCount} Steps • {diagram.edgeCount} Transitions
                </span>
              </div>
            )}

            <div className="w-full flex justify-center">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width={renderWidth}
                height={renderHeight}
                viewBox={`0 0 ${diagram.width} ${diagram.height}`}
                className="block max-w-full"
                role="img"
                aria-label={diagram.title}
              >
              <defs>
                <marker
                  id={`sop-chevron-${diagramIndex}`}
                  markerWidth="9"
                  markerHeight="9"
                  refX="7"
                  refY="4.5"
                  orient="auto"
                >
                  <path
                    d="M 1.5 1.5 L 7 4.5 L 1.5 7.5"
                    fill="none"
                    stroke="#8A8A82"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </marker>
                <marker
                  id={`sop-loop-chevron-${diagramIndex}`}
                  markerWidth="9"
                  markerHeight="9"
                  refX="7"
                  refY="4.5"
                  orient="auto"
                >
                  <path
                    d="M 1.5 1.5 L 7 4.5 L 1.5 7.5"
                    fill="none"
                    stroke="#7C6E63"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </marker>
              </defs>

              {diagram.edges.map(({ edge, path, label, labelX, labelY, textAnchor, isBackward }) => {
                const displayLabel = label.length > 32 ? `${label.slice(0, 30)}…` : label;
                const pillWidth = displayLabel
                  ? Math.max(26, Math.ceil(displayLabel.length * 6.4 + 12))
                  : 0;
                const pillHeight = 18;
                const pillX =
                  textAnchor === "start"
                    ? labelX - 4
                    : textAnchor === "end"
                      ? labelX - pillWidth + 4
                      : Math.round(labelX - pillWidth / 2);
                const pillY = Math.round(labelY - pillHeight / 2);

                return (
                  <g key={edge.id}>
                    <path
                      d={path}
                      fill="none"
                      stroke={isBackward ? "#7C6E63" : "#8A8A82"}
                      strokeWidth={1.45}
                      strokeDasharray={isBackward ? "5 3" : undefined}
                      strokeLinejoin="round"
                      markerEnd={
                        isBackward
                          ? `url(#sop-loop-chevron-${diagramIndex})`
                          : `url(#sop-chevron-${diagramIndex})`
                      }
                    />
                    {displayLabel && (
                      <g>
                        <rect
                          x={pillX}
                          y={pillY}
                          width={pillWidth}
                          height={pillHeight}
                          rx={4}
                          fill={multiple ? "#ffffff" : "#f8fafc"}
                          fillOpacity={0.94}
                        />
                        <text
                          x={labelX}
                          y={Math.round(labelY + 4)}
                          textAnchor={textAnchor}
                          fontSize={11}
                          fontWeight={500}
                          fill={isBackward ? "#6B5849" : "#475569"}
                          fontFamily={FONT_FAMILY}
                        >
                          {displayLabel}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {diagram.boxes.map((box) => renderNodeShape(box))}
              </svg>
            </div>
          </div>
        );
      })}
    </div>
  );
}
