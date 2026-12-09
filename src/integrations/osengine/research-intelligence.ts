// SPDX-License-Identifier: Apache-2.0

import { developmentDataAllowed } from "./data-exposure.js";
import { getExperiment, listExperiments } from "./experiment-store.js";

export const researchRoles = {
  director: "Allocate only the preregistered budget. Submit proposals to the deterministic campaign manager.",
  market: "Describe observed market evidence and coverage gaps. Never infer missing corporate adjustments.",
  generator:
    "Propose a falsifiable mechanism, features, entry, exit, required data and refutation criteria. Cite development evidence only.",
  critic:
    "Check duplicates, causal timing, data availability, complexity, liquidity and overfitting before execution.",
  failure:
    "Separate measured failures from possible explanations. Never consume sealed final results for evolution.",
} as const;

/** Archive facts are observations, never an automatic claim of statistical significance. */
export async function researchMemory(runs: string) {
  const rows = await listExperiments(runs, { limit: 100 });
  const visible = [];
  for (const row of rows) {
    if (
      typeof row.instrument !== "string" ||
      typeof row.from_date !== "string" ||
      typeof row.to_date !== "string"
    )
      continue;
    if (await developmentDataAllowed(runs, row.instrument, row.from_date, row.to_date)) visible.push(row);
  }
  const evidence = await Promise.all(
    visible.map(async (row) => {
      const experiment = await getExperiment(runs, String(row.id));
      return {
        id: experiment.id,
        instrument: experiment.instrument,
        strategy: row.strategy_id,
        timeframe: experiment.timeframe,
        from: experiment.from_date,
        to: experiment.to_date,
        status: experiment.status,
        verdict: row.verdict,
        metrics: experiment.metrics,
        parameters: experiment.parameters,
        reproducibility:
          experiment.strategy_version && experiment.datasets.length ? "provenance_available" : "unconfirmed",
      };
    }),
  );
  return {
    type: "ARCHIVE_OBSERVATIONS" as const,
    count: evidence.length,
    evidence,
    caveats: [
      "Archive rows are not independent statistical trials.",
      "Previously observed intervals cannot become untouched holdout in a new campaign.",
      "Causal explanations require new preregistered tests.",
    ],
  };
}

export function critiqueResearchProposal(
  proposal: {
    mechanism: string;
    refutation: string;
    requiredData: string[];
    evidenceIds: string[];
    usesSealedResults: boolean;
  },
  knownIds: ReadonlySet<string>,
) {
  const reasons: string[] = [];
  if (proposal.mechanism.trim().length < 20) reasons.push("mechanism_missing");
  if (proposal.refutation.trim().length < 10) reasons.push("refutation_missing");
  if (!proposal.requiredData.length) reasons.push("data_requirements_missing");
  if (proposal.evidenceIds.some((id) => !knownIds.has(id))) reasons.push("unverified_evidence_reference");
  if (proposal.usesSealedResults) reasons.push("sealed_results_forbidden_for_evolution");
  return {
    decision: reasons.length ? "REJECT_PROPOSAL" : "ELIGIBLE_FOR_PLANNING",
    reasons,
    classification: "LLM_HYPOTHESIS_NOT_CONFIRMED" as const,
  };
}
