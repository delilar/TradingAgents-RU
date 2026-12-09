// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { arcFingerprint, campaignStatus } from "./arc-core.js";
import { arcDb } from "./arc-storage.js";
import { getExperiment, getExperimentArtifact } from "./experiment-store.js";
import { finalCriteria, finalEvidence, finalTrialEvidence } from "./final-policy.js";
import { getFinalCohort, withFinalEvidenceAccess } from "./final-registry.js";
import { collectPsrEvidence } from "./final-statistical-evidence.js";
import { loadSupportingFinalEvidence } from "./final-supporting-evidence.js";
import { reconstructV4Corporate } from "./final-v4-corporate.js";
import { reconstructV4Preparation } from "./final-v4-preparation.js";
import { readFinalV4MarketEvidence } from "./final-v4-source.js";
import { auditNativeEquity, nativeMoscowTimestamp, normalizeNativeExecutions } from "./native-equity.js";
import { auditNativeFillCoverage, verifyNativeSlippagePair } from "./native-slippage-evidence.js";

const object = z.record(z.string(), z.unknown());
const maybeNumber = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const marketBars = z.object({
  timeframe: z.enum(["Day", "Hour1", "Min30"]),
  candles: z.array(
    z.object({
      date: z.iso.date(),
      time: z.string(),
      prices: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number()]),
    }),
  ),
});
function matchesReconstructedEquity(
  report: unknown,
  market: unknown,
  archived: Record<string, unknown>,
  spec: { capital: number; ticker: string },
) {
  const bars = marketBars.parse(market);
  const actual = auditNativeEquity(report, { ...spec, ...bars, moexRubleSharesVerified: true });
  return (
    actual.native_reconciled === true &&
    actual.accounting_identity_reconciled === true &&
    actual.equity_complete === true &&
    actual.commission_reconciled === true &&
    actual.metrics !== null &&
    actual.metrics.status === "COMPUTED" &&
    actual.cutoff === archived.cutoff &&
    arcFingerprint(actual.metrics) === arcFingerprint(archived.metrics ?? null) &&
    arcFingerprint(actual.points) === arcFingerprint(archived.points ?? null)
  );
}
/** Reconstruct evidence from immutable archives; never accept metrics or admission assertions from JSON commands. */
export async function loadFinalEvidence(runs: string, cohortId: string, candidateId: string) {
  return withFinalEvidenceAccess(cohortId, async () => {
    const cohort = await getFinalCohort(runs, cohortId),
      protocol = cohort.protocol;
    const v4 = protocol.evidence_policy_version === "arc-final-evidence-v4",
      v3 = protocol.evidence_policy_version === "arc-final-evidence-v3" || v4;
    const declared = protocol.candidates.find((c) => c.id === candidateId),
      candidate = cohort.candidates.find((c) => c.candidate_id === candidateId);
    if (
      !declared ||
      !candidate ||
      candidate.state !== "COMPLETED" ||
      typeof candidate.experiment_id !== "string" ||
      !/^val_[0-9a-f]{32}$/.test(candidate.experiment_id)
    )
      throw Error("Final assessment requires a completed archived validation candidate");
    const criteria = finalCriteria.parse(protocol.criteria),
      validationRun = candidate.experiment_id;
    const used: { run: string; name: string; hash: string }[] = [];
    const read = async (run: string, name: string) => {
      const value = await getExperimentArtifact(runs, run, name);
      const digest = await arcDb(runs, (db) =>
        db.prepare("SELECT sha256 FROM artifact WHERE run_id=? AND name=?").get(run, name),
      );
      if (typeof digest?.sha256 !== "string") throw Error("Final evidence archive digest absent");
      used.push({ run, name, hash: digest.sha256 });
      return value;
    };
    const loadOptional = async (run: string, name: string) => {
      const found = await arcDb(runs, (db) =>
        db.prepare("SELECT sha256 FROM artifact WHERE run_id=? AND name=?").get(run, name),
      );
      if (!found) {
        used.push({ run, name, hash: "MISSING" });
        return undefined;
      }
      return read(run, name);
    };
    const optionalArtifacts = new Map<string, Promise<unknown>>();
    const optionalRead = (run: string, name: string) => {
      const key = run + "/" + name;
      const pending = optionalArtifacts.get(key) ?? loadOptional(run, name);
      optionalArtifacts.set(key, pending);
      return pending;
    };
    const summary = z
      .object({
        status: z.literal("completed"),
        scenarios: z.array(z.object({ name: z.string(), status: z.string(), run: z.string().optional() })),
      })
      .passthrough()
      .parse(await read(validationRun, "summary.json"));
    const bases = summary.scenarios.filter((s) => s.name === "base" && s.status === "completed");
    if (bases.length !== 1 || !bases[0]?.run) throw Error("Final validation lacks a unique native base run");
    const base = bases[0].run;
    if (v3) {
      const names = summary.scenarios.map((s) => s.name);
      const completed = summary.scenarios.filter((s) => s.status === "completed").map((s) => s.run);
      if (
        new Set(names).size !== names.length ||
        new Set(completed).size !== completed.length ||
        names.some((n) => !["base", "higher_slippage", "higher_commission"].includes(n)) ||
        completed.some((run) => !run || !/^ta_[0-9a-f]{32}$/.test(run))
      )
        throw Error("Ambiguous final native scenario identity");
    }
    const [rawRequest, rawReport, rawEquity, rawDataset, rawProvenance, rawDevelopment] = await Promise.all([
      read(base, "request.json"),
      read(base, "ostester-report.json"),
      read(base, "independent-equity.json"),
      read(base, "dataset.json"),
      read(base, "provenance.json"),
      read(declared.development_run, "summary.json"),
    ]);
    const request = z
      .object({
        spec: z.object({
          ticker: z.string(),
          from: z.string(),
          to: z.string(),
          capital: z.number().positive(),
          fast: z.number(),
          slow: z.number(),
          timeframe: z.string().optional(),
          commission_percent: z.number(),
          slippage_steps: z.number(),
        }),
      })
      .parse(rawRequest);
    const declaredModel = (r: unknown) =>
      z.object({ spec: z.object({ conditional_execution_model: z.string().optional() }) }).parse(r).spec
        .conditional_execution_model;
    if (declaredModel(rawRequest) !== protocol.conditional_execution_model)
      throw Error("Final native base differs from frozen conditional execution model");
    const provenance = z
      .object({ strategy_version: z.string(), engine_version: z.string() })
      .parse(rawProvenance);
    const dataset = object.parse(rawDataset),
      equity = object.parse(rawEquity),
      report = object.parse(rawReport),
      development = object.parse(rawDevelopment);
    const metrics = object.safeParse(equity.metrics),
      quality = object.safeParse(dataset.quality);
    const spec = request.spec,
      engineHash = provenance.engine_version.split("sha256:").at(-1) ?? "";
    const dataHash = `sha256:${String(dataset.sha256)}`;
    const campaign = await campaignStatus(runs, protocol.campaign);
    const identity =
      provenance.strategy_version === declared.strategy_version &&
      provenance.engine_version === campaign.config.protocol.engine_version &&
      dataHash === protocol.holdout.dataset_hashes[spec.ticker] &&
      spec.from === protocol.holdout.from &&
      spec.to === protocol.holdout.to &&
      `sha256:${arcFingerprint({ fast: spec.fast, slow: spec.slow })}` === declared.parameters_hash;
    if (!identity)
      throw Error(
        "Final archived source, engine, dataset, parameters or interval differs from frozen cohort",
      );
    const archive = await getExperiment(runs, validationRun);
    if (archive.kind !== "validation" || archive.status !== "completed")
      throw Error("Final validation archive is incomplete");
    const normalized = normalizeNativeExecutions(
      rawReport,
      spec.ticker,
      dataset.source === "MoexDataServer" && dataset.board === "TQBR",
    );
    const calendar = quality.success ? object.safeParse(quality.data.calendar) : null;
    const corporate = quality.success ? object.safeParse(quality.data.corporate_actions) : null;
    const nativeExport = object.safeParse(report.execution_export);
    let cutoffVerified = false;
    try {
      cutoffVerified =
        nativeExport.success &&
        typeof nativeExport.data.requested_end_native === "string" &&
        typeof equity.cutoff === "string" &&
        nativeMoscowTimestamp(nativeExport.data.requested_end_native) ===
          nativeMoscowTimestamp(equity.cutoff);
    } catch {}
    const frozenTrials = await arcDb(runs, (db) => {
      const row = db
        .prepare("SELECT body,body_hash FROM arc_final_trial_snapshot WHERE cohort_id=?")
        .get(cohortId);
      if (!row) throw Error("Frozen global trial snapshot is absent");
      const body = JSON.parse(String(row.body)) as unknown;
      if (arcFingerprint(body) !== row.body_hash) throw Error("Frozen trial snapshot changed");
      return body;
    });
    const frozenPlan = await arcDb(runs, (db) => {
      const row = db.prepare("SELECT body FROM arc_job WHERE id=?").get(String(candidate.job_id));
      if (!row) throw Error("Final execution plan is absent");
      return z
        .object({
          execution: z.unknown(),
          payload: z.object({
            commission_stress_multiplier: z.number().gt(1),
            extra_slippage_steps: z.number().int().positive(),
            native_slippage_policy: z.string().optional(),
          }),
        })
        .parse(JSON.parse(String(row.body)));
    });
    if (
      v3 &&
      (spec.ticker !== declared.ticker ||
        (spec.timeframe ?? "Day") !== declared.timeframe ||
        z.object({ capital: z.number().positive() }).parse(frozenPlan.execution).capital !== spec.capital ||
        frozenPlan.payload.native_slippage_policy !== protocol.native_slippage_policy ||
        spec.commission_percent !== campaign.config.protocol.commission_percent ||
        spec.slippage_steps !== campaign.config.protocol.slippage_steps)
    )
      throw Error("Final native base differs from the frozen instrument, timeframe or costs");
    const snapshot = v3
      ? z
          .object({ version: z.literal(3), evidence: finalTrialEvidence.nullable(), diagnostics: object })
          .parse(frozenTrials)
      : null;
    if (
      snapshot &&
      (snapshot.diagnostics.classification !== protocol.classification ||
        (snapshot.evidence &&
          snapshot.evidence.registry_snapshot_hash !== snapshot.diagnostics.registry_snapshot_hash))
    )
      throw Error("Frozen statistical scope or registry identity differs from the final cohort");
    let nativeSlippage: ReturnType<typeof verifyNativeSlippagePair> | null = null;
    let pairedEquityVerified: boolean | null = null;
    const baseMarketEvidence = await optionalRead(base, "market-observations.json");
    const v4Preparation = v4 ? reconstructV4Preparation(protocol, frozenTrials) : null;
    const v4Receipt = v4 ? await readFinalV4MarketEvidence(runs, cohortId, candidateId) : null;
    const reconstructCorporate = (
      native: ReturnType<typeof normalizeNativeExecutions>,
      rawReport: unknown,
      market: unknown,
      sourceDataset: Record<string, unknown>,
    ) => {
      const report = object.safeParse(rawReport);
      if (
        !v4 ||
        !protocol.benchmark_policy ||
        typeof equity.cutoff !== "string" ||
        !native.executions ||
        native.executions.quantity_unit !== "SHARES" ||
        native.executions.fills.some((f) => f.commission === null) ||
        !report.success ||
        !Array.isArray(report.data.cash_flows) ||
        report.data.cash_flows.length ||
        sourceDataset.corporate_adjustments !== "not_applied"
      )
        return null;
      // Native cash flows are excluded from this version to prevent double counting.
      const archivedIdentity = z
        .object({
          quality: z.object({ market_metadata: z.object({ listing: z.object({ identity: z.unknown() }) }) }),
        })
        .safeParse(sourceDataset);
      return reconstructV4Corporate(
        v4Receipt,
        market,
        {
          ...spec,
          classification: protocol.classification,
          protocolHash: cohort.protocol_hash,
          candidateId,
          datasetHash: String(dataset.sha256),
          cutoff: nativeMoscowTimestamp(equity.cutoff),
          ...(archivedIdentity.success
            ? { archivedIdentity: archivedIdentity.data.quality.market_metadata.listing.identity }
            : {}),
        },
        native.executions.fills.map((f) => ({
          id: f.id,
          time: nativeMoscowTimestamp(f.time),
          quantity: f.side === "Buy" ? f.quantity : -f.quantity,
          price: f.price,
          fee: f.commission!,
        })),
        protocol.benchmark_policy,
      );
    };
    const baseCorporate = reconstructCorporate(normalized, rawReport, baseMarketEvidence, dataset);
    const baseNativeVerified =
      v4 && baseCorporate?.status === "COMPUTED"
        ? matchesReconstructedEquity(rawReport, baseMarketEvidence, equity, spec)
        : false;
    const v4Stress: Record<string, unknown> = {};
    const fillCoverage = [
      auditNativeFillCoverage({
        run: base,
        request: rawRequest,
        report: rawReport,
        dataset: rawDataset,
        provenance: rawProvenance,
        market: baseMarketEvidence,
      }),
    ];
    const stress = [];
    for (const [name, kind] of [
      ["higher_commission", "COMMISSION"],
      ["higher_slippage", "SLIPPAGE"],
    ] as const) {
      const scenario = summary.scenarios.find((s) => s.name === name && s.status === "completed");
      if (!scenario?.run) continue;
      const [r, p, a, d, n] = await Promise.all([
        read(scenario.run, "request.json"),
        read(scenario.run, "provenance.json"),
        read(scenario.run, "independent-equity.json"),
        read(scenario.run, "dataset.json"),
        read(scenario.run, "ostester-report.json"),
      ]);
      const sr = z
        .object({
          spec: z.object({
            ticker: z.string(),
            from: z.string(),
            to: z.string(),
            capital: z.number(),
            fast: z.number(),
            slow: z.number(),
            timeframe: z.string().optional(),
            commission_percent: z.number(),
            slippage_steps: z.number(),
          }),
        })
        .parse(r);
      const sp = object.parse(p),
        sa = object.parse(a),
        sd = object.parse(d),
        sm = object.safeParse(sa.metrics);
      if (declaredModel(r) !== protocol.conditional_execution_model)
        throw Error("Final native stress differs from frozen conditional execution model");
      fillCoverage.push(
        auditNativeFillCoverage({
          run: scenario.run,
          request: r,
          report: n,
          dataset: d,
          provenance: p,
          market: await optionalRead(scenario.run, "market-observations.json"),
        }),
      );
      const stressNative = normalizeNativeExecutions(
        n,
        spec.ticker,
        sd.source === "MoexDataServer" && sd.board === "TQBR",
      );
      const common =
        sa.native_reconciled === true &&
        sa.commission_reconciled === true &&
        stressNative.executions !== null &&
        sr.spec.ticker === spec.ticker &&
        sr.spec.from === spec.from &&
        sr.spec.to === spec.to &&
        sr.spec.capital === spec.capital &&
        sr.spec.fast === spec.fast &&
        sr.spec.slow === spec.slow &&
        (sr.spec.timeframe ?? "Day") === (spec.timeframe ?? "Day") &&
        sd.sha256 === dataset.sha256 &&
        sp.strategy_version === provenance.strategy_version &&
        sp.engine_version === provenance.engine_version;
      if (kind === "SLIPPAGE" && v3) {
        const [baseMarket, stressMarket] = await Promise.all([
          optionalRead(base, "market-observations.json"),
          optionalRead(scenario.run, "market-observations.json"),
        ]);
        nativeSlippage = verifyNativeSlippagePair({
          base: {
            run: base,
            request: rawRequest,
            report: rawReport,
            dataset: rawDataset,
            provenance: rawProvenance,
            market: baseMarket,
          },
          stress: {
            run: scenario.run,
            request: r,
            report: n,
            dataset: d,
            provenance: p,
            market: stressMarket,
          },
          extraSlippageSteps: frozenPlan.payload.extra_slippage_steps,
        });
        if (nativeSlippage.identity_verified)
          pairedEquityVerified =
            matchesReconstructedEquity(rawReport, baseMarket, equity, spec) &&
            matchesReconstructedEquity(n, stressMarket, sa, spec);
      }
      const verified =
        common &&
        (kind === "COMMISSION"
          ? sr.spec.commission_percent ===
              spec.commission_percent * frozenPlan.payload.commission_stress_multiplier &&
            sr.spec.slippage_steps === spec.slippage_steps
          : nativeSlippage?.identity_verified === true &&
            pairedEquityVerified === true &&
            equity.native_reconciled === true &&
            equity.commission_reconciled === true);
      const rawTotal = v4
        ? reconstructCorporate(
            stressNative,
            n,
            await optionalRead(scenario.run, "market-observations.json"),
            sd,
          )
        : null;
      if (v4) v4Stress[kind] = rawTotal;
      const v4NativeVerified =
        v4 && rawTotal?.status === "COMPUTED"
          ? matchesReconstructedEquity(
              n,
              await optionalRead(scenario.run, "market-observations.json"),
              sa,
              spec,
            )
          : false;
      stress.push({
        kind,
        provenance: "VERIFIED_NATIVE_RERUN" as const,
        identity_verified: verified && (!v4 || v4NativeVerified),
        net_return: v4
          ? (rawTotal?.strategy?.net_return ?? null)
          : sm.success
            ? maybeNumber(sm.data.net_return)
            : null,
      });
    }
    const folds = Array.isArray(development.folds) ? development.folds : [];
    const forwards = folds.map((f) => {
      const x = object.safeParse(f);
      const forward = x.success ? object.safeParse(x.data.forward) : null;
      return forward?.success && typeof forward.data.net_profit === "number"
        ? forward.data.net_profit / spec.capital
        : null;
    });
    const supporting = await loadSupportingFinalEvidence({
      protocol,
      candidateId,
      base,
      spec,
      dataset,
      equity,
      report: rawReport,
      development,
      provenance,
      minTrades: criteria.min_closed_trades,
      read: optionalRead,
      digest: (run, name) => {
        const value = used.find((item) => item.run === run && item.name === name)?.hash;
        return value && value !== "MISSING" ? value : null;
      },
    });
    const calendarVerified = v4
      ? baseCorporate?.status === "COMPUTED"
      : dataset.calendar_verified === true &&
        calendar?.success === true &&
        calendar.data.status === "verified";
    const returns = v4
      ? (baseCorporate?.metrics?.returns ?? null)
      : metrics.success && Array.isArray(metrics.data.returns)
        ? metrics.data.returns
        : null;
    const frequency = v4
      ? (baseCorporate?.periods_per_year ?? null)
      : quality.success
        ? maybeNumber(quality.data.periods_per_year)
        : null;
    const exactCalendar = v3 ? object.safeParse(await optionalRead(base, "calendar.json")) : null;
    const psr = v3
      ? collectPsrEvidence({
          classification: v4 ? "RESEARCH" : protocol.classification,
          returns,
          points: v4 ? baseCorporate?.strategy?.points : equity.points,
          capital: spec.capital,
          periodsPerYear: frequency,
          calendarVerified:
            calendarVerified &&
            (v4 || (exactCalendar?.success === true && exactCalendar.data.status === "VERIFIED")),
          expectedPeriodEnds: v4
            ? baseCorporate?.marks?.map((m) => m.time)
            : exactCalendar?.success
              ? exactCalendar.data.expected_times
              : undefined,
          reconciliationVerified:
            cutoffVerified &&
            (v4
              ? baseNativeVerified
              : equity.status === "COMPUTED" &&
                equity.equity_complete === true &&
                equity.native_reconciled === true &&
                equity.commission_reconciled === true &&
                equity.accounting_identity_reconciled === true),
          excessReturnConvention: "ZERO_REFERENCE_DECLARED",
          syntheticDesign: protocol.statistical_policy?.synthetic_control,
        })
      : null;
    const evidence = finalEvidence.parse({
      scope: protocol.classification,
      returns,
      periods_per_year: frequency,
      ...(v3 ? { statistical_evidence_version: v4 ? 4 : 3 } : {}),
      net_return: v4
        ? (baseCorporate?.metrics?.net_return ?? null)
        : metrics.success
          ? maybeNumber(metrics.data.net_return)
          : null,
      closed_net_pnl: normalized.closed_net_pnl,
      confirmed_drawdown_percent: v4
        ? baseCorporate?.metrics
          ? baseCorporate.metrics.max_drawdown * 100
          : null
        : equity.confirmed_drawdown_basis === "PERCENT"
          ? maybeNumber(equity.confirmed_drawdown)
          : null,
      native_reconciled: v4
        ? baseNativeVerified
        : typeof equity.native_reconciled === "boolean"
          ? equity.native_reconciled
          : null,
      cash_identity_reconciled: v4
        ? baseCorporate?.status === "COMPUTED"
        : typeof equity.accounting_identity_reconciled === "boolean"
          ? equity.accounting_identity_reconciled
          : null,
      calendar_verified: calendarVerified,
      corporate_actions_verified: v4
        ? baseCorporate?.status === "COMPUTED"
        : corporate?.success === true &&
          corporate.data.coverage === "complete" &&
          corporate.data.prices_adjusted === true &&
          corporate.data.dividends_verified === true,
      causal_execution_verified:
        cutoffVerified && fillCoverage.length === 3 && fillCoverage.every((s) => s.verified),
      psr_assumptions_verified: v4
        ? v4Preparation?.status === "READY" &&
          !!psr &&
          psr.reason_codes.every((r) => r === "MARKET_SAMPLING_ASSUMPTIONS_UNVERIFIED")
        : (psr?.assumptions_verified ?? null),
      benchmark: v4 ? (baseCorporate?.benchmark ?? null) : (supporting?.benchmark.benchmark ?? null),
      walk_forward_returns: forwards,
      parameter_neighbour_returns: supporting?.parameters.parameter_neighbour_returns ?? null,
      stress,
      provenance: {
        experiment_id: validationRun,
        strategy_hash: provenance.strategy_version,
        dataset_hash: dataHash,
        engine_hash: engineHash,
        protocol_hash: cohort.protocol_hash,
        candidate_set_hash: arcFingerprint(protocol.candidates),
        holdout_reservation_id: cohortId,
        holdout_evaluation_id: candidate.job_id,
        registry_link_verified: identity,
        cutoff_verified: cutoffVerified,
        sealed_holdout_verified: cohort.state === "CONSUMED" && candidate.state === "COMPLETED",
      },
      trials: v4 ? (v4Preparation?.evidence ?? null) : snapshot ? snapshot.evidence : frozenTrials,
    });
    const bindings = {
      cohort_id: cohortId,
      candidate_id: candidateId,
      validation_run: validationRun,
      base_run: base,
      protocol_hash: cohort.protocol_hash,
      fill_coverage: fillCoverage,
      artifacts: used.sort((a, b) => `${a.run}/${a.name}`.localeCompare(`${b.run}/${b.name}`)),
      trial_snapshot_hash: arcFingerprint(frozenTrials),
      ...(supporting ? { supporting_evidence: supporting } : {}),
      ...(snapshot
        ? {
            psr_evidence: psr,
            trial_diagnostics: snapshot.diagnostics,
            native_slippage: nativeSlippage,
            slippage_equity_reconstructed: pairedEquityVerified,
          }
        : {}),
      ...(v4
        ? {
            v4_preparation: v4Preparation,
            market_receipt_hash: v4Receipt ? arcFingerprint(v4Receipt) : null,
            raw_corporate: baseCorporate,
            raw_corporate_stress: v4Stress,
          }
        : {}),
    };
    return {
      criteria,
      evidence,
      evidence_hash: arcFingerprint({ evidence, bindings }),
      validation_run: validationRun,
      bindings,
    };
  });
}
