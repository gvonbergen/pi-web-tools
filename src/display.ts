/**
 * Display-only preview helpers for TUI rendering.
 *
 * These never touch tool content sent to the model: renderers use them to
 * compute a bounded collapsed preview while expanded mode shows everything.
 */

export const FETCH_PREVIEW_MAX_LINES = 10;

export interface PreviewRow {
  text: string;
  muted: boolean;
}

/** Strip terminal control sequences and display-hostile control characters. */
export function sanitizeDisplayText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "   ")
    .replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\|\u009c)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[PX^_][\s\S]*?(?:\u0007|\u001b\\|\u009c)/g, "")
    .replace(/\u001b./g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFF9-\uFFFB]/g, "");
}

/**
 * Build bounded collapsed rows for a web_fetch result. Whole lines past the
 * cap and any over-wide line are represented by a single muted hint row.
 * Each visible row is clipped to the supplied width so it occupies one terminal
 * row regardless of how long the underlying line is.
 */
export function buildFetchPreviewLines(
  text: string,
  expanded: boolean,
  width: number,
  truncateLine: (line: string, maxWidth: number) => string,
  expandHint = "ctrl+o to expand",
  maxLines = FETCH_PREVIEW_MAX_LINES,
): PreviewRow[] {
  const rawLines = sanitizeDisplayText(text).replace(/\n+$/, "").split("\n");
  if (expanded) return rawLines.map((line) => ({ text: line, muted: false }));
  const shown = rawLines.slice(0, maxLines);
  let clipped = false;
  const rows: PreviewRow[] = shown.map((line) => {
    const display = truncateLine(line, Math.max(1, width));
    if (display !== line) clipped = true;
    return { text: display, muted: false };
  });
  const hiddenLines = rawLines.length - shown.length;
  if (hiddenLines > 0 || clipped) {
    const parts: string[] = [];
    if (hiddenLines > 0) parts.push(`${hiddenLines} more line${hiddenLines === 1 ? "" : "s"}`);
    if (clipped) parts.push("long line truncated");
    rows.push({ text: truncateLine(`... (${parts.join(", ")}, ${expandHint})`, Math.max(1, width)), muted: true });
  }
  return rows;
}
