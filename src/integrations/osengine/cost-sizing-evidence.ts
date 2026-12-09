// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { CostSizingEvidence } from "./arc-cost-sizing.js";
import { getExperimentArtifact } from "./experiment-store.js";
import { nativeMoscowTimestamp, normalizeNativeExecutions } from "./native-equity.js";

const object = z.record(z.string(), z.unknown());
const order = z
  .object({
    order_ref: z.string(),
    position_number_native: z.number(),
    position_ref: z.string(),
    leg: z.enum(["open", "close"]),
    side: z.enum(["Buy", "Sell"]),
    type_order: z.enum(["Market", "Limit"]),
    signal_type_open: z.string().nullable(),
    time_create_native: z.string(),
    price: z.number(),
    lot_size: z.number(),
    requested_native_quantity: z.number(),
    executed_native_quantity: z.number(),
  })
  .passthrough();
const row = z
  .object({
    execution_id: z.string(),
    order_ref: z.string(),
    side: z.enum(["Buy", "Sell"]),
    time_native: z.string(),
    price: z.number(),
    price_step: z.number(),
    native_quantity: z.number(),
    lot_size: z.number(),
  })
  .passthrough();
const observation = z.object({
  date: z.iso.date(),
  time: z.string().regex(/^\d{6}$/),
  prices: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number()]),
});

