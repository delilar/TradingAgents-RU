// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { finalTrialEvidence } from "./final-policy.js";
import { statisticalMoments } from "./final-statistical-evidence.js";
import { trustedFinalV4Receipt, v4Preparation, v4ProtocolCommitment } from "./final-v4-trust.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const snapshotSchema = z.object({
  version: z.literal(3),
  diagnostics: z.object({
    classification: z.enum(["TEST_ONLY", "RESEARCH"]),
    registry_snapshot_hash: digest,
    synthetic_design_hash: digest.nullable(),
    reason_codes: z.array(z.string()),
  }),
  v4_panel: z.array(z.array(z.number().finite().gt(-1))).nullable(),
});

/** Independent statistical authority establishes scope/model applicability;
 * numerical trial count and variance are reconstructed from the frozen panel. */
export function reconstructV4Preparation(protocol: Record<string, unknown>, snapshot: unknown) {
  const p = v4Preparation.safeParse(protocol.v4_preparation),
    s = snapshotSchema.safeParse(snapshot);
  if (!p.success || !s.success)
    return {
      status: "INSUFFICIENT_DATA" as const,
      reason_codes: ["V4_INDEPENDENT_PREPARATION_UNAVAILABLE"],
      evidence: null,
    };
  const receipt = p.data,
    classification = s.data.diagnostics.classification,
    body = receipt.body;
  if (
    protocol.classification !== classification ||
    !trustedFinalV4Receipt(receipt, classification) ||
    body.protocol_commitment !== v4ProtocolCommitment(protocol) ||
    body.trial_registry_hash !== s.data.diagnostics.registry_snapshot_hash ||
    body.trial_panel_hash !== arcFingerprint(s.data.v4_panel)
  )
    return {
      status: "INSUFFICIENT_DATA" as const,
      reason_codes: ["V4_AUTHORITY_OR_SCOPE_COMMITMENT_UNVERIFIED"],
      evidence: null,
    };
  const allowed =
    classification === "RESEARCH"
      ? ["GLOBAL_SEARCH_SCOPE_NOT_PROVEN", "MARKET_INDEPENDENCE_DESIGN_NOT_PROVEN"]
      : ["SYNTHETIC_SCOPE_NOT_ISOLATED"];
  const reasons = s.data.diagnostics.reason_codes.filter((r) => !allowed.includes(r));
  const panel = s.data.v4_panel,
    n = panel?.[0]?.length ?? 0;
  if (
    reasons.length ||
    !panel ||
    n < 2 ||
    panel.length <= n ||
    panel.some((row) => row.length !== n) ||
    (classification === "TEST_ONLY" && !s.data.diagnostics.synthetic_design_hash)
  )
    return {
      status: "INSUFFICIENT_DATA" as const,
      reason_codes: [...reasons, "V4_TRIAL_PANEL_UNVERIFIED"],
      evidence: null,
    };
  const sharpes = Array.from(
    { length: n },
    (_, i) => statisticalMoments(panel.map((row) => row[i]!))?.per_observation_sharpe ?? null,
  );
  if (sharpes.some((v) => v === null))
    return {
      status: "INSUFFICIENT_DATA" as const,
      reason_codes: ["V4_NONDEGENERATE_TRIAL_MOMENTS_REQUIRED"],
      evidence: null,
    };
  const values = sharpes as number[],
    average = values.reduce((a, b) => a + b, 0) / n;
  const variance = values.reduce((a, b) => a + (b - average) ** 2, 0) / (n - 1);
  if (!Number.isFinite(variance) || variance <= 0)
    return {
      status: "INSUFFICIENT_DATA" as const,
      reason_codes: ["V4_NONDEGENERATE_TRIAL_VARIANCE_REQUIRED"],
      evidence: null,
    };
  const evidence = finalTrialEvidence.parse({
    provenance: "VERIFIED_GLOBAL_TRIAL_REGISTRY",
    registry_snapshot_hash: body.trial_registry_hash,
    scope_complete: true,
    confidence: "VERIFIED",
    method: "VALIDATED_INDEPENDENCE_DESIGN",
    independence_evidence_ref: `sha256:${arcFingerprint(receipt)}`,
    effective_independent_trials: n,
    sharpe_variance: variance,
    aligned_returns_matrix: panel,
  });
  return { status: "READY" as const, reason_codes: [] as string[], evidence };
}
