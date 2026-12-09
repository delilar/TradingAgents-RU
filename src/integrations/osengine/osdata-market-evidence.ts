// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { getPublicIss, type PublicIssGet } from "../../mcp/builtin/public-http.js";

const ticker = z.string().regex(/^[A-Z0-9]{1,16}$/);
const isin = z
  .string()
  .regex(/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/)
  .refine((v) => {
    const digits = v.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
    let sum = 0;
    for (let i = digits.length - 1; i >= 0; i--) {
      const n = Number(digits[i]) * ((digits.length - i) % 2 === 0 ? 2 : 1);
      sum += n > 9 ? n - 9 : n;
    }
    return sum % 10 === 0;
  }, "Invalid ISIN check digit");
export const marketIdentity = z.strictObject({
  exchange: z.literal("MOEX"),
  engine: z.literal("stock"),
  market: z.literal("shares"),
  board: z.literal("TQBR"),
  ticker,
  isin,
});
export type MarketIdentity = z.infer<typeof marketIdentity>;
const marketRef = z.string().regex(/^[a-f0-9]{64}$/);
const date = z.iso.date();

function block(value: unknown, key: string) {
  if (!isRecord(value) || !isRecord(value[key])) throw Error("Missing ISS table");
  const table = value[key];
  if (
    !Array.isArray(table.columns) ||
    !Array.isArray(table.data) ||
    table.columns.some((k) => typeof k !== "string") ||
    new Set(table.columns).size !== table.columns.length
  )
    throw Error("Invalid ISS table");
  const columns = (table.columns as string[]).map((key) => key.toUpperCase());
  if (new Set(columns).size !== columns.length) throw Error("Ambiguous ISS columns");
  return table.data.map((row) => {
    if (!Array.isArray(row) || row.length !== columns.length) throw Error("Invalid ISS row");
    return Object.fromEntries(columns.map((key, i) => [key, row[i]]));
  });
}

/** A current listing lookup identifies the reference instrument, never its historical lot or tradability. */
export async function resolveOsDataListing(
  key: string,
  getIss: PublicIssGet = getPublicIss,
  signal?: AbortSignal,
) {
  const query = key
    .trim()
    .toUpperCase()
    .replace(/^MOEX:/, "");
  ticker.parse(query);
  const isIsin = isin.safeParse(query).success;
  const search = isIsin ? await getIss("/iss/securities.json", { q: query }, signal) : null;
  const candidates = search === null ? [] : block(search, "securities").filter((row) => row.ISIN === query);
  const searchedKeys = [...new Set(candidates.map((row) => ticker.parse(row.SECID)))];
  if (isIsin && searchedKeys.length !== 1)
    throw Error("ISIN search returned no unambiguous exact instrument");
  const refPath = `/iss/securities/${encodeURIComponent(isIsin ? searchedKeys[0]! : query)}.json`;
  const raw = await getIss(refPath, { "iss.only": "description,boards" }, signal);
  const desc = block(raw, "description");
  const names = desc.filter((row) => row.NAME === "SECID").map((row) => row.VALUE);
  const identifiers = desc.filter((row) => row.NAME === "ISIN").map((row) => row.VALUE);
  const secid = ticker.parse(names.length === 1 ? names[0] : null);
  const currentIsin = isin.parse(identifiers.length === 1 ? identifiers[0] : null);
  if ((isIsin && (currentIsin !== query || secid !== searchedKeys[0])) || (!isIsin && secid !== query))
    throw Error("ISS listing identity mismatch");
  const matches = block(raw, "boards").filter(
    (row) =>
      row.BOARDID === "TQBR" && row.ENGINE === "stock" && row.MARKET === "shares" && row.SECID === secid,
  );
  if (matches.length !== 1) throw Error("Missing or ambiguous TQBR stock listing");
  const detailPath = `/iss/engines/stock/markets/shares/boards/TQBR/securities/${secid}.json`;
  const details = await getIss(detailPath, { "iss.only": "securities" }, signal);
  const rows = block(details, "securities").filter((row) => row.BOARDID === "TQBR" && row.SECID === secid);
  if (rows.length !== 1 || rows[0]!.ISIN !== currentIsin) throw Error("ISS security card identity mismatch");
  const currentLot = z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .parse(rows[0]!.LOTSIZE ?? null);
  return {
    identity: marketIdentity.parse({
      exchange: "MOEX",
      engine: "stock",
      market: "shares",
      board: "TQBR",
      ticker: secid,
      isin: currentIsin,
    }),
    status: "CURRENT_REFERENCE_ONLY" as const,
    current_reference: {
      lot_size: currentLot,
      currency:
        typeof rows[0]!.CURRENCYID === "string"
          ? ["SUR", "RUR"].includes(rows[0]!.CURRENCYID)
            ? "RUB"
            : rows[0]!.CURRENCYID
          : null,
      source_ref: createHash("sha256")
        .update(JSON.stringify([search, raw, details]))
        .digest("hex"),
      paths: [...(isIsin ? [`/iss/securities.json?q=${query}`] : []), refPath, detailPath],
    },
    historical_identity_verified: false,
    historical_lot_verified: false,
  };
}

