// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type {
  ExactPosition,
  ReplayDividend,
  ReplayQuote,
  ReplayRebase,
  ReplayTrade,
} from "./allocation-replay.js";
import { arcFingerprint } from "./arc-fingerprint.js";
import { reconstructV4Corporate } from "./final-v4-corporate.js";
import { trustedFinalV4Receipt, v4MarketEvidence } from "./final-v4-trust.js";
import { nativeMoscowTimestamp } from "./native-equity.js";
import { marketIdentity } from "./osdata-market-evidence.js";

const whole = z.number().int().positive();
const cost = z.number().nonnegative();
const text = z.string().min(1);
const local = z.iso
  .datetime({ local: true })
  .refine(
    (t) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.0{1,7})?$/.test(t),
    "Whole-second native chronology required",
  )
  .transform((t) => t.slice(0, 19));
const rowKey = {
  position_ref: text,
  order_ref: text,
  position_symbol: text,
  side: z.enum(["Buy", "Sell"]),
  leg: z.enum(["open", "close"]),
  quantity_unit: z.literal("NATIVE_TESTER_LOTS"),
  lot_size: whole,
  money_per_price_unit: z.literal(1),
  bot_name: text,
  position_number_native: whole,
  order_number_user_native: whole,
  order_number_market_native: text,
};
const rowSchema = z.object({
  ...rowKey,
  execution_id: text,
  symbol: text,
  time_native: local,
  native_quantity: whole,
  signed_native_quantity: z.number().int().optional(),
  shares_quantity: whole,
  signed_shares_quantity: z.number().int().optional(),
  instrument_quantity: whole.optional(),
  price: z.number().positive(),
  trade_parent_order_native: text,
  trade_position_native: text,
  trade_number_native: text,
});
const orderSchema = z.object({
  ...rowKey,
  state: z.literal("Done"),
  security_type: z.literal("Stock"),
  security_lot_size: whole,
  time_create_native: local,
  requested_native_quantity: whole,
  executed_native_quantity: whole,
  requested_shares_quantity: whole,
  executed_shares_quantity: whole,
});
const reportSchema = z.object({
  cash_flows: z.array(z.unknown()).length(0),
  tester_settings: z.object({
    engine_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    tester_data_type: z.literal("Candle"),
    time_start: local,
    time_end: local,
    start_portfolio: z.number().positive(),
    slippage_to_simple_order: cost,
    slippage_to_stop_order: cost,
  }),
  execution_export: z.object({
    schema_version: z.literal(1),
    provenance: z.literal("OSENGINE_MYTRADES"),
    complete: z.literal(true),
    orders_provenance: z.literal("NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED"),
    cash_flows: z.array(z.unknown()).length(0),
    issues: z.array(z.unknown()).length(0),
    engine_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    tester_data_type: z.literal("Candle"),
    cutoff_native: local,
    requested_end_native: local,
    rows: z.array(rowSchema).min(2),
    orders: z.array(orderSchema).min(2),
    position_commissions: z.array(
      z.object({
        position_ref: text,
        number: whole,
        bot_name: text,
        symbol: text,
        position_state: z.literal("Done"),
        open_native_quantity: z.literal(0),
        max_native_quantity: whole,
        commission_type: z.enum(["Percent", "None"]),
        commission_value: cost,
        position_commission_total: cost,
        security_type: z.literal("Stock"),
        money_per_price_unit: z.literal(1),
      }),
    ),
  }),
  positions: z.array(
    z.object({
      number: whole,
      bot_name: text,
      security_name: text,
      state: z.literal("Done"),
      direction: z.literal("Long"),
      open_time: local,
      close_time: local,
      entry_price: z.number().positive(),
      close_price: z.number().positive(),
      volume: whole,
      profit_abs: z.number(),
      commission: cost,
    }),
  ),
  statistics_full: z.object({ profit_abs: z.number(), commission: cost }),
});
const archiveSchema = z.object({
  run: z.string().regex(/^ta_[0-9a-f]{32}$/),
  request: z.object({
    strategy: text,
    data: z.unknown(),
    spec: z
      .object({
        ticker: text,
        timeframe: z.literal("Day"),
        from: z.iso.date(),
        to: z.iso.date(),
        capital: z.number().positive(),
        commission_percent: cost,
        slippage_steps: z.number().int().nonnegative(),
      })
      .passthrough(),
  }),
  dataset: z.object({
    sha256: z.string(),
    source: z.literal("MoexDataServer"),
    board: z.literal("TQBR"),
    ticker: text,
    timeframe: z.literal("Day"),
    corporate_adjustments: z.literal("not_applied"),
    requested_from: z.iso.date(),
    requested_to: z.iso.date(),
    quality: z.object({ market_metadata: z.object({ listing: z.object({ identity: marketIdentity }) }) }),
  }),
  provenance: z.object({
    strategy_version: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    engine_version: z.string().regex(/\+sha256:[a-f0-9]{64}$/),
    mcp_api_version: z.literal("V2"),
  }),
  report: reportSchema,
  market: z.object({
    candles: z.array(
      z.object({
        date: z.iso.date(),
        prices: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number().int().nonnegative()]),
      }),
    ),
  }),
});
const moscow = (stamp: string) => {
  const t = Date.parse(stamp);
  if (t % 1000 !== 0 || /\.\d*[1-9]/.test(stamp)) throw Error("Subsecond event chronology unsupported");
  return new Date(t + 10800000).toISOString().slice(0, 19);
};
function indexed<T>(items: T[], key: (v: T) => string) {
  const result = new Map(items.map((item) => [key(item), item]));
  if (result.size !== items.length) throw Error("Duplicate signed archive identity");
  return result;
}
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-8, Math.abs(b) * 1e-10);
const cash = { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" } as const;
export const signedPortfolioInterval = z.strictObject({
  receipt: v4MarketEvidence,
  archive: z.record(z.string(), z.unknown()),
});

/** Read-only bounded adapter. The signed digest covers original native orders, MyTrades,
 * aggregate fee report, dataset, strategy, engine and market snapshot before Zod selects fields. */
export function readTestOnlyPortfolioInterval(
  raw: z.infer<typeof signedPortfolioInterval>,
  protocol: string,
  candidate: string,
  evaluation: boolean,
) {
  const { receipt } = raw,
    body = receipt.body,
    proof = body.portfolio_execution;
  if (
    !proof ||
    !trustedFinalV4Receipt(receipt, "TEST_ONLY") ||
    body.protocol_hash !== protocol ||
    body.candidate_id !== candidate ||
    arcFingerprint(raw.archive) !== proof.archive_hash
  )
    throw Error("Signed v4 portfolio archive, classification or protocol is unverified");
  const a = archiveSchema.parse(raw.archive),
    spec = a.request.spec,
    instrument = spec.ticker,
    identity = a.dataset.quality.market_metadata.listing.identity;
  if (
    (evaluation ? body.evaluation_run !== a.run : body.evaluation_run !== undefined) ||
    a.dataset.ticker !== instrument ||
    a.dataset.requested_from !== spec.from ||
    a.dataset.requested_to !== spec.to ||
    moscow(body.cutoff) !== spec.to + "T23:59:59" ||
    body.marks.some((m) => moscow(m.time) !== moscow(m.bar_start).slice(0, 10) + "T23:59:59")
  )
    throw Error("Signed daily valuation bounds or evaluation run mismatch");
  const ex = a.report.execution_export,
    symbol = instrument + ".txt";
  const settings = a.report.tester_settings;
  if (
    arcFingerprint(a.request.data) !== arcFingerprint(raw.archive.dataset) ||
    settings.time_start !== moscow(body.period_from) ||
    settings.time_end !== moscow(body.cutoff) ||
    ex.cutoff_native !== settings.time_end ||
    ex.requested_end_native !== settings.time_end ||
    settings.start_portfolio !== spec.capital ||
    settings.slippage_to_simple_order !== spec.slippage_steps ||
    settings.slippage_to_stop_order !== spec.slippage_steps ||
    settings.engine_sha256 !== ex.engine_sha256 ||
    !a.provenance.engine_version.endsWith("+sha256:" + settings.engine_sha256)
  )
    throw Error("Native engine, run settings, cutoff or archived dataset differs from the signed scope");
  const lots = indexed(proof.dated_lots, (x) => x.date),
    liquidity = indexed(proof.liquidity, (x) => x.execution_id),
    orders = indexed(ex.orders, (x) => x.order_ref),
    meta = indexed(ex.position_commissions, (x) => x.position_ref),
    journal = indexed(a.report.positions, (x) => JSON.stringify([x.number, x.bot_name, x.security_name])),
    market = indexed(a.market.candles, (x) => x.date);
  indexed(ex.rows, (x) => x.execution_id);
  indexed(ex.rows, (x) => x.order_ref);
  indexed(ex.rows, (x) => JSON.stringify([x.order_number_market_native, x.trade_number_native]));
  indexed(ex.orders, (x) => JSON.stringify([x.bot_name, x.order_number_user_native]));
  indexed(ex.orders, (x) => x.order_number_market_native);
  indexed(ex.position_commissions, (x) => JSON.stringify([x.number, x.bot_name, x.symbol]));
  if (
    orders.size !== ex.rows.length ||
    liquidity.size !== ex.rows.length ||
    journal.size !== meta.size ||
    lots.size !== market.size ||
    [...market.keys()].some((d) => !lots.has(d))
  )
    throw Error("Incomplete dated lots, orders, executions, position or liquidity proof");
  const groups = new Map<string, typeof ex.rows>();
  for (const row of ex.rows) {
    const rows = groups.get(row.position_ref) ?? [];
    rows.push(row);
    groups.set(row.position_ref, rows);
  }
  if (groups.size !== meta.size) throw Error("Incomplete position coverage");
  const trades: ReplayTrade[] = [],
    positions: ExactPosition[] = [];
  const fills: { id: string; time: string; quantity: number; price: number; fee: number }[] = [];
  const dividends: ReplayDividend[] = [],
    rebases: ReplayRebase[] = [];
  for (const e of body.events) {
    if (e.kind === "DIVIDEND" && e.net_per_share !== null && e.payment_at !== null)
      dividends.push({
        instrument,
        id: e.id,
        entitlement: moscow(e.entitlement_at),
        payment: moscow(e.payment_at),
        net_per_share: e.net_per_share,
      });
    else if (e.kind === "SPLIT" || e.kind === "CONSOLIDATION")
      rebases.push({
        instrument,
        id: e.id,
        effective: moscow(e.effective_at),
        new_shares: e.new_shares,
        old_shares: e.old_shares,
      });
    else throw Error("Unsupported corporate action or incomplete cash entitlement");
  }
  rebases.sort((l, r) => l.effective.localeCompare(r.effective));
  const confirmedVolumes: {
    date: string;
    time: string;
    observed: string;
    available: string;
    volume: number;
  }[] = [];
  let totalFees = 0,
    totalProfit = 0;
  for (const [ref, rows] of groups) {
    const m = meta.get(ref),
      entry = rows.find((r) => r.side === "Buy"),
      exit = rows.find((r) => r.side === "Sell");
    if (
      !m ||
      m.symbol !== symbol ||
      rows.length !== 2 ||
      !entry ||
      !exit ||
      entry.time_native >= exit.time_native
    )
      throw Error("Only a complete ordered buy and sell MyTrade pair per long position is supported");
    const pos = journal.get(JSON.stringify([m.number, m.bot_name, symbol]));
    if (
      !pos ||
      pos.open_time !== entry.time_native ||
      pos.close_time !== exit.time_native ||
      pos.entry_price !== entry.price ||
      pos.close_price !== exit.price
    )
      throw Error("Native journal timestamps or prices disagree with its executed MyTrades");
    if (
      pos.volume !== entry.native_quantity ||
      m.max_native_quantity !== entry.native_quantity ||
      (m.commission_type === "None" && m.commission_value !== 0) ||
      !near(m.commission_value, spec.commission_percent)
    )
      throw Error("Native commission basis or position identity is unverified");
    const leg = (r: typeof entry) => {
      const o = orders.get(r.order_ref),
        v = liquidity.get(r.execution_id),
        date = r.time_native.slice(0, 10),
        lot = lots.get(date)?.shares_per_lot;
      if (
        !o ||
        !v ||
        !lot ||
        r.position_symbol !== symbol ||
        r.symbol !== symbol ||
        r.bot_name !== m.bot_name ||
        r.position_number_native !== m.number ||
        r.trade_position_native !== String(m.number) ||
        r.trade_parent_order_native !== r.order_number_market_native ||
        Object.keys(rowKey).some((k) => r[k as keyof typeof rowKey] !== o[k as keyof typeof rowKey]) ||
        r.leg !== (r.side === "Buy" ? "open" : "close") ||
        (r.signed_native_quantity !== undefined &&
          r.signed_native_quantity !== (r.side === "Buy" ? 1 : -1) * r.native_quantity) ||
        (r.signed_shares_quantity !== undefined &&
          r.signed_shares_quantity !== (r.side === "Buy" ? 1 : -1) * r.shares_quantity) ||
        o.time_create_native >= r.time_native ||
        lot !== r.lot_size ||
        lot !== o.security_lot_size ||
        lots.get(o.time_create_native.slice(0, 10))?.shares_per_lot !== lot ||
        r.shares_quantity !== r.native_quantity * lot ||
        (r.instrument_quantity !== undefined && r.instrument_quantity !== r.shares_quantity) ||
        o.requested_native_quantity !== r.native_quantity ||
        o.executed_native_quantity !== r.native_quantity ||
        o.requested_shares_quantity !== r.shares_quantity ||
        o.executed_shares_quantity !== r.shares_quantity
      )
        throw Error("MyTrade does not reconcile to its original dated order, quantity and lot");
      const observed = moscow(v.observed_at),
        available = moscow(v.available_at);
      if (
        observed.slice(0, 10) !== date ||
        observed > available ||
        available >= r.time_native ||
        v.cumulative_session_shares > market.get(date)!.prices[4]
      )
        throw Error("Pre-fill observed session volume is unverified");
      confirmedVolumes.push({
        date,
        time: r.time_native,
        observed,
        available,
        volume: v.cumulative_session_shares,
      });
      const fee = (r.shares_quantity * r.price * m.commission_value) / 100;
      const id = candidate + "/" + r.execution_id;
      fills.push({
        id,
        time: nativeMoscowTimestamp(r.time_native),
        quantity: (r.side === "Buy" ? 1 : -1) * r.shares_quantity,
        price: r.price,
        fee,
      });
      return { id, shares: r.shares_quantity, lot, fee, before_volume: v.cumulative_session_shares };
    };
    const open = leg(entry),
      close = leg(exit);
    let shares = BigInt(open.shares);
    for (const e of rebases) {
      if (e.effective <= entry.time_native || e.effective >= exit.time_native) continue;
      const numerator = shares * BigInt(e.new_shares);
      if (numerator % BigInt(e.old_shares) !== 0n) throw Error("Fractional native rebase is unsupported");
      shares = numerator / BigInt(e.old_shares);
    }
    const pnl = close.shares * exit.price - open.shares * entry.price - close.fee - open.fee;
    if (
      shares !== BigInt(close.shares) ||
      !near(m.position_commission_total, open.fee + close.fee) ||
      !near(pos.commission, m.position_commission_total) ||
      !near(pos.profit_abs, pnl)
    )
      throw Error("Rebased exit quantity, per-leg fee or native journal PnL does not reconcile");
    totalFees += open.fee + close.fee;
    totalProfit += pnl;
    positions.push({ open, close });
    trades.push({
      id: candidate,
      instrument,
      sector: proof.sector,
      open: entry.time_native,
      close: exit.time_native,
      entry_price: entry.price,
      exit_price: exit.price,
      cost_per_share: 0,
      lot_size: open.lot,
    });
  }
  confirmedVolumes.sort((a, b) => a.time.localeCompare(b.time));
  if (
    confirmedVolumes.some(
      (v, i) =>
        i > 0 &&
        v.date === confirmedVolumes[i - 1]!.date &&
        (v.volume < confirmedVolumes[i - 1]!.volume ||
          v.observed < confirmedVolumes[i - 1]!.observed ||
          v.available < confirmedVolumes[i - 1]!.available),
    )
  )
    throw Error("Nonmonotonic cumulative session liquidity evidence");
  if (
    !near(totalFees, a.report.statistics_full.commission) ||
    !near(totalProfit, a.report.statistics_full.profit_abs)
  )
    throw Error("Native report totals do not reconcile");
  const reconstructed = reconstructV4Corporate(
    receipt,
    raw.archive.market,
    {
      ...spec,
      classification: "TEST_ONLY",
      protocolHash: protocol,
      candidateId: candidate,
      ...(evaluation ? { evaluationRun: a.run } : {}),
      datasetHash: a.dataset.sha256,
      archivedIdentity: identity,
      cutoff: body.cutoff,
    },
    fills,
    cash,
  );
  if (
    reconstructed.status !== "COMPUTED" ||
    !reconstructed.strategy?.points ||
    !reconstructed.marks ||
    !reconstructed.receipt_hash
  )
    throw Error("Signed raw total-return reconstruction failed: " + reconstructed.reason);
  const corporate = {
    identity,
    from: body.period_from,
    to: body.cutoff,
    price_basis: body.price_basis,
    coverage: {
      identity,
      from: body.period_from,
      to: body.cutoff,
      status: "COMPLETE" as const,
      source_ref: reconstructed.receipt_hash,
    },
    marks: reconstructed.marks,
    events: body.events,
  };
  const quotes: ReplayQuote[] = reconstructed.marks.map((m) => {
    const date = moscow(m.time).slice(0, 10);
    return { instrument, date, close: m.price, volume_shares: market.get(date)!.prices[4] };
  });
  const { from, to, ...parameters } = spec;
  return {
    run: a.run,
    from,
    to,
    capital: spec.capital,
    instrument,
    receipt_hash: reconstructed.receipt_hash,
    strategy_key: arcFingerprint([parameters, a.provenance, a.request.strategy, identity, proof.sector]),
    points: reconstructed.strategy.points,
    corporate,
    dividends,
    rebases,
    positions,
    trades,
    quotes,
  };
}
