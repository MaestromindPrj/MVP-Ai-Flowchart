import dagre from "dagre";
import type { ProcessEdge, ProcessNode } from "../ai/types";
import { getConnectedComponents } from "./layout";

export interface SopNodeBox {
  node: ProcessNode;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  titleLines: string[];
  subtitleLines: string[];
}

export interface SopEdgePath {
  edge: ProcessEdge;
  path: string;
  label: string;
  labelX: number;
  labelY: number;
  textAnchor: "start" | "middle" | "end";
  isBackward: boolean;
}

export interface SopComponentDiagram {
  title: string;
  stepCount: number;
  edgeCount: number;
  width: number;
  height: number;
  boxes: SopNodeBox[];
  edges: SopEdgePath[];
}

export function wrapSvgText(text: string, maxChars: number, maxLines: number): string[] {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (!cleaned) return [];
  const words = cleaned.split(" ");
  const lines: string[] = [];
  let current = "";

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      if (lines.length >= maxLines) {
        const last = lines[lines.length - 1];
        lines[lines.length - 1] =
          last.length >= maxChars ? `${last.slice(0, maxChars - 1)}…` : `${last}…`;
        return lines;
      }
      current = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
    } else {
      lines.push(word.slice(0, maxChars - 1) + "…");
      if (lines.length >= maxLines) return lines;
      current = "";
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

function evenPx(value: number): number {
  return Math.ceil(value / 2) * 2;
}

function measureSopNode(node: ProcessNode): Omit<SopNodeBox, "x" | "y" | "cx" | "cy"> {
  if (node.type === "start" || node.type === "end") {
    const titleLines = wrapSvgText(node.label || (node.type === "start" ? "Start" : "End"), 26, 3);
    const maxLen = Math.max(10, ...titleLines.map((l) => l.length));
    const height = evenPx(Math.max(46, 26 + titleLines.length * 17));
    const horizontalPadding = Math.max(52, Math.ceil(height * 0.85));
    const width = evenPx(Math.max(204, Math.min(324, maxLen * 7.8 + horizontalPadding)));
    return { node, width, height, titleLines, subtitleLines: [] };
  }

  if (node.type === "decision") {
    const rawTitle = node.label?.trim() || node.condition?.trim() || "Decision?";
    const titleLines = wrapSvgText(rawTitle, 20, 3);
    const maxLen = Math.max(8, ...titleLines.map((l) => l.length));
    const textBlockWidth = maxLen * 7.9 + 24;
    const textBlockHeight = titleLines.length * 17;
    const height = evenPx(Math.max(76, textBlockHeight + 48));
    // Guarantee the inscribed diamond width at +/- textBlockHeight/2 fits all text lines.
    const innerRatio = Math.max(0.42, 1 - textBlockHeight / height);
    const requiredWidth = textBlockWidth / innerRatio + 20;
    const width = evenPx(Math.max(232, Math.min(360, requiredWidth)));
    return { node, width, height, titleLines, subtitleLines: [] };
  }

  // Task or approval card.
  const titleLines = wrapSvgText(node.label || "Step", 28, 3);
  const subtitleSource =
    node.description?.trim() ||
    [node.role?.trim(), node.sla?.trim() ? `SLA: ${node.sla.trim()}` : ""]
      .filter(Boolean)
      .join(" · ");
  const subtitleLines = subtitleSource ? wrapSvgText(subtitleSource, 34, 3) : [];
  const maxTitleLen = Math.max(10, ...titleLines.map((l) => l.length));
  const maxSubLen = subtitleLines.length ? Math.max(...subtitleLines.map((l) => l.length)) : 0;
  const width = evenPx(
    Math.max(224, Math.min(312, Math.max(maxTitleLen * 7.9, maxSubLen * 6.5) + 44))
  );
  const height = evenPx(
    Math.max(
      58,
      26 + titleLines.length * 17 + (subtitleLines.length ? subtitleLines.length * 15 + 6 : 0)
    )
  );
  return { node, width, height, titleLines, subtitleLines };
}

function trySpineAndBranchLayout(
  compNodes: ProcessNode[],
  compEdges: ProcessEdge[],
  metrics: Map<string, Omit<SopNodeBox, "x" | "y" | "cx" | "cy">>
): Map<string, { x: number; y: number }> | null {
  if (compNodes.length === 0) return new Map();

  const inCount = new Map<string, number>();
  const outEdges = new Map<string, ProcessEdge[]>();
  for (const n of compNodes) {
    inCount.set(n.id, 0);
    outEdges.set(n.id, []);
  }
  for (const e of compEdges) {
    inCount.set(e.target, (inCount.get(e.target) || 0) + 1);
    outEdges.get(e.source)?.push(e);
  }

  const root =
    compNodes.find((n) => n.type === "start") ||
    compNodes.find((n) => (inCount.get(n.id) || 0) === 0) ||
    compNodes[0];

  const placed = new Map<string, { col: number; x: number; y: number }>();
  const maxCardWidth = Math.max(...Array.from(metrics.values()).map((m) => m.width));
  const maxBranchLabelWidth = Math.max(
    0,
    ...compEdges.map((e) => {
      const len = (e.label || e.condition || "").trim().length;
      return len > 0 ? Math.min(190, len * 6.8 + 16) : 0;
    })
  );
  const horizontalGap = Math.max(88, maxBranchLabelWidth + 32);
  const spineCenterX = Math.round(maxCardWidth / 2 + 40);
  const sideCenterX = spineCenterX + maxCardWidth + horizontalGap;
  const gapY = 38;

  const canReachWithout = (startId: string, targetId: string, blockedId: string): boolean => {
    if (startId === targetId) return true;
    const seen = new Set<string>([blockedId]);
    const queue = [startId];
    seen.add(startId);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const edge of outEdges.get(cur) || []) {
        if (edge.target === targetId) return true;
        if (!seen.has(edge.target) && !placed.has(edge.target)) {
          seen.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
    return false;
  };

  const collectForwardReachable = (startId: string): Set<string> => {
    const seen = new Set<string>([startId]);
    const queue = [startId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const edge of outEdges.get(cur) || []) {
        if (!placed.has(edge.target) && !seen.has(edge.target)) {
          seen.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
    return seen;
  };

  let spineY = 24;
  let maxRightBottom = 0;
  const mergeMinY = new Map<string, number>();
  let currentId: string | undefined = root.id;

  const positiveRe = /^(no|complete|valid|approved|pass|available|paid|normal|standard|accept|proceed|continue|within|skip|yes\b)/i;
  const sidePreferredRe = /^(yes|high|exceed|over|exception|fail|reject|incomplete|unavailable|defective|discrepanc|insufficient|refund|backorder|escalat)/i;

  while (currentId && !placed.has(currentId)) {
    const requiredMergeY = mergeMinY.get(currentId) || 0;
    spineY = Math.max(spineY, requiredMergeY);

    const curMetrics = metrics.get(currentId)!;
    const curX = Math.round(spineCenterX - curMetrics.width / 2);
    const curY = Math.round(spineY);
    placed.set(currentId, { col: 0, x: curX, y: curY });

    const forwardEdges: ProcessEdge[] = (outEdges.get(currentId) || []).filter(
      (e) => !placed.has(e.target)
    );
    if (forwardEdges.length === 0) break;

    if (forwardEdges.length === 1) {
      spineY = curY + curMetrics.height + gapY;
      currentId = forwardEdges[0].target;
      continue;
    }

    if (forwardEdges.length > 2) {
      return null;
    }

    const [e1, e2] = forwardEdges;
    let spineEdge = e1;
    let sideEdge = e2;

    const e1ReachesE2 = canReachWithout(e1.target, e2.target, e2.target);
    const e2ReachesE1 = canReachWithout(e2.target, e1.target, e1.target);

    if (e1ReachesE2 && !e2ReachesE1) {
      spineEdge = e2;
      sideEdge = e1;
    } else if (e2ReachesE1 && !e1ReachesE2) {
      spineEdge = e1;
      sideEdge = e2;
    } else {
      const l1 = (e1.label || e1.condition || "").trim();
      const l2 = (e2.label || e2.condition || "").trim();
      if (sidePreferredRe.test(l1) && !sidePreferredRe.test(l2)) {
        spineEdge = e2;
        sideEdge = e1;
      } else if (!sidePreferredRe.test(l1) && sidePreferredRe.test(l2)) {
        spineEdge = e1;
        sideEdge = e2;
      } else if (positiveRe.test(l2) && !positiveRe.test(l1)) {
        spineEdge = e2;
        sideEdge = e1;
      }
    }

    const spineReachable = collectForwardReachable(spineEdge.target);
    const curCy = curY + curMetrics.height / 2;
    let sideCursorId: string | undefined = sideEdge.target;
    let sideY = Math.max(
      maxRightBottom > 0 ? maxRightBottom + gapY : 0,
      Math.round(curCy - metrics.get(sideEdge.target)!.height / 2)
    );
    let mergeTargetId: string | undefined;

    while (sideCursorId && !placed.has(sideCursorId) && !spineReachable.has(sideCursorId)) {
      const sm = metrics.get(sideCursorId)!;
      const sx = Math.round(sideCenterX - sm.width / 2);
      const sy = Math.round(sideY);
      placed.set(sideCursorId, { col: 1, x: sx, y: sy });
      maxRightBottom = Math.max(maxRightBottom, sy + sm.height);

      const sideFwd: ProcessEdge[] = (outEdges.get(sideCursorId) || []).filter(
        (e) => !placed.has(e.target) || e.target === spineEdge.target
      );
      if (sideFwd.length > 1) return null;
      if (sideFwd.length === 0) break;

      const nextTarget = sideFwd[0].target;
      if (nextTarget === spineEdge.target || spineReachable.has(nextTarget)) {
        mergeTargetId = nextTarget;
        break;
      }
      if (placed.has(nextTarget)) break;
      sideY = sy + sm.height + gapY;
      sideCursorId = nextTarget;
    }

    if (mergeTargetId) {
      mergeMinY.set(mergeTargetId, Math.max(mergeMinY.get(mergeTargetId) || 0, maxRightBottom + 46));
    }

    const mergesImmediately = mergeTargetId === spineEdge.target;
    const minSpineAfterDecision = curY + curMetrics.height + (mergesImmediately ? 64 : 50);
    spineY = mergesImmediately
      ? Math.max(minSpineAfterDecision, maxRightBottom + 46)
      : minSpineAfterDecision;
    currentId = spineEdge.target;
  }

  if (placed.size !== compNodes.length) return null;

  return new Map(
    Array.from(placed.entries()).map(([id, pos]) => [id, { x: pos.x, y: pos.y }])
  );
}

interface DagreRouteData {
  positions: Map<string, { x: number; y: number }>;
  edgePoints: Map<string, { x: number; y: number }[]>;
}

function layoutDagreFallback(
  compNodes: ProcessNode[],
  compEdges: ProcessEdge[],
  metrics: Map<string, Omit<SopNodeBox, "x" | "y" | "cx" | "cy">>
): DagreRouteData {
  const dagreGraph = new dagre.graphlib.Graph({ multigraph: true });
  dagreGraph.setDefaultEdgeLabel(() => ({}));
  dagreGraph.setGraph({
    rankdir: "TB",
    nodesep: 96,
    ranksep: 82,
    marginx: 40,
    marginy: 40,
  });

  for (const node of compNodes) {
    const m = metrics.get(node.id)!;
    dagreGraph.setNode(node.id, { width: m.width, height: m.height });
  }

  for (const edge of compEdges) {
    const labelText = (edge.label || edge.condition || "").trim();
    dagreGraph.setEdge(
      edge.source,
      edge.target,
      labelText
        ? {
            label: labelText,
            width: Math.min(200, Math.max(56, labelText.length * 7.2 + 24)),
            height: 24,
            labelpos: "c",
          }
        : {},
      edge.id
    );
  }

  dagre.layout(dagreGraph);

  const positions = new Map<string, { x: number; y: number }>();
  for (const node of compNodes) {
    const m = metrics.get(node.id)!;
    const pos = dagreGraph.node(node.id);
    positions.set(node.id, {
      x: Math.round(pos.x - m.width / 2),
      y: Math.round(pos.y - m.height / 2),
    });
  }

  const edgePoints = new Map<string, { x: number; y: number }[]>();
  for (const edge of compEdges) {
    const edgeData = dagreGraph.edge(edge.source, edge.target, edge.id) as
      | { points?: { x: number; y: number }[] }
      | undefined;
    if (edgeData?.points?.length) {
      edgePoints.set(
        edge.id,
        edgeData.points.map((pt) => ({ x: Math.round(pt.x), y: Math.round(pt.y) }))
      );
    }
  }

  return { positions, edgePoints };
}

function snapEndpointToPort(
  box: SopNodeBox,
  neighbor: { x: number; y: number }
): { x: number; y: number } {
  const dx = neighbor.x - box.cx;
  const dy = neighbor.y - box.cy;
  const normX = dx / Math.max(1, box.width / 2);
  const normY = dy / Math.max(1, box.height / 2);

  if (Math.abs(normX) > Math.abs(normY)) {
    return dx >= 0 ? { x: box.x + box.width, y: box.cy } : { x: box.x, y: box.cy };
  }
  return dy >= 0 ? { x: box.cx, y: box.y + box.height } : { x: box.cx, y: box.y };
}

function buildDagreEdgePath(
  edge: ProcessEdge,
  src: SopNodeBox,
  tgt: SopNodeBox,
  rawPoints: { x: number; y: number }[],
  offsetX: number,
  offsetY: number,
  label: string
): SopEdgePath {
  const shifted = rawPoints.map((pt) => ({
    x: Math.round(pt.x + offsetX),
    y: Math.round(pt.y + offsetY),
  }));
  const startPort = snapEndpointToPort(src, shifted[1] || { x: tgt.cx, y: tgt.cy });
  const endPort = snapEndpointToPort(
    tgt,
    shifted[shifted.length - 2] || { x: src.cx, y: src.cy }
  );

  const waypoints = [startPort, ...shifted.slice(1, -1), endPort];
  const segments: string[] = [`M ${waypoints[0].x} ${waypoints[0].y}`];
  for (let i = 1; i < waypoints.length; i++) {
    segments.push(`L ${waypoints[i].x} ${waypoints[i].y}`);
  }

  // Pick the longest interior segment for clear label placement.
  let bestIdx = 0;
  let bestLen = -1;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > bestLen) {
      bestLen = len;
      bestIdx = i;
    }
  }
  const segA = waypoints[bestIdx];
  const segB = waypoints[bestIdx + 1] || segA;
  const isVerticalSeg = Math.abs(segB.x - segA.x) <= 8;

  return {
    edge,
    path: segments.join(" "),
    label,
    labelX: Math.round((segA.x + segB.x) / 2),
    labelY: Math.round((segA.y + segB.y) / 2 - (isVerticalSeg ? 0 : 10)),
    textAnchor: "middle",
    isBackward: tgt.cy <= src.cy - 4,
  };
}

function buildComponentDiagram(
  compNodes: ProcessNode[],
  compEdges: ProcessEdge[],
  index: number
): SopComponentDiagram {
  const metrics = new Map(compNodes.map((n) => [n.id, measureSopNode(n)]));

  const spinePositions = trySpineAndBranchLayout(compNodes, compEdges, metrics);
  const dagreData = spinePositions ? null : layoutDagreFallback(compNodes, compEdges, metrics);
  const positions = spinePositions || dagreData!.positions;

  const rawBoxes: SopNodeBox[] = compNodes.map((node) => {
    const m = metrics.get(node.id)!;
    const pos = positions.get(node.id) || { x: 0, y: 0 };
    return {
      ...m,
      x: pos.x,
      y: pos.y,
      cx: pos.x + m.width / 2,
      cy: pos.y + m.height / 2,
    };
  });

  const rawMinX = Math.min(...rawBoxes.map((b) => b.x));
  const rawMinY = Math.min(...rawBoxes.map((b) => b.y));
  const rawBoxMap = new Map(rawBoxes.map((b) => [b.node.id, b]));

  const backwardLeftEdges = compEdges.filter((e) => {
    const s = rawBoxMap.get(e.source);
    const t = rawBoxMap.get(e.target);
    return s && t && t.cy <= s.cy - 4 && s.cx <= t.cx + 40;
  });
  const backwardRightEdges = compEdges.filter((e) => {
    const s = rawBoxMap.get(e.source);
    const t = rawBoxMap.get(e.target);
    return s && t && t.cy <= s.cy - 4 && s.cx > t.cx + 40;
  });
  const maxLeftLoopLabel = Math.max(
    0,
    ...backwardLeftEdges.map((e) => ((e.label || e.condition || "").trim().length * 6.8))
  );
  const maxRightLoopLabel = Math.max(
    0,
    ...backwardRightEdges.map((e) => ((e.label || e.condition || "").trim().length * 6.8))
  );
  const padLeft =
    backwardLeftEdges.length > 0
      ? Math.max(84, Math.ceil(maxLeftLoopLabel) + 56) +
        Math.min(3, backwardLeftEdges.length - 1) * 28
      : 32;
  const padRight =
    backwardRightEdges.length > 0
      ? Math.max(84, Math.ceil(maxRightLoopLabel) + 56) +
        Math.min(3, backwardRightEdges.length - 1) * 28
      : 36;
  const padTop = 24;
  const padBottom = 28;

  const shiftX = -rawMinX + padLeft;
  const shiftY = -rawMinY + padTop;

  const boxes: SopNodeBox[] = rawBoxes.map((b) => {
    const x = b.x + shiftX;
    const y = b.y + shiftY;
    return {
      ...b,
      x,
      y,
      cx: x + b.width / 2,
      cy: y + b.height / 2,
    };
  });

  const boxMap = new Map(boxes.map((b) => [b.node.id, b]));
  const contentLeftX = Math.min(...boxes.map((b) => b.x));
  const contentRightX = Math.max(...boxes.map((b) => b.x + b.width));

  // Identify direct vertical spine edges entering each target so side merges form clean T-junctions.
  const verticalTrunkSources = new Map<string, SopNodeBox>();
  for (const edge of compEdges) {
    const src = boxMap.get(edge.source);
    const tgt = boxMap.get(edge.target);
    if (src && tgt && Math.abs(src.cx - tgt.cx) <= 8 && tgt.y > src.y) {
      verticalTrunkSources.set(tgt.node.id, src);
    }
  }

  let leftLoopLane = 0;
  let rightLoopLane = 0;
  const edgePaths: SopEdgePath[] = compEdges
    .map((edge) => {
      const src = boxMap.get(edge.source);
      const tgt = boxMap.get(edge.target);
      if (!src || !tgt) return null;

      const label = (edge.label || edge.condition || "").trim();
      const isBackward = tgt.cy <= src.cy - 4;

      // 1a. Backward rework loop from side column returning to spine ancestor along outer right margin.
      if (isBackward && src.cx > tgt.cx + 40) {
        const lane = rightLoopLane++;
        const trackX = contentRightX + 34 + (lane % 4) * 26;
        const startX = src.x + src.width;
        const startY = src.cy;
        const endX = tgt.x + tgt.width;
        const endY = tgt.cy;
        const hasRightObstacle =
          dagreData !== null &&
          boxes.some(
            (b) =>
              b.node.id !== src.node.id &&
              b.node.id !== tgt.node.id &&
              b.x < trackX &&
              b.x + b.width > Math.min(startX, endX) &&
              ((b.y <= startY && b.y + b.height >= startY) || (b.y <= endY && b.y + b.height >= endY))
          );
        const dropY = Math.round(src.y + src.height + 16);
        const path = hasRightObstacle
          ? `M ${src.cx} ${src.y + src.height} V ${dropY} H ${trackX} V ${Math.max(tgt.y - 16, 12)} H ${tgt.cx} V ${tgt.y}`
          : `M ${startX} ${startY} H ${trackX} V ${endY} H ${endX}`;
        const labelOffset = (lane % 3) * 18;
        return {
          edge,
          path,
          label,
          labelX: trackX + 8,
          labelY: Math.round((startY + endY) / 2 + labelOffset),
          textAnchor: "start" as const,
          isBackward: true,
        };
      }

      // 1b. Backward rework loop routed cleanly up the outer left margin.
      if (isBackward) {
        const lane = leftLoopLane++;
        const trackX = contentLeftX - 34 - (lane % 4) * 26;
        const startX = src.x;
        const startY = src.cy;
        const endX = tgt.x;
        const endY = tgt.cy;
        const hasLeftObstacle =
          dagreData !== null &&
          boxes.some(
            (b) =>
              b.node.id !== src.node.id &&
              b.node.id !== tgt.node.id &&
              b.x < Math.max(startX, endX) &&
              b.x + b.width > trackX &&
              ((b.y <= startY && b.y + b.height >= startY) || (b.y <= endY && b.y + b.height >= endY))
          );
        const dropY = Math.round(src.y + src.height + 16);
        const path = hasLeftObstacle
          ? `M ${src.cx} ${src.y + src.height} V ${dropY} H ${trackX} V ${Math.max(tgt.y - 16, 12)} H ${tgt.cx} V ${tgt.y}`
          : `M ${startX} ${startY} H ${trackX} V ${endY} H ${endX}`;
        const labelOffset = (lane % 3) * 18;
        return {
          edge,
          path,
          label,
          labelX: trackX - 8,
          labelY: Math.round((startY + endY) / 2 + labelOffset),
          textAnchor: "end" as const,
          isBackward: true,
        };
      }

      // 2. Horizontal exit from decision/node right side to horizontally aligned side node.
      if (tgt.cx > src.cx + 40 && Math.abs(tgt.cy - src.cy) <= 18) {
        const startX = src.x + src.width;
        const startY = src.cy;
        const endX = tgt.x;
        const endY = tgt.cy;
        const path = `M ${startX} ${startY} H ${endX}`;
        return {
          edge,
          path,
          label,
          labelX: Math.round((startX + endX) / 2),
          labelY: Math.round(startY - 12),
          textAnchor: "middle" as const,
          isBackward: false,
        };
      }

      // 3. Side branch reconverging onto a vertical trunk arrow right above target (T-junction).
      const trunkSrc = verticalTrunkSources.get(tgt.node.id);
      if (src.cx > tgt.cx + 40 && trunkSrc && tgt.y > src.y + src.height) {
        const startX = src.cx;
        const startY = src.y + src.height;
        const mergeY = tgt.y - 22;
        const endX = tgt.cx + 2;
        const path = `M ${startX} ${startY} V ${mergeY} H ${endX}`;
        return {
          edge,
          path,
          label,
          labelX: Math.round((startX + endX) / 2),
          labelY: Math.round(mergeY - 10),
          textAnchor: "middle" as const,
          isBackward: false,
        };
      }

      // 4. Straight vertical spine arrow.
      if (Math.abs(src.cx - tgt.cx) <= 8 && tgt.y > src.y) {
        const startX = src.cx;
        const startY = src.y + src.height;
        const endY = tgt.y;
        const path = `M ${startX} ${startY} V ${endY}`;
        return {
          edge,
          path,
          label,
          labelX: dagreData ? startX : startX + 10,
          labelY: Math.round((startY + endY) / 2),
          textAnchor: dagreData ? ("middle" as const) : ("start" as const),
          isBackward: false,
        };
      }

      // 5. Dagre obstacle-avoiding polyline when fallback layout was used.
      const dagrePoints = dagreData?.edgePoints.get(edge.id);
      if (dagrePoints && dagrePoints.length >= 2) {
        return buildDagreEdgePath(edge, src, tgt, dagrePoints, shiftX, shiftY, label);
      }

      // 6. General orthogonal step connector for side-to-side branches.
      if (tgt.cx > src.cx + 40 && tgt.y > src.cy) {
        const startX = src.x + src.width;
        const startY = src.cy;
        const endX = tgt.cx;
        const endY = tgt.y;
        const path = `M ${startX} ${startY} H ${endX} V ${endY}`;
        return {
          edge,
          path,
          label,
          labelX: Math.round((startX + endX) / 2),
          labelY: Math.round(startY - 10),
          textAnchor: "middle" as const,
          isBackward: false,
        };
      }

      const startX = src.cx;
      const startY = src.y + src.height;
      const endX = tgt.cx;
      const endY = tgt.y;
      const midY = Math.round((startY + endY) / 2);
      const path = `M ${startX} ${startY} V ${midY} H ${endX} V ${endY}`;
      return {
        edge,
        path,
        label,
        labelX: Math.round((startX + endX) / 2),
        labelY: Math.round(midY - 10),
        textAnchor: "middle" as const,
        isBackward: false,
      };
    })
    .filter((item): item is SopEdgePath => item !== null);

  const maxBoxX = Math.max(...boxes.map((b) => b.x + b.width));
  const maxBoxY = Math.max(...boxes.map((b) => b.y + b.height));
  const maxLabelX = edgePaths.reduce((acc, ep) => {
    if (!ep.label) return acc;
    const estWidth = Math.min(220, ep.label.length * 6.8 + 14);
    const edgeRight =
      ep.textAnchor === "start"
        ? ep.labelX + estWidth
        : ep.textAnchor === "middle"
          ? ep.labelX + estWidth / 2
          : ep.labelX;
    return Math.max(acc, edgeRight + 16);
  }, 0);
  const maxLabelY = edgePaths.reduce((acc, ep) => Math.max(acc, ep.labelY + 20), 0);
  const width = Math.max(360, maxBoxX + padRight, Math.ceil(maxLabelX));
  const height = Math.max(140, maxBoxY + padBottom, Math.ceil(maxLabelY));

  const startNode = compNodes.find((n) => n.type === "start");
  const title = startNode?.label ? `Flowchart ${index + 1}: ${startNode.label}` : `Flowchart ${index + 1}`;

  return {
    title,
    stepCount: compNodes.length,
    edgeCount: compEdges.length,
    width,
    height,
    boxes,
    edges: edgePaths,
  };
}

export function buildSopComponentDiagrams(
  nodes: ProcessNode[],
  edges: ProcessEdge[]
): SopComponentDiagram[] {
  if (nodes.length === 0) return [];
  const components = getConnectedComponents(nodes, edges);
  return components.map((comp, index) =>
    buildComponentDiagram(comp.nodes, comp.edges, index)
  );
}
