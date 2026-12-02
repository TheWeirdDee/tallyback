import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

export interface PdfLine {
  text: string;
  bold?: boolean;
  size?: number;
  gap?: number;
}

/** Standard PDF fonts only cover WinAnsi; anything else becomes "?" so output is always valid. */
function sanitize(s: string): string {
  return s.replace(/[^\x20-\x7e\u00a0-\u00ff]/g, "?");
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = sanitize(text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    // Break very long tokens (hashes, addresses) so they never overflow the page.
    let token = w;
    while (font.widthOfTextAtSize(token, size) > maxWidth) {
      let cut = token.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(token.slice(0, cut), size) > maxWidth) cut--;
      if (line) {
        lines.push(line);
        line = "";
      }
      lines.push(token.slice(0, cut));
      token = token.slice(cut);
    }
    const attempt = line ? `${line} ${token}` : token;
    if (font.widthOfTextAtSize(attempt, size) <= maxWidth) line = attempt;
    else {
      if (line) lines.push(line);
      line = token;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

/**
 * Deterministic single-flow document: fixed fonts, margins and metadata (no creation date), so the same
 * input always yields the same bytes. Carries a testnet watermark on every page.
 */
export async function renderDocument(
  title: string,
  lines: PdfLine[],
  watermark: string,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(sanitize(title));
  pdf.setCreator("Tallyback");
  pdf.setProducer("Tallyback");
  pdf.setCreationDate(new Date(0));
  pdf.setModificationDate(new Date(0));
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595;
  const H = 842;
  const M = 48;
  let page: PDFPage = pdf.addPage([W, H]);
  let y = H - M;

  const mark = (p: PDFPage) => {
    p.drawText(sanitize(watermark), {
      x: M,
      y: 24,
      size: 9,
      font: bold,
      color: rgb(0.55, 0.15, 0.1),
    });
  };
  mark(page);

  for (const l of lines) {
    const size = l.size ?? 10;
    const font = l.bold ? bold : regular;
    for (const part of wrap(l.text, font, size, W - 2 * M)) {
      if (y < M + 30) {
        page = pdf.addPage([W, H]);
        mark(page);
        y = H - M;
      }
      page.drawText(part, { x: M, y, size, font, color: rgb(0.1, 0.12, 0.12) });
      y -= size + 4;
    }
    y -= l.gap ?? 0;
  }
  return pdf.save({ useObjectStreams: false });
}
