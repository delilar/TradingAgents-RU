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
  })
  .strict();

type RecordRow = Record<string, unknown>;
type Ask = (...args: Parameters<BuiltinTinvestPost>) => Promise<RecordRow>;
const PAGE_SIZE = 50;

/** Only return selected portfolio fields. The account number and user-defined name stay inside the MCP. */
export function createTinvestPortfolio(ask: Ask, now: () => Date) {
  const aliases = randomBytes(32);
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
      const { account, offset = 0 } = portfolioInput.parse(input);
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
      const positions = rows(response.positions, "positions");
      return {
        status: "ok",
        account: selected.account,
        account_type: selected.type,
        retrieved_at: now().toISOString(),
        valuation_currency: "RUB",
        totals: {
          portfolio: money(response.totalAmountPortfolio),
          shares: money(response.totalAmountShares),
          bonds: money(response.totalAmountBonds),
          funds: money(response.totalAmountEtf),
          currencies: money(response.totalAmountCurrencies),
          futures: money(response.totalAmountFutures),
          options: money(response.totalAmountOptions),
          structured_notes: money(response.totalAmountSp),
        },
        expected_yield_percent: decimal(response.expectedYield),
        position_count: positions.length,
        offset,
        next_offset: offset + PAGE_SIZE < positions.length ? offset + PAGE_SIZE : null,
        positions: positions.slice(offset, offset + PAGE_SIZE).map((row) => ({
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
    },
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
