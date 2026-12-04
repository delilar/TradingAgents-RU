// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { BuiltinTinvestError, type BuiltinTinvestPost } from "./tinvest-http.js";

export const portfolioInput = z
  .object({
    account: z
      .string()
      .regex(/^acct_[a-f0-9]{32}$/)
      .optional(),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    snapshot: z
      .string()
      .regex(/^pf_[a-f0-9]{32}$/)
      .optional(),
  })
  .strict();

type RecordRow = Record<string, unknown>;
type Ask = (...args: Parameters<BuiltinTinvestPost>) => Promise<RecordRow>;
const PAGE_SIZE = 50;
const SNAPSHOT_TTL_MS = 5 * 60_000;
const SNAPSHOT_LIMIT = 4;
type Snapshot = ReturnType<typeof snapshotOf>;

/** Only return selected portfolio fields. The account number and user-defined name stay inside the MCP. */
export function createTinvestPortfolio(ask: Ask, now: () => Date) {
  const aliases = randomBytes(32);
  const snapshots = new Map<string, Snapshot>();
  const accounts = async (signal?: AbortSignal) => {
    const response = await ask("UsersService/GetAccounts", { status: "ACCOUNT_STATUS_OPEN" }, signal);
    const visible = new Map<
      string,
      { id: string; account: string; type: string | null; suffix: string | null }
    >();
    for (const row of rows(response.accounts, "accounts")) {
      if (
        (row.status !== undefined && row.status !== "ACCOUNT_STATUS_OPEN" && row.status !== 2) ||
        row.accessLevel === "ACCOUNT_ACCESS_LEVEL_NO_ACCESS" ||
        row.accessLevel === 3
      )
        continue;
      if (typeof row.id !== "string" || !row.id.trim()) throw malformed("account ID");
      const account = `acct_${createHmac("sha256", aliases).update(row.id).digest("hex").slice(0, 32)}`;
      const suffix = /^\d{8,}$/.test(row.id) ? row.id.slice(-4) : null;
      visible.set(account, { id: row.id, account, type: identifier(row.type), suffix });
    }
    return [...visible.values()];
  };

  return {
    async getAccounts(signal?: AbortSignal) {
      return {
        accounts: (await accounts(signal)).map(({ account, type, suffix }) => ({ account, type, suffix })),
      };
    },
    async getPortfolio(input: z.input<typeof portfolioInput>, signal?: AbortSignal) {
      const { account, offset = 0, snapshot } = portfolioInput.parse(input);
      signal?.throwIfAborted();
      for (const [key, value] of snapshots) {
        if (now().getTime() - Date.parse(value.retrieved_at) >= SNAPSHOT_TTL_MS) snapshots.delete(key);
      }
      if (snapshot || offset > 0) {
        const cached = snapshot
          ? snapshots.get(snapshot)
          : [...snapshots.values()].reverse().find((value) => value.account === account);
        if (!cached || (account && cached.account !== account))
          return {
            status: "snapshot_unavailable",
            message:
              "Request a new first page, then pass its snapshot and next_offset together. Do not combine pages of different snapshots.",
          };
        return pageOf(cached, offset);
      }
      const available = await accounts(signal);
      const selected = account ? available.find((row) => row.account === account) : available[0];
      if (!available.length)
        return { status: "no_accounts", message: "This token sees no active investment accounts." };
      if (!account && available.length > 1)
        return {
          status: "choose_account",
          accounts: available.map(({ account, type, suffix }) => ({ account, type, suffix })),
          message: "Ask the user which account to read. No portfolio was fetched.",
        };
      if (!selected)
        return {
          status: "unknown_account",
          message: "List accounts again. References are scoped to the current application run.",
        };
      if (selected.type === "ACCOUNT_TYPE_INVEST_BOX")
        return {
          status: "unsupported_account",
          message: "T-Invest GetPortfolio does not support Invest Box.",
        };

      const response = await ask(
        "OperationsService/GetPortfolio",
        { accountId: selected.id, currency: "RUB" },
        signal,
      );
      if (response.accountId !== selected.id) throw malformed("portfolio account");
      const fresh = snapshotOf(response, selected, now());
      snapshots.set(fresh.snapshot, fresh);
      if (snapshots.size > SNAPSHOT_LIMIT) {
        const oldest = snapshots.keys().next().value;
        if (oldest !== undefined) snapshots.delete(oldest);
      }
      return pageOf(fresh, 0);
    },
  };
}