const datedReference = z.strictObject({
  identity: marketIdentity,
  date,
  shares_per_lot: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  volume_unit: z.enum(["SHARES", "LOTS"]),
  source_ref: marketRef,
});
/** Only exact reviewed dated rows cover historical sessions. Do not extrapolate across gaps. */
export function auditDatedMarketReferences(
  identityInput: unknown,
  marketDates: readonly string[],
  input: unknown,
) {
  const identity = marketIdentity.parse(identityInput);
  const dates = z.array(date).parse(marketDates);
  if (!dates.length || new Set(dates).size !== dates.length)
    throw Error("Nonempty unique trading dates required");
  const refs = z.array(datedReference).parse(input);
  const byDate = new Map<string, z.infer<typeof datedReference>>();
  const conflicts: string[] = [];
  for (const ref of refs) {
    if (
      !Object.keys(identity).every(
        (key) => identity[key as keyof MarketIdentity] === ref.identity[key as keyof MarketIdentity],
      )
    )
      throw Error("Different historical listing");
    if (!dates.includes(ref.date)) throw Error("Reference outside reviewed dates");
    const prior = byDate.get(ref.date);
    if (prior && (prior.shares_per_lot !== ref.shares_per_lot || prior.volume_unit !== ref.volume_unit))
      conflicts.push(ref.date);
    else byDate.set(ref.date, ref);
  }
  const missing = dates.filter((d) => !byDate.has(d));
  return {
    status: conflicts.length ? "INVALID" : missing.length ? "PARTIAL" : "MATCHED",
    missing_dates: missing,
    conflicting_dates: [...new Set(conflicts)],
    reference_rows: [...byDate.values()],
    // This checks completeness and consistency of supplied observations; the source must additionally be verified.
    permits_admission: false,
  } as const;
}

export type DataResolution =
  | "DAY_BAR"
  | "HOUR_BAR"
  | "MIN30_BAR"
  | "MINUTE_BAR"
  | "SECOND_BAR"
  | "TRADE_TAPE"
  | "ORDER_BOOK";
export function executionResolutionAudit(
  signalResolution: DataResolution,
  executionResolution: DataResolution,
  expiresAfterMs: number,
  verifiedClock: boolean,
  executableBookCoverage: boolean,
) {
  const barWidths: Partial<Record<DataResolution, number>> = {
    DAY_BAR: 86400000,
    HOUR_BAR: 3600000,
    MIN30_BAR: 1800000,
    MINUTE_BAR: 60000,
    SECOND_BAR: 1000,
  };
  if (!Number.isSafeInteger(expiresAfterMs) || expiresAfterMs <= 0) throw Error("Invalid order life");
  const tooCoarse = (barWidths[executionResolution] ?? 0) >= expiresAfterMs;
  let reason: string | null = null;
  if (!verifiedClock) reason = "EXCHANGE_CLOCK_UNVERIFIED";
  else if (tooCoarse) reason = "EXECUTION_RESOLUTION_TOO_COARSE";
  else if (executionResolution !== "ORDER_BOOK" || !executableBookCoverage)
    reason = "EXECUTABLE_LIQUIDITY_UNVERIFIED";
  return {
    status: reason ? "UNDETERMINED" : "MODELED_BOOK_COMPATIBLE",
    reason,
    signal_resolution: signalResolution,
    execution_resolution: executionResolution,
    ttl_ms: expiresAfterMs,
    permits_admission: false,
  } as const;
}
