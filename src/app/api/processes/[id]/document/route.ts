import { NextRequest, NextResponse } from "next/server";
import { authorizeProcess } from "@/lib/auth";
import { prisma } from "@/lib/db/prisma";
import { readDOCXDocument } from "@/lib/ai/docx-document";
import type { AIImageInput } from "@/lib/ai/types";
import { AIServiceError } from "@/lib/ai/validation";
export const runtime = "nodejs";
export const maxDuration = 300;
const MAX_BYTES = 4 * 1024 * 1024;

function formatCsvAsMarkdownTable(rawCsv: string): string {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < rawCsv.length; i++) {
    const ch = rawCsv[i];
    if (inQuotes) {
      if (ch === "\"" && rawCsv[i + 1] === "\"") {
        cell += "\"";
        i++;
      } else if (ch === "\"") {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === "\"") {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && rawCsv[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  if (rows.length < 2) return rawCsv;

  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount < 2) return rawCsv;
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => (r[i] || "").replace(/\|/g, "\\|"));
  return [
    `| ${pad(rows[0]).join(" | ")} |`,
    `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`,
    ...rows.slice(1).map((r) => `| ${pad(r).join(" | ")} |`),
  ].join("\n");
}
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let stage = "authorization";
  try {
  const { id } = await params;
  const denied = await authorizeProcess(request, id, "edit");
  if (denied) return denied;
  const process = await prisma.process.findUnique({ where: { id }, select: { status: true } });
  if (!process || ["Finalized", "Approved"].includes(process.status)) return NextResponse.json({ error: "This flowchart is read-only" }, { status: 409 });
  const name = request.nextUrl.searchParams.get("name") || "";
  const extension = name.split(".").pop()?.toLowerCase();
  if (!extension || !["pdf", "docx", "txt", "md", "csv"].includes(extension)) return NextResponse.json({ error: "Upload a PDF, DOCX, TXT, Markdown, or CSV file" }, { status: 400 });
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return NextResponse.json({ error: "Maximum file size is 4 MB" }, { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) return NextResponse.json({ error: "Select a document" }, { status: 400 });
    stage = "upload";
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length;
      if (size > MAX_BYTES) { await reader.cancel(); return NextResponse.json({ error: "Maximum file size is 4 MB" }, { status: 413 }); }
      chunks.push(value);
    }
    const buffer = Buffer.concat(chunks); let text = "";
    let pages: number | undefined;
    let images: AIImageInput[] = [];
    if (extension === "pdf") {
      stage = "pdf-runtime";
      const { readPDFDocument } = await import("@/lib/ai/pdf-document");
      stage = "pdf-reading";
      ({ text, pages, images } = await readPDFDocument(buffer, request.signal));
    } else if (extension === "docx") {
      stage = "docx-reading";
      ({ text, images } = await readDOCXDocument(buffer));
    } else {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      if (text.includes("\0")) throw new Error("Binary input");
      if (extension === "csv") text = formatCsvAsMarkdownTable(text);
    }
    text = text.trim();
    if (!text && !images.length) return NextResponse.json({ error: "No readable content found. Upload a clearer document." }, { status: 422 });
    if (text.length > 20000) return NextResponse.json({ error: "Document exceeds 20,000 characters. Upload a shorter section." }, { status: 413 });
    return NextResponse.json({ text, images, pages, visual: extension === "pdf" || images.length > 0, name: name.slice(0,200) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AIServiceError) return NextResponse.json({ error: error.message }, { status: error.status });
    const detail = error as { name?: string; code?: string; message?: string };
    const message = typeof detail?.message === "string" ? detail.message : "";
    const runtimeFailure = stage === "pdf-runtime" || /worker|canvas|DOMMatrix|native binding|Cannot find module|Cannot find package/i.test(message);
    // Do not log credentials, document contents or provider response bodies.
    console.error("Document import failed", { stage, name: detail?.name, code: detail?.code, runtimeFailure });
    if (stage === "authorization") return NextResponse.json({ error: "Unable to check document access. Check the deployment database connection and server logs." }, { status: 503 });
    if (runtimeFailure) return NextResponse.json({ error: "The deployed PDF renderer could not start. Check server logs, the Node.js version, and PDF worker/native canvas dependencies." }, { status: 503 });
    if (detail?.name === "PasswordException") return NextResponse.json({ error: "This PDF needs a password. Upload an unlocked copy." }, { status: 422 });
    return NextResponse.json({ error: "Unable to read this document. Try re-exporting it; if it works locally, check the deployment server logs." }, { status: 422 });
  }
}
