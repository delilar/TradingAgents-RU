// SPDX-License-Identifier: Apache-2.0
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { getExperiment, getExperimentArtifact } from "./experiment-store.js";
import { getFinalCohort } from "./final-registry.js";
import { reconstructV4Corporate } from "./final-v4-corporate.js";
import { trustedFinalV4Receipt, v4MarketEvidence } from "./final-v4-trust.js";
import { auditNativeEquity, nativeMoscowTimestamp, normalizeNativeExecutions } from "./native-equity.js";
import { auditNativeFillCoverage } from "./native-slippage-evidence.js";

const table = (db: DatabaseSync) =>
  db.exec(`CREATE TABLE IF NOT EXISTS arc_final_v4_market(
 cohort_id TEXT NOT NULL,candidate_id TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,
 PRIMARY KEY(cohort_id,candidate_id)) STRICT;
 CREATE TABLE IF NOT EXISTS arc_final_v4_portfolio_market(
 cohort_id TEXT NOT NULL,candidate_id TEXT NOT NULL,evaluation_run TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,
 PRIMARY KEY(cohort_id,candidate_id,evaluation_run)) STRICT;`);

/** Operator-only attachment after the sealed experiment has been consumed. Existing
 * source artifacts remain immutable. Signed proof is append-only and bound to cohort. */
export async function attachFinalV4MarketEvidence(runs: string, campaign: string, raw: unknown) {
  const { cohort, candidate_id, receipt } = z
    .strictObject({ cohort: z.string(), candidate_id: z.string(), receipt: v4MarketEvidence })
    .parse(raw);
  const current = await getFinalCohort(runs, cohort),
    declared = current.protocol.candidates.find((x) => x.id === candidate_id);
  if (
    current.protocol.campaign !== campaign ||
    current.state !== "CONSUMED" ||
    current.protocol.evidence_policy_version !== "arc-final-evidence-v4" ||
    !declared ||
    current.candidates.find((x) => x.candidate_id === candidate_id)?.state !== "COMPLETED" ||
    !trustedFinalV4Receipt(receipt, current.protocol.classification) ||
    receipt.body.protocol_hash !== current.protocol_hash ||
    receipt.body.candidate_id !== candidate_id ||
    receipt.body.identity.ticker !== declared.ticker ||
    (!receipt.body.evaluation_run &&
      `sha256:${receipt.body.dataset_hash}` !== current.protocol.holdout.dataset_hashes[declared.ticker])
  )
    throw Error("Independent v4 receipt does not match consumed final candidate");
  if (receipt.body.evaluation_run) {
    await verifyV4EventFreeAllocationEvaluation(
      runs,
      cohort,
      candidate_id,
      receipt.body.evaluation_run,
      receipt,
    );
    const hash = arcFingerprint(receipt),
      run = receipt.body.evaluation_run;
    return arcDb(runs, (db) => {
      table(db);
      return arcTransaction(db, () => {
        const prior = db
          .prepare(
            "SELECT body,body_hash FROM arc_final_v4_portfolio_market WHERE cohort_id=? AND candidate_id=? AND evaluation_run=?",
          )
          .get(cohort, candidate_id, run);
        if (prior) {
          if (prior.body_hash !== hash || arcFingerprint(JSON.parse(String(prior.body))) !== hash)
            throw Error("Portfolio v4 market proof is immutable");
        } else
          db.prepare("INSERT INTO arc_final_v4_portfolio_market VALUES(?,?,?,?,?)").run(
            cohort,
            candidate_id,
            run,
            JSON.stringify(receipt),
            hash,
          );
        return {
          cohort,
          candidate_id,
          evaluation_run: run,
          receipt_hash: hash,
          classification: current.protocol.classification,
        };
      });
    });
  }
  const hash = arcFingerprint(receipt);
  return arcDb(runs, (db) => {
    table(db);
    return arcTransaction(db, () => {
      const prior = db
        .prepare("SELECT body,body_hash FROM arc_final_v4_market WHERE cohort_id=? AND candidate_id=?")
        .get(cohort, candidate_id);
      if (prior) {
        if (prior.body_hash !== hash || arcFingerprint(JSON.parse(String(prior.body))) !== hash)
          throw Error("V4 market proof is immutable");
      } else {
        if (
          db.prepare("SELECT 1 FROM sqlite_master WHERE name='arc_final_assessment'").get() &&
          db
            .prepare("SELECT 1 FROM arc_final_assessment WHERE cohort_id=? AND candidate_id=?")
            .get(cohort, candidate_id)
        )
          throw Error("Final assessment already exists");
        db.prepare("INSERT INTO arc_final_v4_market VALUES(?,?,?,?)").run(
          cohort,
          candidate_id,
          JSON.stringify(receipt),
          hash,
        );
      }
      return { cohort, candidate_id, receipt_hash: hash, classification: current.protocol.classification };
    });
  });
}

export async function readFinalV4MarketEvidence(runs: string, cohort: string, candidate: string) {
  return arcDb(runs, (db) => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='arc_final_v4_market'").get()) return null;
    const row = db
      .prepare("SELECT body,body_hash FROM arc_final_v4_market WHERE cohort_id=? AND candidate_id=?")
      .get(cohort, candidate);
    if (!row) return null;
    const receipt = v4MarketEvidence.parse(JSON.parse(String(row.body)));
    if (arcFingerprint(receipt) !== row.body_hash) throw Error("V4 receipt hash mismatch");
    return receipt;
  });
}