/** Load facts from immutable archived reports, not from the intended comparison parameters. */
export async function loadCostSizingEvidence(runs: string, id: string): Promise<CostSizingEvidence> {
  const [report, request, provenance, market] = await Promise.all([
    getExperimentArtifact(runs, id, "ostester-report.json"),
    getExperimentArtifact(runs, id, "request.json"),
    getExperimentArtifact(runs, id, "provenance.json"),
    getExperimentArtifact(runs, id, "market-observations.json"),
  ]);
  const req = z
    .object({
      spec: z.object({
        ticker: z.string(),
        from: z.string(),
        to: z.string(),
        timeframe: z.string().optional(),
      }),
      data: z.object({ source: z.string(), board: z.string(), sha256: z.string() }),
    })
    .parse(request);
  const prov = z.object({ strategy_version: z.string(), engine_version: z.string() }).parse(provenance);
  const facts: CostSizingEvidence = {
    report,
    identity: {
      strategyVersion: prov.strategy_version,
      engineVersion: prov.engine_version,
      datasetVersion: `sha256:${req.data.sha256}`,
      ticker: req.spec.ticker,
      timeframe: req.spec.timeframe ?? "Day",
      from: req.spec.from,
      to: req.spec.to,
    },
    moexRubleSharesVerified: false,
    sizingDecisions: [],
    executionInputs: [],
  };
  const m = z
    .object({
      ticker: z.string(),
      sha256: z.string(),
      time_zone: z.literal("Europe/Moscow"),
      timestamp_basis: z.literal("bar_start"),
      candles: z.array(observation),
    })
    .safeParse(market);
  if (
    !m.success ||
    m.data.sha256 !== req.data.sha256 ||
    m.data.ticker !== req.spec.ticker ||
    req.data.source !== "MoexDataServer" ||
    req.data.board !== "TQBR"
  )
    return facts;
  facts.moexRubleSharesVerified = true;
  const raw = z
    .object({
      robots: z.array(z.object({ parameters: z.array(z.object({ name: z.string(), value: z.unknown() })) })),
      tester_settings: z.object({ order_execution_type: z.string(), slippage_to_simple_order: z.number() }),
      execution_export: z.object({ complete: z.literal(true), orders: z.array(order), rows: z.array(row) }),
    })
    .safeParse(report);
  const normalized = normalizeNativeExecutions(report, req.spec.ticker, true);
  if (!raw.success || !normalized.executions || raw.data.robots.length !== 1) return facts;
  const serialized = raw.data.robots[0]!.parameters.find((p) => p.name === "Sizing audit JSON")?.value;
  if (typeof serialized !== "string") return facts;
  let audit: Record<string, unknown>[];
  try {
    audit = z.array(object).max(256).parse(JSON.parse(serialized));
  } catch {
    return facts;
  }
  const orders = raw.data.execution_export.orders;
  for (const actual of orders.filter((o) => o.side === "Buy" && o.leg === "open")) {
    const matches = audit.filter(
      (a) =>
        a.input !== undefined &&
        a.position_number === actual.position_number_native &&
        a.decision_ref === actual.signal_type_open,
    );
    if (matches.length === 1)
      facts.sizingDecisions.push({ order_ref: actual.order_ref, input: matches[0]!.input });
  }
  const fills = new Map(normalized.executions.fills.map((f) => [f.id, f]));
  const bars = new Map(
    m.data.candles.map((b) => [
      nativeMoscowTimestamp(`${b.date}T${b.time.slice(0, 2)}:${b.time.slice(2, 4)}:${b.time.slice(4)}`),
      b,
    ]),
  );
  for (const actual of raw.data.execution_export.rows) {
    const ord = orders.find((o) => o.order_ref === actual.order_ref),
      fill = fills.get(actual.execution_id);
    if (!ord || !fill) continue;
    const signals = audit.filter(
      (a) =>
        a.position_number === ord.position_number_native &&
        (ord.leg === "open"
          ? a.input !== undefined && a.decision_ref === ord.signal_type_open
          : a.kind === "exit"),
    );
    if (signals.length !== 1) continue;
    const signal = signals[0]!,
      context = object.safeParse(
        object.safeParse(signal.input).success ? (signal.input as Record<string, unknown>).context : {},
      );
    const signalTime =
      ord.leg === "open" ? (context.success ? context.data.decision_at : undefined) : signal.decision_at;
    if (typeof signalTime !== "string" || typeof signal.decision_ref !== "string") continue;
    const tradeTime = nativeMoscowTimestamp(actual.time_native),
      bar = bars.get(tradeTime);
    let reference: number | null = null;
    if (bar && raw.data.tester_settings.order_execution_type === "Intersection") {
      if (ord.type_order === "Market") reference = bar.prices[0];
      else if (ord.side === "Buy" && ord.price > bar.prices[2])
        reference = Math.min(ord.price, bar.prices[0]);
      else if (ord.side === "Sell" && ord.price < bar.prices[1])
        reference = Math.max(ord.price, bar.prices[0]);
    }
    facts.executionInputs.push({
      signal: { id: signal.decision_ref, time: signalTime },
      order: {
        id: ord.order_ref,
        signal_id: signal.decision_ref,
        time: nativeMoscowTimestamp(ord.time_create_native),
        type: ord.type_order,
        side: ord.side,
        limit_price: ord.type_order === "Limit" ? ord.price : null,
      },
      trade: {
        id: actual.execution_id,
        parent_order_id: ord.order_ref,
        time: tradeTime,
        side: fill.side,
        quantity_shares: fill.quantity,
        price: fill.price,
        native_fee: fill.commission,
        fee_provenance: "DERIVED_ENGINE_MODEL_RECONCILED",
      },
      reference:
        reference === null
          ? null
          : {
              price: reference,
              time: tradeTime,
              source: "ACTUAL_MATCHED_NATIVE_CANDLE",
              quantity_unit_verified: true,
              money_per_price_unit: 1,
            },
      baseline: {
        steps: ord.type_order === "Market" ? 0 : raw.data.tester_settings.slippage_to_simple_order,
        proof: ord.type_order === "Market" ? "PINNED_CANDLE_MARKET_ZERO" : "MATCHED_NATIVE_LIMIT_CONFIG",
        engine_sha256: prov.engine_version.split("sha256:").at(-1),
      },
      tick_size: actual.price_step,
      target_slippage_steps: 0,
      target_commission_fraction: 0,
    });
  }
  return facts;
}
