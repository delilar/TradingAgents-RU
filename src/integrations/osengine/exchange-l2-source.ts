// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { z } from "zod";
import { decodeDevelopmentL2, replayExchangeLedger } from "./exchange-ledger.js";

const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
// A reviewed adapter descriptor is part of the shipped implementation, never
// decoded from CLI input. It pins independently verified evidence and data bytes.
// A descriptor is added only after review of the actual exchange coverage,
// exchange decisions/clock receipt, historical identities, and corpus limitations.
type ReviewedL2Binding = {
  ticker: string;
  from: string;
  to: string;
  sourcePath: string;
  sourceSha256: string;
  reviewPath: string;
  reviewSha256: string;
  reviewAuthority: string;
};
// Current data providers did not supply actual L2 history for an eligible reviewed
// interval. Keep the registry empty rather than promoting anonymous trade prints.
export const reviewedDevelopmentL2Bindings: Readonly<Record<string, ReviewedL2Binding>> = Object.freeze({});
const reviewSchema = z.strictObject({
  schema_version: z.literal(1),
  ticker: z.string(),
  from: z.iso.date(),
  to: z.iso.date(),
  source_sha256: z.string(),
  review_authority: z.string(),
  actual_order_acceptance: z.literal(true),
  actual_clock_availability: z.literal(true),
  actual_phase_coverage: z.literal(true),
  actual_order_book_coverage: z.literal(true),
  sequence_coverage: z.literal("CONTIGUOUS_RECORD_SEQUENCE"),
  corporate_coverage: z.enum(["VERIFIED_NONE", "PRESENT"]),
  permits_admission: z.literal(false),
});
const civilDay = (t: string | number) =>
  new Date((typeof t === "number" ? t : Date.parse(t)) + 10800000).toISOString().slice(0, 10);

/** Data and review bytes must match a reviewed binding from the shipped adapter.
 * This parsing verifies the agreement and actual structural completeness. It does
 * not certify the origin of an arbitrary caller-supplied hash or a self-declaration. */
export function reconstructReviewedL2(binding: ReviewedL2Binding, raw: Buffer, reviewBytes: Buffer) {
  if (digest(raw) !== binding.sourceSha256 || digest(reviewBytes) !== binding.reviewSha256)
    throw Error("Reviewed L2 source/review digest mismatch");
  const review = reviewSchema.parse(JSON.parse(reviewBytes.toString("utf8")));
  if (
    review.ticker !== binding.ticker ||
    review.from !== binding.from ||
    review.to !== binding.to ||
    review.source_sha256 !== binding.sourceSha256 ||
    review.review_authority !== binding.reviewAuthority
  )
    throw Error("Reviewed L2 coverage scope mismatch");
  const input = decodeDevelopmentL2(JSON.parse(raw.toString("utf8")));
  const inside = (t: string | number) => civilDay(t) >= binding.from && civilDay(t) <= binding.to;
  if (
    input.corporateEvents !== review.corporate_coverage ||
    !input.decisions.length ||
    input.marks.some((m) => !inside(m.time) || Object.keys(m.prices).some((s) => s !== binding.ticker)) ||
    (input.corporate &&
      (input.corporate.symbol !== binding.ticker ||
        !inside(input.corporate.from) ||
        !inside(input.corporate.to)))
  )
    throw Error("L2 corporate/market scope mismatch");
  for (const d of input.decisions) {
    const f = d.feed,
      c = d.clock;
    if (
      d.symbol !== binding.ticker ||
      c.status !== "READY" ||
      c.acceptedAt === null ||
      c.signalAt === null ||
      !inside(c.acceptedAt) ||
      !inside(c.signalAt) ||
      !inside(d.through) ||
      f.kind !== "L2" ||
      !f.complete ||
      f.tradesComplete !== true ||
      !f.events.length ||
      !inside(f.from) ||
      !inside(f.to) ||
      f.from > c.acceptedAt ||
      f.to < d.through ||
      !f.events.some((e) => e.kind === "BOOK" && e.at < c.acceptedAt!) ||
      f.events.some(
        (e, i) =>
          !inside(e.at) ||
          e.at < f.from ||
          e.at > f.to ||
          (i > 0 && (e.at < f.events[i - 1]!.at || e.seq !== f.events[i - 1]!.seq + 1)),
      )
    )
      throw Error("Unverified L2 sequence, lifecycle or observation coverage");
  }
  const result = replayExchangeLedger(input);
  return { result, review, permits_admission: false };
}
