import mammoth from "mammoth";
import { AIImageInput } from "./types";
import { parseImageInput } from "./image-input";
import { AIServiceError } from "./validation";

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function convertHtmlTableToMarkdown(tableHtml: string): string {
  const rows = Array.from(tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)).map((rowMatch) =>
    Array.from(rowMatch[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)).map((cellMatch) =>
      stripTags(cellMatch[1]).replace(/\|/g, "\\|")
    )
  ).filter((row) => row.length > 0);
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  const pad = (row: string[]) => Array.from({ length: colCount }, (_, i) => row[i] || "");
  const header = `| ${pad(rows[0]).join(" | ")} |`;
  const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map((r) => `| ${pad(r).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

function htmlToStructuredDocumentText(html: string, imageNames: string[]): string {
  if (!html.trim()) return "";
  // Preserve tables as Markdown tables and keep inline image anchors where text follows.
  let formatted = html.replace(/<table[^>]*>[\s\S]*?<\/table>/gi, (match) => {
    const md = convertHtmlTableToMarkdown(match);
    return md ? `\n\n${md}\n\n` : "\n";
  });

  formatted = formatted.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    const heading = stripTags(inner);
    return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "";
  });

  formatted = formatted.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_m: string, inner: string) => {
    let idx = 1;
    const items = Array.from(inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi))
      .map((item) => {
        const text = stripTags(item[1]);
        return text ? `${idx++}. ${text}` : "";
      })
      .filter(Boolean);
    return items.length ? `\n\n${items.join("\n")}\n\n` : "";
  });

  formatted = formatted.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (_m: string, inner: string) => {
    const items = Array.from(inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi))
      .map((item) => {
        const text = stripTags(item[1]);
        return text ? `- ${text}` : "";
      })
      .filter(Boolean);
    return items.length ? `\n\n${items.join("\n")}\n\n` : "";
  });

  // Mark embedded image positions as tokens so we only emit them when surrounded by text.
  formatted = formatted.replace(/<img[^>]*src=["']document-image-(\d+)["'][^>]*\/?>/gi, (_m, num) => {
    const index = Number(num) - 1;
    const label = imageNames[index] || `Document image ${num}`;
    return `\n\n__DOC_IMG_${label}__\n\n`;
  });

  formatted = formatted
    .replace(/<\/p>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  const lines = decodeHtmlEntities(formatted)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  // Drop trailing/isolated image markers when no prose follows them so simple/image-only
  // documents keep exact text output without extra synthetic markers.
  const hasTextAfter = lines.map((_, idx) =>
    lines.slice(idx + 1).some((later) => !later.startsWith("__DOC_IMG_"))
  );
  const hasAnyTextBefore = (idx: number) =>
    lines.slice(0, idx).some((prev) => !prev.startsWith("__DOC_IMG_"));

  return lines
    .map((line, idx) => {
      const marker = /^__DOC_IMG_(.+)__$/.exec(line);
      if (!marker) return line;
      return hasAnyTextBefore(idx) && hasTextAfter[idx]
        ? `[Attached diagram in document: ${marker[1]}]`
        : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

export async function readDOCXDocument(buffer: Buffer): Promise<{ text: string; images: AIImageInput[] }> {
  const rawText = (await mammoth.extractRawText({ buffer })).value.trim();
  if (rawText.length > 20000) throw new AIServiceError("Document exceeds 20,000 characters. Upload a shorter section.", 413);
  const images: AIImageInput[] = [];
  let imageCount = 0;
  // HTML is used to preserve tables, lists, and embedded image locations. It is never rendered or sent raw.
  const result = await mammoth.convertToHtml({ buffer }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    convertImage: mammoth.images.imgElement(async image => {
      const index = imageCount++;
      if (index >= 2) throw new AIServiceError("This Word document contains more than two images. Split it into sections with at most two images each.", 413);
      if (!["image/png", "image/jpeg", "image/webp"].includes(image.contentType)) {
        throw new AIServiceError("This Word document contains an unsupported image. Convert embedded images to PNG, JPEG, or WebP and try again.", 422);
      }
      // Attach rejection handlers immediately to Mammoth's Bluebird promise.
      const encoded = await new Promise<string>((resolve, reject) => image.readAsBase64String().then(resolve, reject));
      const dataUrl = `data:${image.contentType};base64,${encoded}`;
      images[index] = parseImageInput({ name: `Document image ${index + 1}`, dataUrl })!;
      return { src: `document-image-${index + 1}` };
    }),
  });
  // Mammoth recovers from converter errors; do not silently drop a diagram.
  const failure = result.messages.find(message => message.type === "error");
  if (failure?.type === "error") {
    if (failure.error instanceof AIServiceError) throw failure.error;
    throw new AIServiceError("An embedded Word image could not be read. Re-export the document with embedded PNG or JPEG images.", 422);
  }
  const structuredText = htmlToStructuredDocumentText(
    result.value,
    images.map((image) => image.name)
  );
  const text = structuredText || rawText;
  if (text.length > 20000) throw new AIServiceError("Document exceeds 20,000 characters. Upload a shorter section.", 413);
  return { text, images };
}