/** Legacy portfolio accounting can only represent v4 if BOTH intervals have
 * independently verified complete event-free registers, and evaluation native
 * fills/equity and exact pinned identity prove the same raw accounting basis.
 * Eventful intervals require a corporate-aware portfolio replay instead. */
export async function verifyV4EventFreeAllocationEvaluation(
  runs: string,
  cohort: string,
  candidate: string,
  run: string,
  provided?: z.infer<typeof v4MarketEvidence>,
) {
  const scope = await getFinalCohort(runs, cohort),
    declared = scope.protocol.candidates.find((x) => x.id === candidate);
  const first = await readFinalV4MarketEvidence(runs, cohort, candidate);
  const second =
    provided ??
    (await arcDb(runs, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='arc_final_v4_portfolio_market'").get())
        return null;
      const row = db
        .prepare(
          "SELECT body,body_hash FROM arc_final_v4_portfolio_market WHERE cohort_id=? AND candidate_id=? AND evaluation_run=?",
        )
        .get(cohort, candidate, run);
      if (!row) return null;
      const body = v4MarketEvidence.parse(JSON.parse(String(row.body)));
      if (arcFingerprint(body) !== row.body_hash) throw Error("Portfolio market proof hash mismatch");
      return body;
    }));
  if (
    !declared ||
    !first ||
    !second ||
    !trustedFinalV4Receipt(first, scope.protocol.classification) ||
    !trustedFinalV4Receipt(second, scope.protocol.classification) ||
    first.body.events.length ||
    second.body.events.length ||
    arcFingerprint(first.body.identity) !== arcFingerprint(second.body.identity) ||
    first.body.evaluation_run !== undefined ||
    second.body.evaluation_run !== run
  )
    throw Error(
      "Raw corporate v4 allocation requires independent complete event-free calibration and evaluation evidence; eventful portfolio replay unsupported",
    );
  const meta = await getExperiment(runs, run);
  if (
    meta.kind !== "backtest" ||
    meta.status !== "completed" ||
    meta.strategy_version !== declared.strategy_version ||
    meta.instrument !== declared.ticker ||
    meta.timeframe !== declared.timeframe
  )
    throw Error("Portfolio evaluation archive identity mismatch");
  const read = (name: string) => getExperimentArtifact(runs, run, name);
  const [request, dataset, report, provenance, market, equity] = await Promise.all(
    [
      "request.json",
      "dataset.json",
      "ostester-report.json",
      "provenance.json",
      "market-observations.json",
      "independent-equity.json",
    ].map(read),
  );
  const spec = z
    .object({
      spec: z.object({
        ticker: z.string(),
        from: z.iso.date(),
        to: z.iso.date(),
        capital: z.number().positive(),
        timeframe: z.enum(["Day", "Hour1", "Min30"]).optional(),
      }),
    })
    .parse(request).spec;
  const d = z
    .object({
      sha256: z.string(),
      source: z.literal("MoexDataServer"),
      board: z.literal("TQBR"),
      corporate_adjustments: z.literal("not_applied"),
      quality: z.object({ market_metadata: z.object({ listing: z.object({ identity: z.unknown() }) }) }),
    })
    .parse(dataset);
  const m = z
    .object({
      timeframe: z.enum(["Day", "Hour1", "Min30"]),
      candles: z.array(
        z.object({
          date: z.iso.date(),
          time: z.string(),
          prices: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number()]),
        }),
      ),
    })
    .parse(market);
  if (
    spec.from <= scope.protocol.holdout.to ||
    spec.ticker !== declared.ticker ||
    (spec.timeframe ?? "Day") !== declared.timeframe ||
    z.object({ cash_flows: z.array(z.unknown()).length(0) }).safeParse(report).success !== true ||
    !auditNativeFillCoverage({ run, request, report, dataset, provenance, market }).verified
  )
    throw Error("Portfolio evaluation causal raw accounting basis is unverified");
  const native = normalizeNativeExecutions(report, spec.ticker, true),
    actual = auditNativeEquity(report, { ...spec, ...m, moexRubleSharesVerified: true });
  if (
    !native.executions ||
    native.executions.quantity_unit !== "SHARES" ||
    native.executions.fills.some((f) => f.commission === null) ||
    !actual.native_reconciled ||
    !actual.equity_complete ||
    !actual.commission_reconciled ||
    !actual.accounting_identity_reconciled ||
    arcFingerprint(actual) !== arcFingerprint(equity)
  )
    throw Error("Portfolio evaluation reconciliation unavailable");
  const reconstructed = reconstructV4Corporate(
    second,
    market,
    {
      ...spec,
      classification: scope.protocol.classification,
      protocolHash: scope.protocol_hash,
      candidateId: candidate,
      evaluationRun: run,
      datasetHash: d.sha256,
      cutoff: nativeMoscowTimestamp(actual.cutoff),
      archivedIdentity: d.quality.market_metadata.listing.identity,
    },
    native.executions.fills.map((f) => ({
      id: f.id,
      time: nativeMoscowTimestamp(f.time),
      quantity: f.side === "Buy" ? f.quantity : -f.quantity,
      price: f.price,
      fee: f.commission!,
    })),
    { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" },
  );
  if (reconstructed.status !== "COMPUTED")
    throw Error("V4 portfolio evaluation independent source reconstruction failed: " + reconstructed.reason);
  return { classification: scope.protocol.classification, source_receipt_hash: arcFingerprint(second) };
}
