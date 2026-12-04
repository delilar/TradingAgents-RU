// SPDX-License-Identifier: Apache-2.0
/** Compact research cards for terminal previews; full structured results remain in evidence. */
import { isRecord } from "../../config/json.js";
import { referenceTo } from "../../tools/references.js";
import { oneLine, shortened, shownOf } from "../../tools/tool-text.js";

function value(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return oneLine(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

export function renderRuResearch(payload: unknown, { room, id }: { room: number; id?: string }): string[] {
  if (room <= 0) return [];
  if (!isRecord(payload)) return [shortened(`result: ${String(payload)}`, room)];
  const instrument = isRecord(payload.instrument) ? payload.instrument : {};
  const identifiers = isRecord(instrument.identifiers) ? instrument.identifiers : {};
  const symbol = value(instrument.symbol) ?? value(payload.symbol) ?? "MOEX";
  const name = value(instrument.name);
  const operation = value(payload.operation) ?? "research";
  const listing = [
    value(identifiers.board) ? `board ${value(identifiers.board)}` : undefined,
    value(instrument.currency) ?? value(payload.currency),
    value(instrument.lot) ? `lot ${value(instrument.lot)}` : undefined,
    value(identifiers.isin) ? `ISIN ${value(identifiers.isin)}` : undefined,
  ].filter((item): item is string => item !== undefined);
  const rows = [
    `${symbol}${name ? ` | ${name}` : ""} | ${operation}${payload.supported === false ? " (unsupported)" : ""}`,
    ...(listing.length ? [listing.join("; ")] : []),
    `source: ${value(payload.source) ?? "unknown"}`,
  ];
  // Keep scalar context and structured data available to the model; JSON lines are intentionally not
  // redundant terminal card rows. Original payload is recorded independently by ToolRegistry.
  for (const key of [
    "as_of",
    "retrieved_at",
    "status",
    "warnings",
    "data",
    "units",
    "accounting_standard",
    "period_end",
  ]) {
    if (payload[key] === undefined) continue;
    const serialized = JSON.stringify(payload[key]);
    if (serialized !== undefined) rows.push(`${key}: ${serialized}`);
  }
  // Cap an individual row so one huge name/dataset cannot suppress the identifying card entirely.
  // Cropped content stays discoverable by the explicit evidence reference, rather than disappearing.
  const max = Math.max(16, Math.floor(Math.max(0, room) / 3));
  const cropped = rows.map((row) => shortened(row, max));
  if (rows.some((row, i) => row !== cropped[i]))
    cropped.push(
      `Some fields shortened${id ? `; complete data: ${referenceTo(id)}` : "; complete data remains in the recorded result"}`,
    );
  const shown = shownOf(cropped, room, id ? referenceTo(id) : undefined);
  if (shown.join("\n").length <= room) return shown;
  // For a budget smaller than the generic omitted-row note, keep the result bounded too.
  return [
    shortened(`${symbol}; ${id ? `complete data: ${referenceTo(id)}` : "complete data recorded"}`, room),
  ];
}
