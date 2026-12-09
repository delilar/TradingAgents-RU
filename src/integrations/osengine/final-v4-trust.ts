// SPDX-License-Identifier: Apache-2.0
import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { corporateLedgerInput } from "./osdata-corporate-ledger.js";
import { marketIdentity } from "./osdata-market-evidence.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const stamp = z.iso.datetime({ offset: true });
const refs = z
  .array(z.strictObject({ issuer: z.string().min(1), document: z.string().min(1), sha256: digest }))
  .min(1);
const scope = z.enum(["TEST_ONLY", "RESEARCH"]);
const envelope = <T extends z.ZodType>(body: T) =>
  z.strictObject({
    authority: z.string().min(1),
    body,
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  });

export const v4Preparation = envelope(
  z.strictObject({
    kind: z.literal("FINAL_V4_PREPARATION"),
    classification: scope,
    protocol_commitment: digest,
    trial_registry_hash: digest,
    trial_panel_hash: digest,
    applicable_model: z.literal("INDEPENDENT_PREDECLARED_TRIALS_AND_PSR_OBSERVATIONS_V1"),
    sources: refs,
  }),
);

const tax = z.strictObject({
  event_id: z.string().min(1),
  gross_per_share: z.number().finite().nonnegative(),
  tax_fraction: z.number().finite().min(0).max(1),
  rounding: z.literal("NET_PER_SHARE_NO_ROUNDING"),
  basis: z.string().min(1),
  payment_basis: z.literal("VERIFIED_RECEIPT_OR_UNPAID_RECEIVABLE"),
});
export const v4MarketEvidence = envelope(
  z.strictObject({
    kind: z.literal("FINAL_V4_MARKET"),
    classification: scope,
    protocol_hash: digest,
    candidate_id: z.string().min(1),
    identity: marketIdentity,
    dataset_hash: digest,
    market_snapshot_hash: digest,
    period_from: stamp,
    cutoff: stamp,
    periods_per_year: z.number().finite().positive(),
    marks: z
      .array(corporateLedgerInput.shape.marks.element.extend({ bar_start: stamp, bar_close: stamp }))
      .min(1),
    evaluation_run: z
      .string()
      .regex(/^ta_[0-9a-f]{32}$/)
      .optional(),
    price_basis: z.literal("RAW_UNADJUSTED"),
    coverage_method: z.literal("INDEPENDENT_COMPLETE_REGISTRY_AND_SESSION_RECONCILIATION"),
    events: corporateLedgerInput.shape.events,
    taxes: z.array(tax),
    portfolio_execution: z
      .strictObject({
        model: z.literal("DATED_MYTRADES_SHARED_CASH_V2"),
        currency: z.literal("RUB"),
        volume_unit: z.literal("SHARES"),
        archive_hash: digest,
        sector: z.string().trim().min(1).max(80),
        dated_lots: z
          .array(z.strictObject({ date: z.iso.date(), shares_per_lot: z.number().int().positive() }))
          .min(1),
        liquidity: z.array(
          z.strictObject({
            execution_id: z.string().min(1),
            observed_at: stamp,
            available_at: stamp,
            cumulative_session_shares: z.number().int().nonnegative(),
          }),
        ),
      })
      .optional(),
    sources: refs,
  }),
);
type Receipt = z.infer<typeof v4Preparation> | z.infer<typeof v4MarketEvidence>;

// The fixture authority can only authenticate TEST_ONLY evidence. Its private key
// is deliberately public in tests to make the trust boundary reproducible.
// Production authorities must be configured by reviewed application releases,
// separate from protocol/evidence input. No approved RESEARCH key exists yet.
const approvedAuthorities: readonly {
  id: string;
  classification: "TEST_ONLY" | "RESEARCH";
  publicKeyDer: string;
}[] = [
  {
    id: "TEST_ONLY_ED25519_FIXTURE_V1",
    classification: "TEST_ONLY",
    publicKeyDer: "MCowBQYDK2VwAyEAQwRr/kCSs+lJlOraFdzCDYqqB7ZY/TlU644O+4vcpd4=",
  },
];

export function trustedFinalV4Receipt(receipt: Receipt, classification: "TEST_ONLY" | "RESEARCH") {
  if (receipt.body.classification !== classification) return false;
  const authority = approvedAuthorities.find(
    (a) => a.id === receipt.authority && a.classification === classification,
  );
  if (!authority) return false;
  try {
    const key = createPublicKey({
      key: Buffer.from(authority.publicKeyDer, "base64"),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      Buffer.from("TradingAgents/FINAL-V4/" + arcFingerprint(receipt.body), "utf8"),
      key,
      Buffer.from(receipt.signature, "base64"),
    );
  } catch {
    return false;
  }
}

export function v4ProtocolCommitment(protocol: Record<string, unknown>) {
  const { v4_preparation: _receipt, ...body } = protocol;
  return arcFingerprint(body);
}
