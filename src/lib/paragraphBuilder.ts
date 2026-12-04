/**
 * Paragraph reconstruction for extracted PDF text lines.
 * Lines within a paragraph are joined with a space; paragraphs are separate.
 * Breaks happen when:
 * - the vertical gap between consecutive lines exceeds 1.5x line height, or
 * - the previous line ends a sentence AND is notably shorter than the median
 *   line width (the classic "short last line" paragraph signal).
 */

export interface ReconstructedLine {
  text: string;
  /** Baseline Y in PDF coordinates (larger = higher on page) */
  y: number;
  height: number;
  /** Horizontal extent of the line (minX..maxX) */
  width: number;
}

const SENTENCE_END = /[.؟?!…؛:]["»')\]]?$/;

export function buildParagraphs(lines: ReconstructedLine[]): string[] {
  if (lines.length === 0) return [];

  const widths = lines.map((l) => l.width).sort((a, b) => a - b);
  const medianWidth = widths[Math.floor(widths.length / 2)] || 0;

  const paragraphs: string[] = [];
  let current = "";
  let prev: ReconstructedLine | null = null;

  for (const line of lines) {
    const text = line.text.trim();
    if (!text) continue;

    const gapBreak =
      prev !== null && prev.y - line.y > Math.max(prev.height, line.height) * 1.5;
    const shortLastLineBreak =
      prev !== null &&
      SENTENCE_END.test(prev.text.trim()) &&
      prev.width < medianWidth * 0.8;

    if (current && (gapBreak || shortLastLineBreak)) {
      paragraphs.push(current);
      current = text;
    } else {
      current = current ? `${current} ${text}` : text;
    }
    prev = line;
  }

  if (current) paragraphs.push(current);
  return paragraphs;
}
