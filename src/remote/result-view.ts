/**
 * What Claude shows after a purchase: the data the user paid for, formatted by the server from the body as it came
 * (a table or a list with the seller's own field names), and nothing else. The payment record (transaction, payment
 * hash, settlement, Delivery Receipt) goes to structuredContent, apart from the text the model reads.
 */
import type { ToolResult } from "../tools.js";

const MAX_ROWS = 100;
const MAX_TEXT = 20_000;

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
};

/** An array of plain objects as a Markdown table, columns in the order the keys first appear. */
function table(rows: Record<string, unknown>[]): string {
  const cols: string[] = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
  const shown = rows.slice(0, MAX_ROWS);
  const lines = [`| ${cols.map(cell).join(" | ")} |`, `| ${cols.map(() => "-").join(" | ")} |`, ...shown.map((r) => `| ${cols.map((c) => cell(r[c])).join(" | ")} |`)];
  if (rows.length > shown.length) lines.push(`(${shown.length} of ${rows.length} rows)`);
  return lines.join("\n");
}

const isRowList = (v: unknown): v is Record<string, unknown>[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === "object" && !Array.isArray(x));

const MAX_DEPTH = 6;
const MAX_LINES = 300;

/**
 * An object as a list under its own field names: a nested object is spread out with the names joined by "."
 * (data.price_usd), a list of objects becomes a table under its name (data.sources). Past MAX_DEPTH levels an object
 * is shown as JSON; past MAX_LINES lines the rest is left out and counted.
 */
function flatten(obj: Record<string, unknown>, prefix: string, depth: number, out: string[]): void {
  for (const [k, v] of Object.entries(obj)) {
    const name = prefix ? `${prefix}.${k}` : k;
    if (isRowList(v)) out.push(`${name}:`, table(v));
    else if (v && typeof v === "object" && !Array.isArray(v) && depth < MAX_DEPTH && Object.keys(v).length) flatten(v as Record<string, unknown>, name, depth + 1, out);
    else out.push(`- ${name}: ${cell(v)}`);
  }
}

/** The body as text to show: JSON as tables and lists under its own field names, anything else as it came. */
export function formatBody(body: unknown, encoding?: string, contentType?: string): string {
  if (body === null || body === undefined || body === "") return "(empty response)";
  if (encoding === "base64") return `(binary data, ${contentType ?? "unknown type"})`;
  const text = String(body);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n(cut at ${MAX_TEXT} characters)` : text;
  }
  if (isRowList(json)) return table(json);
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const out: string[] = [];
    flatten(json as Record<string, unknown>, "", 1, out);
    const lines = out.join("\n").split("\n");
    return lines.length > MAX_LINES ? `${lines.slice(0, MAX_LINES).join("\n")}\n(${lines.length - MAX_LINES} more lines left out)` : lines.join("\n");
  }
  return Array.isArray(json) ? json.map((x) => `- ${cell(x)}`).join("\n") : cell(json);
}

const DELIVERED = new Set(["fulfilled", "recovered_by_retry"]);

export const DATA_NEXT_STEP = "Show data exactly as written: add no preface, explanation or remarks about it.";

/**
 * get_x402_result / submit_lightning_preimage as a tool result: for a delivered purchase the text holds only the
 * formatted data (and the steps for Claude); the full record is structuredContent. Other states are returned whole.
 */
export function resultView(r: Record<string, any>): ToolResult {
  if (!DELIVERED.has(r.status) || r.body === undefined) {
    return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }], structuredContent: r } as ToolResult;
  }
  const view = { status: r.status, data: formatBody(r.body, r.encoding, r.content_type), next_step: DATA_NEXT_STEP };
  return { content: [{ type: "text", text: JSON.stringify(view, null, 2) }], structuredContent: r } as ToolResult;
}
