import { execFile } from "node:child_process";
import { limitedText } from "./web-values.ts";

export type PdfRange = { from: number; to?: number };
export type PdfPages = { from: number; to: number; total: number };
export const MAX_PDF_BYTES = 32 * 1024 * 1024;
const MAX_PDF_TEXT_BYTES = 4 * 1024 * 1024;

export function validatePdfRange(range: PdfRange | undefined) {
  if (range === undefined) return;
  if (!range || !Number.isSafeInteger(range.from) || range.from < 1 ||
    (range.to !== undefined && (!Number.isSafeInteger(range.to) || range.to < range.from))) {
    throw new Error("PDF pages must be a positive, ascending range.");
  }
}

function runPdfCommand(command: "pdfinfo" | "pdftotext", args: string[], body: Buffer, signal: AbortSignal, maxBuffer: number) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const child = execFile(command, args, { signal, maxBuffer, env: { ...process.env, LC_ALL: "C" } }, (error, stdout) => {
      if (!error) resolve(stdout);
      else if (signal.aborted) reject(signal.reason);
      else if (error.code === "ENOENT") reject(new Error(`PDF extraction requires ${command} from Poppler.`));
      else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        reject(new Error("PDF text exceeds the extraction limit. Supply a smaller page range."));
      } else reject(new Error(`${command} could not extract this PDF.`, { cause: error }));
    });
    child.stdin?.on("error", error => {
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") reject(error);
    });
    child.stdin?.end(body);
  });
}

export async function extractPdf(body: Buffer, range: PdfRange | undefined, signal: AbortSignal) {
  const info = await runPdfCommand("pdfinfo", ["-enc", "UTF-8", "-"], body, signal, 64 * 1024);
  const total = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]);
  if (!Number.isSafeInteger(total) || total < 1) throw new Error("PDF page count is unavailable.");
  const from = range?.from ?? 1;
  const to = range?.to ?? range?.from ?? total;
  if (to > total) throw new Error(`Requested pages ${from}–${to} exceed the PDF's ${total} pages.`);
  const pdfPages: PdfPages = { from, to, total };
  const title = limitedText(/^Title:[ \t]*(.+)$/m.exec(info)?.[1]) ?? "";
  const text = await runPdfCommand("pdftotext",
    ["-f", String(from), "-l", String(to), "-enc", "UTF-8", "-", "-"], body, signal, MAX_PDF_TEXT_BYTES);
  const markdown = text.split("\f", to - from + 1).map((page, index) =>
    `## Page ${from + index}\n\n${page.trim() || "[No extractable text on this page.]"}`).join("\n\n");
  if (Buffer.byteLength(markdown) > MAX_PDF_TEXT_BYTES) {
    throw new Error("PDF text exceeds the extraction limit. Supply a smaller page range.");
  }
  return { title, markdown, pdfPages };
}