function snapshotOf(response: RecordRow, selected: { account: string; type: string | null }, time: Date) {
  const totals = {
    portfolio: money(response.totalAmountPortfolio),
    shares: money(response.totalAmountShares),
    bonds: money(response.totalAmountBonds),
    funds: money(response.totalAmountEtf),
    currencies: money(response.totalAmountCurrencies),
    futures: money(response.totalAmountFutures),
    options: money(response.totalAmountOptions),
    structured_notes: money(response.totalAmountSp),
  };
  const { portfolio, ...categories } = totals;
  const denominator = portfolio?.currency === "RUB" ? Number(portfolio.amount) : null;
  const amounts = Object.fromEntries(
    Object.entries(categories).map(([category, value]) => [
      category,
      value?.currency === "RUB" ? Number(value.amount) : null,
    ]),
  );
  const allocation = Object.fromEntries(
    Object.entries(amounts).map(([category, value]) => [
      category,
      denominator !== null && denominator > 0 && value !== null
        ? Math.round((value / denominator) * 10_000) / 100
        : null,
    ]),
  );
  return {
    account: selected.account,
    account_type: selected.type,
    snapshot: `pf_${randomBytes(16).toString("hex")}`,
    retrieved_at: time.toISOString(),
    valuation_currency: "RUB",
    portfolio_value_rub_number: denominator,
    allocation_percent_rounded: allocation,
    category_values_rub_number: amounts,
    available_cash: null,
    accounting_notes:
      "Allocation uses broker totals independently; categories need not add to 100%. Missing totals and available cash are unknown. Currencies and money-market funds do not establish cash available to trade.",
    totals,
    expected_yield_percent: decimal(response.expectedYield),
    positions: rows(response.positions, "positions").map((row) => ({
      ticker: identifier(row.ticker),
      class_code: identifier(row.classCode),
      figi: identifier(row.figi),
      instrument_uid: identifier(row.instrumentUid),
      type: identifier(row.instrumentType),
      quantity_units: decimal(row.quantity),
      average_price: money(row.averagePositionPrice),
      current_price: money(row.currentPrice),
      accrued_interest: money(row.currentNkd),
    })),
  };
}

function pageOf({ positions, snapshot, account, ...figures }: Snapshot, offset: number) {
  return {
    status: "ok",
    snapshot,
    account,
    offset,
    next_offset: offset + PAGE_SIZE < positions.length ? offset + PAGE_SIZE : null,
    position_count: positions.length,
    ...figures,
    positions: positions.slice(offset, offset + PAGE_SIZE),
  };
}

function malformed(what: string): BuiltinTinvestError {
  return new BuiltinTinvestError("unavailable", `T-Invest returned malformed ${what}`);
}

function rows(value: unknown, what: string): RecordRow[] {
  if (value === undefined) return []; // ProtoJSON may omit empty repeated fields.
  if (!Array.isArray(value) || !value.every(isRecord)) throw malformed(what);
  return value;
}

function identifier(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_.@-]{1,128}$/.test(value) ? value : null;
}

/** Exact decimal strings preserve int64 units, sign and nanos independently of JavaScript rounding. */
function decimal(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const units = value.units ?? 0;
  const nano = value.nano ?? 0;
  if (
    !(
      (typeof units === "string" && /^-?\d{1,19}$/.test(units)) ||
      (typeof units === "number" && Number.isSafeInteger(units))
    ) ||
    typeof nano !== "number" ||
    !Number.isInteger(nano) ||
    Math.abs(nano) >= 1_000_000_000
  )
    return null;
  const scaled = BigInt(units) * 1_000_000_000n + BigInt(nano);
  const absolute = scaled < 0n ? -scaled : scaled;
  const fraction = String(absolute % 1_000_000_000n)
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${scaled < 0n ? "-" : ""}${absolute / 1_000_000_000n}${fraction ? `.${fraction}` : ""}`;
}

function money(value: unknown): { amount: string; currency: string } | null {
  if (!isRecord(value) || typeof value.currency !== "string" || !/^[A-Za-z]{3}$/.test(value.currency))
    return null;
  const amount = decimal(value);
  return amount === null ? null : { amount, currency: value.currency.toUpperCase() };
}
