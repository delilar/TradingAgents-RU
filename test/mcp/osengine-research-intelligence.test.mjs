import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import { critiqueResearchProposal } from "../../dist/integrations/osengine/research-intelligence.js";

test("new campaigns cannot reset globally consumed holdout; sealed results cannot evolve hypotheses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arc-exposure-"));
  const root = join(dir, "osengine-runs");
  const base = {
    campaign: "first",
    actor: "critic",
    instrument: "SBER",
    from: "2026-01-01",
    to: "2026-04-30",
    evidence: "legacy-reviewed",
  };
  try {
    await recordDataExposure(root, { ...base, purpose: "DEVELOPMENT" });
    await assert.rejects(
      recordDataExposure(root, { ...base, campaign: "new", purpose: "SEALED_FINAL" }),
      /already exposed/,
    );
    await recordDataExposure(root, {
      ...base,
      from: "2027-01-01",
      to: "2027-04-30",
      purpose: "SEALED_FINAL",
    });
    await assert.rejects(
      recordDataExposure(root, {
        ...base,
        campaign: "generator",
        from: "2027-02-01",
        to: "2027-02-28",
        purpose: "DISCOVERY",
      }),
      /cannot be accessed/,
    );
    const proposal = {
      mechanism: "Trend persistence after price breakout",
      refutation: "Negative return after preregistered costs",
      requiredData: ["OHLCV"],
      evidenceIds: ["invented"],
      usesSealedResults: true,
    };
    const critique = critiqueResearchProposal(proposal, new Set());
    assert.equal(critique.decision, "REJECT_PROPOSAL");
    assert.ok(critique.reasons.includes("unverified_evidence_reference"));
    assert.ok(critique.reasons.includes("sealed_results_forbidden_for_evolution"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
