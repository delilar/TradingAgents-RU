// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { type ClockInput, EXCHANGE_EVENT_MODEL, instant } from "./exchange-clock.js";
import { orderSchema } from "./exchange-replay.js";
import { executionCost } from "./quant-foundation.js";

export const PRINT_PARTICIPATION_MODEL = "OBSERVED_PRINT_PARTICIPATION_V1";
export const printBucketSchema = z
  .strictObject({
    start: instant,
    end: instant,
    rows: z.number().int().nonnegative(),
    volumeLots: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    lowTicks: z.number().int().positive().nullable(),
    highTicks: z.number().int().positive().nullable(),
  })
  .refine(
    (x) =>
      x.end - x.start === 60000 &&
      (x.rows === 0
        ? x.volumeLots === 0 && x.lowTicks === null && x.highTicks === null
        : x.volumeLots >= x.rows && x.lowTicks !== null && x.highTicks !== null && x.lowTicks <= x.highTicks),
    "Invalid complete-minute observation",
  );
export type PrintBucket = z.infer<typeof printBucketSchema>;
type Order = z.input<typeof orderSchema>;

/** Separate sensitivity basis. No visible liquidity, actual acceptance, or exchange fill is asserted. */
export function replayPrintParticipation(clock: ClockInput, raw: PrintBucket, order: Order, through: number) {
  const bucket = printBucketSchema.parse(raw);
  order = orderSchema.parse(order);
  const fills: {
    at: number;
    seq: number;
    levelId: string;
    referenceTicks: number;
    fillTicks: number;
    lots: number;
    shares: number;
    price: number;
    commission: number;
    slippage: number;
    basis: "MODELED_PRINT_PARTICIPATION";
  }[] = [];
  const result = (status: "UNDETERMINED" | "FILLED", reason: string | null) => ({
    model: EXCHANGE_EVENT_MODEL,
    execution_variant: PRINT_PARTICIPATION_MODEL,
    status,
    reason,
    fills,
    remainingLots: status === "FILLED" ? 0 : order.lots,
    stateAt: status === "FILLED" ? bucket.end : null,
    expiresAt: bucket.end,
    permits_admission: false as const,
    basis: "COUNTERFACTUAL_WORST_OBSERVED_PRINT" as const,
  });
  // Scheduled event protocol; quote availability/actual venue acceptance deliberately not certified.
  const bar = clock.signalBar;
  const sequence = [
    bar?.end,
    clock.finalizedAt,
    clock.availableAt,
    clock.signalAt,
    clock.submittedAt,
    clock.acceptedAt,
  ];
  if (
    clock.fullDayPhasesVerified !== false ||
    !bar ||
    bar.end <= bar.start ||
    sequence.some((v) => typeof v !== "number") ||
    sequence.some((v, i) => i > 0 && v! < sequence[i - 1]!) ||
    clock.acceptedAt !== bucket.start ||
    through !== bucket.end ||
    bar.end >= bucket.start ||
    order.type !== "MARKET" ||
    order.acceptedSeq !== undefined
  )
    return result("UNDETERMINED", "INVALID_MODELED_PRINT_TIMELINE");
  if (!bucket.rows || order.lots > Math.floor(bucket.volumeLots * 0.01))
    return result("UNDETERMINED", "PRINT_PARTICIPATION_CAP");
  const referenceTicks = (order.side === "BUY" ? bucket.highTicks : bucket.lowTicks)!;
  const fillTicks = referenceTicks + (order.side === "BUY" ? order.slippageSteps : -order.slippageSteps);
  const shares = order.lots * order.lotSize;
  if (fillTicks <= 0 || !Number.isSafeInteger(fillTicks) || !Number.isSafeInteger(shares))
    return result("UNDETERMINED", "INVALID_MODELED_PRICE_OR_SIZE");
  const cost = executionCost({
    price: referenceTicks * order.tickSize,
    quantity: order.side === "BUY" ? shares : -shares,
    tick_size: order.tickSize,
    slippage_steps: order.slippageSteps,
    commission_fraction: order.commissionFraction,
  });
  fills.push({
    at: bucket.end,
    seq: bucket.start,
    levelId: "print-window-" + bucket.start,
    referenceTicks,
    fillTicks,
    lots: order.lots,
    shares,
    price: cost.fill_price,
    commission: cost.commission,
    slippage: cost.slippage,
    basis: "MODELED_PRINT_PARTICIPATION",
  });
  return result("FILLED", null);
}
