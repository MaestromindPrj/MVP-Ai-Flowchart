import { getUser, authorizeProcess } from "@/lib/auth";
import { NextRequest, NextResponse } from "next/server";
import { getAIProcessService } from "@/lib/ai/process-service";
import { AIServiceError, MAX_GRAPH_NODES, parseProcessData } from "@/lib/ai/validation";
import { prisma } from "@/lib/db/prisma";
import { parseImageInputs } from "@/lib/ai/image-input";
import { isStarterStubProcess, parseSuggestedChanges } from "@/lib/ai/pipeline";
import type { AIProcessContext } from "@/lib/ai/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

// Best-effort per-instance guard; use a shared limiter for multiple replicas.
const requestWindows = new Map<string, { start: number; count: number }>();
const pending = new Set<string>();

export async function POST(request: NextRequest) {
  let pendingId: string | undefined;
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
    const raw = await request.text();
    if (raw.length > 9_500_000) throw new AIServiceError("This request is too large. Use up to two images under 3 MB each.", 413);
    let body;
    try { body = JSON.parse(raw); } catch { throw new AIServiceError("Invalid JSON request.", 400); }
    if (!body || typeof body !== "object" || typeof body.processId !== "string" || !body.processId.trim() || body.processId.length > 160 || typeof body.message !== "string" || body.message.length > 24000) {
      throw new AIServiceError("Provide a processId and a message of 1 to 24,000 characters.", 400);
    }
    const { processId } = body;
    const access = await authorizeProcess(request, processId, "edit");
    if (access) return access;
    const images = parseImageInputs(body.images, body.image);
    if (!body.message.trim() && !images.length) throw new AIServiceError("Provide a message or an image.", 400);
    if (images.length && globalThis.process.env.AI_PROVIDER === "mock") throw new AIServiceError("Image reading requires a configured Claude or Groq provider.", 503);
    const message = body.message.trim() || "Create or update the flowchart from the attached images.";
    const savedMessage = message + images.map(image => `\n\n[Attached image: ${image.name}]`).join("");
    let currentProcess;
    try { currentProcess = parseProcessData(body.currentProcess); }
    catch { throw new AIServiceError(`Invalid flowchart. Use at most ${MAX_GRAPH_NODES} nodes with valid connections.`, 400); }
    const process = await prisma.process.findUnique({
      where: { id: processId },
      include: {
        versions: { orderBy: { versionNumber: "desc" } },
        participants: { select: { name: true, role: true }, orderBy: { createdAt: "asc" } },
      },
    });
    if (!process) throw new AIServiceError("Process not found.", 404);
    if (["Finalized", "Approved"].includes(process.status)) throw new AIServiceError("This process is finalized and cannot be edited.", 409);
    const version = process.versions.find((item) => item.id === process.currentVersionId) || process.versions[0];
    if (!version) throw new AIServiceError("Create a process version before using AI.", 409);
    if (pending.has(processId)) throw new AIServiceError("An AI request for this process is already running. Please wait.", 429);
    const now = Date.now();
    requestWindows.forEach((window, id) => { if (now - window.start >= 60_000) requestWindows.delete(id); });
    const window = requestWindows.get(user.id) || { start: now, count: 0 };
    if (window.count >= 20) throw new AIServiceError("You have sent too many AI requests. Please wait a minute before trying again.", 429);
    window.count++;
    requestWindows.set(user.id, window);
    pending.add(processId);
    pendingId = processId;
    const history = await prisma.processMessage.findMany({ where: { processId }, orderBy: { createdAt: "desc" }, take: 8 });
    const processContext: AIProcessContext = {
      name: process.name || "",
      description: process.description ?? null,
      department: process.department || "Operations",
      ownerName: process.ownerName || "Process Owner",
      participants: Array.isArray(process.participants)
        ? process.participants.map((participant) => ({ name: participant.name, role: participant.role }))
        : [],
      isStarterStub: isStarterStubProcess(currentProcess),
    };
    const result = await getAIProcessService().sendMessage(
      processId,
      message,
      currentProcess,
      history.reverse().map((entry) => ({
        role: entry.senderType === "USER" ? "user" : "assistant",
        content: entry.message,
        suggestedChanges: parseSuggestedChanges(entry.suggestedChanges),
      })),
      images,
      processContext
    );

    // Commit messages and the diagram together only after a valid response.
    await prisma.$transaction(async (tx) => {
      const allowed = await tx.process.findFirst({ where: { id: processId, OR: [{ creatorId: user.id }, { shares: { some: { userId: user.id, permission: "edit" } } }] }, select: { id: true } });
      if (!allowed) throw new AIServiceError("Edit access has been revoked.", 403);
      const latest = await tx.process.findUnique({ where: { id: processId } });
      if (!latest || ["Finalized", "Approved"].includes(latest.status) || latest.currentVersionId !== process.currentVersionId) {
        throw new AIServiceError("This process changed while AI was working. Reload it and try again.", 409);
      }
      if (result.processUpdate) {
        const saved = await tx.processVersion.updateMany({
          where: { id: version.id, processId, processData: version.processData },
          data: { processData: JSON.stringify(result.processUpdate) },
        });
        if (saved.count !== 1) throw new AIServiceError("The diagram changed while AI was working. Reload it and try again.", 409);
      }
      await tx.processMessage.create({ data: { processId, senderType: "USER", message: savedMessage } });
      await tx.processMessage.create({ data: {
        processId, senderType: "AI", message: result.responseMessage,
        suggestedChanges: result.suggestedChanges ? JSON.stringify(result.suggestedChanges) : null,
      } });
    });
    return NextResponse.json(result);
  } catch (error) {
    const databaseError = error as { code?: string; errorCode?: string } | null;
    if (["P1001", "P1002", "P1008", "P1017", "P2024"].includes(databaseError?.code || databaseError?.errorCode || "")) {
      return NextResponse.json(
        { error: "The database is temporarily unavailable. Please wait and try again. If this continues, check the Neon connection and restart the app." },
        { status: 503 }
      );
    }
    const known = error instanceof AIServiceError;
    return NextResponse.json(
      { error: known ? error.message : "Unable to save the AI response. Please try again." },
      { status: known ? error.status : 500, headers: known && error.retryAfter ? { "Retry-After": String(error.retryAfter) } : undefined }
    );
  } finally {
    if (pendingId) pending.delete(pendingId);
  }
}
