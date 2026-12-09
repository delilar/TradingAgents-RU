// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import {
  type ArcConfig,
  addHypothesis,
  arcConfig,
  arcFingerprint,
  campaignStatus,
  createBudgetGroup,
  createLinkedCampaign,
  recoverCampaign,
  sharedBudgetStatus,
  transitionCampaign,
} from "./arc-core.js";
import {
  arcGenerationCycleInput,
  generationCyclePlan,
  planArcGenerationCycle,
  reconcileArcGenerationCycle,
  runArcGenerationCycle,
  runPinnedNativeArcGenerationCycle,
} from "./arc-generation-cycle.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { developmentDataAllowed } from "./data-exposure.js";
import { getExperimentArtifact } from "./experiment-store.js";
import { checkDevelopmentArchive } from "./final-registry.js";
import { critiqueResearchProposal, researchMemory } from "./research-intelligence.js";
import { realizedEquity } from "./validation.js";

const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const pin = z.strictObject({ path: z.string().refine(isAbsolute), version: hash });
const axis = z.strictObject({
  start: z.number().int().positive(),
  stop: z.number().int().positive(),
  step: z.number().int().positive(),
});
const model = z.enum([
  "sma_cross",
  "price_channel",
  "ema_cross",
  "rsi_mean_reversion",
  "bollinger_bands",
  "macd_momentum",
  "donchian_breakout",
]);
type Model = z.infer<typeof model>;
const family = z.strictObject({ model, fast: axis, slow: axis });
const specSchema = z.strictObject({
  config: arcConfig,
  datasets: z
    .array(z.strictObject({ ticker: z.string().regex(/^[A-Z0-9]{1,16}$/), discovery: pin, development: pin }))
    .min(2)
    .max(10),
  families: z.array(family).min(2).max(7),
  capital: z.number().positive().max(1e9),
  calibration_min_trades: z.number().int().positive().max(1000),
  commission_stress_multiplier: z.number().gt(1).max(10),
  extra_slippage_steps: z.number().int().positive().max(100),
  maxIterations: z.number().int().min(2).max(10),
  runtime_limits: z
    .strictObject({
      machineCpuPercent: z.number().int().min(1).max(100),
      committedMemoryBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    })
    .optional(),
});
type Spec = z.infer<typeof specSchema>;
const identifier = z.string().regex(/^adaptive_[0-9a-f]{32}$/);
const statusSchema = z.enum([
  "READY",
  "RUNNING",
  "PAUSED",
  "CANCELLED",
  "COMPLETED",
  "BLOCKED",
  "RECONCILIATION_REQUIRED",
]);
type State = z.infer<typeof statusSchema>;
type Choice = { ticker: string; model: Model; reason: string; parent: string | null };
type Step = Choice & {
  index: number;
  child: string;
  hypothesis: string;
  experiment: string;
  scenario: string | null;
  diagnosis: string;
  passes: number;
  invocations: number;
  summaryHash: string;
  workflowId: string;
};
const descriptions: Record<Model, string> = {
  sma_cross: "Persistence after crossover of fast and slow completed-candle simple averages",
  price_channel: "Continuation after a completed-candle price channel breakout",
  ema_cross: "Persistence after fast and slow completed-candle exponential averages cross",
  rsi_mean_reversion: "Reversion after an extreme completed-candle relative strength observation",
  bollinger_bands: "Reversion following an excursion beyond a completed-candle volatility band",
  macd_momentum: "Momentum persistence after a completed-candle MACD transition",
  donchian_breakout: "Continuation after a causal completed-candle Donchian channel breakout",
};
function cycle(s: Spec, c: Choice) {
  const d = s.datasets.find((d) => d.ticker === c.ticker),
    f = s.families.find((f) => f.model === c.model);
  if (!d || !f) throw Error("Adaptive choice outside frozen universe");
  const p = s.config.protocol;
  return arcGenerationCycleInput.parse({
    discovery_dataset_path: d.discovery.path,
    discovery_dataset_version: d.discovery.version,
    development_dataset_path: d.development.path,
    development_dataset_version: d.development.version,
    workflow: {
      generation: {
        model: c.model,
        hypothesis: descriptions[c.model] + "; hypothesis to be falsified after costs",
        force_new: true,
        compile: true,
        register: true,
      },
      calibration: {
        ticker: c.ticker,
        ...(p.data_source !== "TEST_ONLY" ? { report_contract: "full-grid-local-filter-v2" } : {}),
        ...p.discovery,
        fast: f.fast,
        slow: f.slow,
        capital: s.capital,
        commission_percent: p.commission_percent,
        slippage_steps: p.slippage_steps,
        phases: { iterations: 2, out_of_sample_percent: 30, last_in_sample: false },
        filters: { min_trades: s.calibration_min_trades },
      },
      control: {
        ...p.development,
        min_trades: p.min_closed_trades,
        max_drawdown_percent: p.max_drawdown_percent,
        commission_stress_multiplier: s.commission_stress_multiplier,
        extra_slippage_steps: s.extra_slippage_steps,
      },
    },
  });
}
function childConfig(s: Spec, index: number): ArcConfig {
  // Session ownership is enforced by the operator adapter, not by an external-service claim
  // on child executors. The common parent budget remains the governing spend limit.
  return arcConfig.parse({ ...s.config, name: s.config.name + " / " + (index + 1) });
}
function choose(s: Spec, history: Step[]): Choice | null {
  const last = history.at(-1);
  if (!last)
    return {
      ticker: s.datasets[0]!.ticker,
      model: s.families[0]!.model,
      reason: "Initial reviewed mechanism in frozen universe",
      parent: null,
    };
  const used = (ticker: string, m: Model) => history.some((x) => x.ticker === ticker && x.model === m);
  let next: { ticker: string; model: Model } | undefined;
  if (last.diagnosis === "LOW_TRADE_COUNT") {
    const d = s.datasets.find((x) => !used(x.ticker, last.model));
    if (d) next = { ticker: d.ticker, model: last.model };
  } else if (["RETURN_OR_DRAWDOWN_FAILURE", "NO_ELIGIBLE_CALIBRATION"].includes(last.diagnosis)) {
    const f = s.families.find((x) => !used(last.ticker, x.model));
    if (f) next = { ticker: last.ticker, model: f.model };
  }
  return next
    ? {
        ...next,
        parent: last.experiment,
        reason: "Test alternative in response to " + last.diagnosis + " on " + last.ticker + "/" + last.model,
      }
    : null;
}
const schema = `
CREATE TABLE IF NOT EXISTS arc_native_adaptive(id TEXT PRIMARY KEY, manifest TEXT NOT NULL, state TEXT NOT NULL, driver TEXT, error TEXT, created_at TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS arc_native_adaptive_step(controller_id TEXT NOT NULL REFERENCES arc_native_adaptive(id), ordinal INTEGER NOT NULL, choice TEXT NOT NULL, child TEXT, hypothesis TEXT, result TEXT, PRIMARY KEY(controller_id,ordinal), UNIQUE(child)) STRICT;`;
async function store<T>(runs: string, fn: Parameters<typeof arcDb<T>>[1]): Promise<T> {
  return arcDb(runs, (db) => {
    db.exec(schema);
    return fn(db);
  });
}
const resultSchema = z.object({
  experimentId: z.string().regex(/^val_[0-9a-f]{32}$/),
  workflowId: z.string().regex(/^workflow_[0-9a-f]{32}$/),
  actualPasses: z.number().int().positive(),
  actualInvocations: z.number().int().positive(),
});
const summarySchema = z.object({
  scenarios: z
    .array(
      z.object({
        name: z.string(),
        status: z.literal("completed"),
        run: z.string(),
        metrics: z.object({ net_profit: z.number().finite() }).optional(),
        equity: z
          .object({
            reconciled: z.boolean(),
            closed_trades: z.number().int().nonnegative(),
            drawdown_percent: z.number().finite().nullable(),
          })
          .optional(),
      }),
    )
    .max(3),
  verdict: z.string(),
});
function diagnose(report: z.infer<typeof summarySchema>, s: Spec) {
  if (report.scenarios.length === 0 && report.verdict === "NEEDS_MORE_TESTING")
    return "NO_ELIGIBLE_CALIBRATION";
  const base = report.scenarios.find((x) => x.name === "base");
  if (!base?.equity?.reconciled || !base.metrics || base.equity.drawdown_percent === null)
    return "INSUFFICIENT_EVIDENCE";
  if (base.equity.closed_trades < s.config.protocol.min_closed_trades) return "LOW_TRADE_COUNT";
  if (base.metrics.net_profit <= 0 || base.equity.drawdown_percent > s.config.protocol.max_drawdown_percent)
    return "RETURN_OR_DRAWDOWN_FAILURE";
  return "NO_MEASURED_FAILURE";
}
async function preview(runs: string, raw: unknown) {
  const s = specSchema.parse(raw),
    c = s.config,
    p = c.protocol,
    b = c.budget;
  if (b.localWorkerLimits) throw Error("Use frozen adaptive runtime_limits, not child local worker limits");
  if (p.data_source !== "TEST_ONLY" && !s.runtime_limits)
    throw Error("Native adaptive ownership requires frozen runtime_limits");
  if (
    p.holdout ||
    p.require_sealed_holdout ||
    c.timeframes.length !== 1 ||
    c.timeframes[0] !== "Day" ||
    p.conditional_execution_model
  )
    throw Error("Adaptive development requires single daily timeframe and no holdout");
  if (p.data_source !== "TEST_ONLY" && p.data_source !== "Pinned local OsData TQBR")
    throw Error("Adaptive data source must be pinned historical OsData or explicit TEST_ONLY");
  if (p.data_source !== "TEST_ONLY" && p.min_closed_trades < 50)
    throw Error("Native development threshold cannot be lower than 50 trades");
  if (
    new Set(s.datasets.map((d) => d.ticker)).size !== s.datasets.length ||
    new Set(s.families.map((f) => f.model)).size !== s.families.length ||
    c.instruments.length !== s.datasets.length ||
    s.datasets.some((d) => !c.instruments.includes(d.ticker))
  )
    throw Error("Frozen instrument/model universe is inconsistent");
  if (
    !b.deadlineUtc ||
    Date.parse(b.deadlineUtc) <= Date.now() ||
    Date.parse(b.deadlineUtc) > Date.now() + b.maxWallTimeHours * 3600000 ||
    s.maxIterations > Math.min(b.maxIterations, b.maxHypotheses, b.maxHypothesisDepth + 1)
  )
    throw Error("Invalid shared absolute deadline or iteration/depth budget");
  const memory = await researchMemory(runs, { before: p.discovery.from });
  const prior = memory.evidence
    .filter((e) => c.instruments.includes(String(e.instrument)))
    .map((e) => e.id)
    .sort();
  if (!prior.length && p.data_source !== "TEST_ONLY")
    throw Error("No open prior archive evidence for the frozen universe");
  let maxPasses = 0;
  for (const d of s.datasets) {
    for (const interval of [p.discovery, p.development])
      if (!(await developmentDataAllowed(runs, d.ticker, interval.from, interval.to)))
        throw Error("Protected adaptive window");
    for (const f of s.families) {
      const plan = generationCyclePlan(
        c,
        "preview",
        cycle(s, { ticker: d.ticker, model: f.model, reason: "preview", parent: null }),
      );
      maxPasses = Math.max(maxPasses, plan.estimatedPasses);
    }
  }
  const stages = b.stagePassLimits,
    ind = b.independentReserve;
  if (
    s.maxIterations * maxPasses + (stages?.independent ?? 0) > b.maxBacktestPasses ||
    s.maxIterations * 5 + (ind?.nativeInvocations ?? 0) > b.maxExperimentRuns ||
    s.maxIterations + (ind?.queueIterations ?? 0) > b.maxIterations ||
    (stages &&
      (stages.screening < s.maxIterations ||
        stages.detailed < s.maxIterations * (maxPasses - 4) ||
        stages.development < s.maxIterations * 3))
  )
    throw Error("Shared budget cannot reserve bounded worst-case adaptive cycle");
  const manifest = {
    version: "NATIVE_ADAPTIVE_V1",
    spec: s,
    prior,
    policy: "MEASURED_SUCCESSOR_V1",
    maximumReservation: { passes: s.maxIterations * maxPasses, invocations: s.maxIterations * 5 },
  };
  return {
    manifest,
    preview_hash: arcFingerprint(manifest),
    classification: p.data_source === "TEST_ONLY" ? "TEST_ONLY" : "DEVELOPMENT_ONLY",
    permits_admission: false,
  };
}
export const previewNativeAdaptive = preview;
export async function prepareNativeAdaptive(runs: string, raw: unknown, approvedHash: string) {
  const planned = await preview(runs, raw);
  if (planned.preview_hash !== approvedHash) throw Error("Adaptive preview changed; review exact manifest");
  const id = identifier.parse("adaptive_" + approvedHash.slice(0, 32));
  await createBudgetGroup(runs, id, planned.manifest.spec.config.budget);
  await store(runs, (db) =>
    arcTransaction(db, () => {
      const prev = db.prepare("SELECT manifest FROM arc_native_adaptive WHERE id=?").get(id);
      if (prev && arcFingerprint(JSON.parse(String(prev.manifest))) !== arcFingerprint(planned.manifest))
        throw Error("Adaptive manifest conflict");
      if (!prev)
        db.prepare("INSERT INTO arc_native_adaptive VALUES(?,?,?,?,?,?)").run(
          id,
          JSON.stringify(planned.manifest),
          "READY",
          null,
          null,
          new Date().toISOString(),
        );
    }),
  );
  return nativeAdaptiveStatus(runs, id);
}
async function read(runs: string, id: string) {
  identifier.parse(id);
  return store(runs, (db) => {
    const r = db.prepare("SELECT * FROM arc_native_adaptive WHERE id=?").get(id);
    if (!r) throw Error("Unknown adaptive campaign");
    const raw = JSON.parse(String(r.manifest));
    const spec = specSchema.parse(raw.spec);
    const rows = db
      .prepare("SELECT * FROM arc_native_adaptive_step WHERE controller_id=? ORDER BY ordinal")
      .all(id);
    return {
      id,
      spec,
      manifest: raw as {
        version: string;
        spec: Spec;
        prior: string[];
        policy: string;
        maximumReservation: { passes: number; invocations: number };
      },
      state: statusSchema.parse(r.state),
      driver: r.driver,
      error: r.error,
      rows,
    };
  });
}
export async function nativeAdaptiveStatus(runs: string, id: string) {
  const c = await read(runs, id);
  const steps = c.rows.map((r) => ({
    index: Number(r.ordinal),
    choice: JSON.parse(String(r.choice)),
    campaign: r.child,
    hypothesis: r.hypothesis,
    result: r.result ? JSON.parse(String(r.result)) : null,
  }));
  return {
    id,
    state: c.state,
    active_driver: Boolean(c.driver),
    error: c.error,
    manifest_hash: arcFingerprint(c.manifest),
    objective: c.spec.config.request,
    protocol: c.spec.config.protocol,
    classification: c.spec.config.protocol.data_source === "TEST_ONLY" ? "TEST_ONLY" : "DEVELOPMENT_ONLY",
    permits_admission: false,
    prior_evidence: c.manifest.prior,
    maximum_reservation: c.manifest.maximumReservation,
    steps,
    budget: await sharedBudgetStatus(runs, id),
  };
}
export async function transitionNativeAdaptive(
  runs: string,
  id: string,
  action: "pause" | "resume" | "cancel",
) {
  const c = await read(runs, id);
  await store(runs, (db) =>
    arcTransaction(db, () => {
      const next: State =
        action === "pause" ? "PAUSED" : action === "cancel" ? "CANCELLED" : c.driver ? "RUNNING" : "READY";
      const allowed =
        action === "pause"
          ? ["READY", "RUNNING"]
          : action === "resume"
            ? ["PAUSED", "BLOCKED"]
            : ["READY", "RUNNING", "PAUSED", "BLOCKED", "RECONCILIATION_REQUIRED"];
      if (
        !allowed.includes(c.state) ||
        db.prepare("UPDATE arc_native_adaptive SET state=? WHERE id=? AND state=?").run(next, id, c.state)
          .changes !== 1
      )
        throw Error("Invalid adaptive transition");
    }),
  );
  if (action === "cancel") {
    const last = (await read(runs, id)).rows.at(-1);
    if (last?.child && !last.result) {
      const member = await campaignStatus(runs, String(last.child));
      if (["DRAFT", "READY", "RUNNING", "PAUSED", "PAUSING", "BUDGET_EXHAUSTED"].includes(member.state))
        await transitionCampaign(runs, String(last.child), "cancel");
    }
  }
  return nativeAdaptiveStatus(runs, id);
}
type Dispatch = (
  child: string,
  spec: Spec,
  workflowCycle: ReturnType<typeof cycle>,
) => Promise<Awaited<ReturnType<typeof campaignStatus>>>;
/** Trusted host boundary. TEST_ONLY dispatcher is injected explicitly; no arbitrary code from command input. */
async function claimNativeAdaptive(runs: string, id: string) {
  const driver = JSON.stringify({ token: randomUUID(), pid: process.pid });
  const claim = await store(runs, (db) =>
    arcTransaction(db, () =>
      db
        .prepare(
          `UPDATE arc_native_adaptive SET state='RUNNING',driver=?,error=NULL WHERE id=? AND state IN ('READY','RUNNING') AND driver IS NULL
          AND NOT EXISTS (SELECT 1 FROM arc_job j JOIN arc_budget_member m ON m.campaign_id=j.campaign_id
            WHERE m.group_id=arc_native_adaptive.id AND j.state IN ('RUNNING','UNCERTAIN'))`,
        )
        .run(driver, id),
    ),
  );
  if (claim.changes !== 1)
    throw Error("Adaptive campaign not ready or another driver owns it; reconcile before retry");
  return driver;
}
async function driveNativeAdaptive(
  runs: string,
  id: string,
  dispatch: Dispatch,
  steps = 1,
  claimed?: string,
) {
  z.number().int().min(1).max(10).parse(steps);
  const driver = claimed ?? (await claimNativeAdaptive(runs, id));
  async function ready() {
    for (;;) {
      const c = await read(runs, id);
      if (c.driver !== driver) throw Error("Adaptive driver no longer owns claim");
      if (c.state !== "PAUSED" || !claimed) return c;
      if (Date.now() >= Date.parse(c.spec.config.budget.deadlineUtc ?? ""))
        throw Error("Adaptive deadline expired while paused");
      await wait(250);
    }
  }
  try {
    for (let n = 0; n < steps; n++) {
      const c = await ready();
      if (c.state !== "RUNNING") break;
      if (Date.now() >= Date.parse(c.spec.config.budget.deadlineUtc ?? ""))
        throw Error("Adaptive deadline expired");
      const history = c.rows.filter((r) => r.result).map((r) => JSON.parse(String(r.result)) as Step);
      for (const prev of history) {
        if (
          !(await checkDevelopmentArchive(runs, prev.experiment)) ||
          !(await developmentDataAllowed(
            runs,
            prev.ticker,
            c.spec.config.protocol.development.from,
            c.spec.config.protocol.development.to,
          )) ||
          arcFingerprint(await getExperimentArtifact(runs, prev.experiment, "summary.json")) !==
            prev.summaryHash
        )
          throw Error("Previously settled adaptive development evidence changed or is protected");
      }
      const choice = history.length < c.spec.maxIterations ? choose(c.spec, history) : null;
      if (!choice) {
        await store(runs, (db) =>
          db
            .prepare(
              "UPDATE arc_native_adaptive SET state='COMPLETED' WHERE id=? AND driver=? AND state='RUNNING'",
            )
            .run(id, driver),
        );
        break;
      }
      const i = history.length;
      await store(runs, (db) =>
        arcTransaction(db, () => {
          if (
            !db
              .prepare("SELECT 1 FROM arc_native_adaptive WHERE id=? AND driver=? AND state='RUNNING'")
              .get(id, driver)
          )
            throw Error("Adaptive dispatch interrupted before admission");
          const old = db
            .prepare("SELECT choice FROM arc_native_adaptive_step WHERE controller_id=? AND ordinal=?")
            .get(id, i);
          if (old && arcFingerprint(JSON.parse(String(old.choice))) !== arcFingerprint(choice))
            throw Error("Adaptive replay choice mismatch");
          if (!old)
            db.prepare(
              "INSERT INTO arc_native_adaptive_step(controller_id,ordinal,choice) VALUES(?,?,?)",
            ).run(id, i, JSON.stringify(choice));
        }),
      );
      const member = await createLinkedCampaign(
        runs,
        id,
        "iteration-" + i,
        childConfig(c.spec, i),
        "research",
      );
      await store(runs, (db) =>
        db
          .prepare(
            "UPDATE arc_native_adaptive_step SET child=? WHERE controller_id=? AND ordinal=? AND (child IS NULL OR child=?)",
          )
          .run(member.id, id, i, member.id),
      );
      const current = await campaignStatus(runs, member.id);
      const input = cycle(c.spec, choice);
      const sources = [...new Set([...c.manifest.prior, ...(choice.parent ? [choice.parent] : [])])];
      const visible = await researchMemory(runs, {
        before: c.spec.config.protocol.discovery.from,
        ids: new Set(c.manifest.prior),
      });
      const known = new Set(visible.evidence.map((e) => e.id));
      if (c.manifest.prior.some((id) => !known.has(id)))
        throw Error("Frozen prior evidence is unavailable or protected");
      if (choice.parent) {
        if (
          !history.some((x) => x.experiment === choice.parent) ||
          !(await checkDevelopmentArchive(runs, choice.parent))
        )
          throw Error("Unknown or protected parent");
        known.add(choice.parent);
      }
      if (
        choice.parent &&
        !(
          await researchMemory(runs, {
            ids: new Set([choice.parent]),
            through: c.spec.config.protocol.development.to,
          })
        ).evidence.some((e) => e.id === choice.parent)
      ) {
        // Validation meta may have no instrument interval in some legacy archives; its exact job
        // settlement remains checked below. Never use an unlinked external validation ID.
        if (!history.some((x) => x.experiment === choice.parent))
          throw Error("Unknown adaptive parent evidence");
      }
      const hypothesis = {
        title: choice.model + " on " + choice.ticker,
        family: choice.model,
        mechanism: input.workflow.generation.hypothesis,
        features: [choice.model],
        entryRule: "Reviewed completed-candle signal",
        exitRule: "Reviewed causal opposite signal",
        falsification: "Reject under preregistered development thresholds and costs",
        requiredData: ["OHLCV"],
        author: "ARC_DETERMINISTIC_POLICY",
        modelVersion: null,
        promptVersion: "NATIVE_ADAPTIVE_V1",
        sources,
        evidence: "USER_HYPOTHESIS",
        parentId: null,
        evolutionReason: choice.parent ? choice.reason : null,
      };
      const critique = critiqueResearchProposal(
        {
          mechanism: hypothesis.mechanism,
          refutation: hypothesis.falsification,
          requiredData: hypothesis.requiredData,
          evidenceIds: sources,
          usesSealedResults: false,
        },
        known,
      );
      if (
        critique.decision !== "ELIGIBLE_FOR_PLANNING" &&
        !(c.spec.config.protocol.data_source === "TEST_ONLY" && !sources.length)
      )
        throw Error("Adaptive hypothesis rejected by critic");
      if (current.hypotheses.length > 1) throw Error("Unexpected child hypothesis count");
      const h = current.hypotheses[0] ?? (await addHypothesis(runs, member.id, hypothesis));
      const frozen = await campaignStatus(runs, member.id);
      if (
        frozen.hypotheses.length !== 1 ||
        frozen.hypotheses[0]?.id !== h.id ||
        arcFingerprint(frozen.hypotheses[0]?.body) !== arcFingerprint(hypothesis)
      )
        throw Error("Adaptive hypothesis changed");
      await store(runs, (db) =>
        db
          .prepare(
            "UPDATE arc_native_adaptive_step SET hypothesis=? WHERE controller_id=? AND ordinal=? AND (hypothesis IS NULL OR hypothesis=?)",
          )
          .run(h.id, id, i, h.id),
      );
      if (!frozen.jobs.length) await planArcGenerationCycle(runs, member.id, h.id, input);
      else {
        const job = await store(runs, (db) =>
          db.prepare("SELECT body FROM arc_job WHERE campaign_id=?").all(member.id),
        );
        if (
          job.length !== 1 ||
          arcFingerprint(JSON.parse(String(job[0]!.body))) !==
            arcFingerprint(generationCyclePlan(frozen.config, h.id, input))
        )
          throw Error("Adaptive child job changed");
      }
      const before = await campaignStatus(runs, member.id);
      if (before.jobs.some((j) => ["RUNNING", "UNCERTAIN"].includes(String(j.state))))
        throw Error("Uncertain native work requires reconciliation");
      const fresh = await ready();
      if (fresh.state !== "RUNNING") break;
      if (before.state === "PAUSED" && before.jobs.every((job) => job.state === "QUEUED"))
        await transitionCampaign(runs, member.id, "resume");
      if (before.state !== "COMPLETED") await dispatch(member.id, c.spec, input);
      const settled = await campaignStatus(runs, member.id);
      if (settled.state !== "COMPLETED") throw Error("Child not settled: " + settled.state);
      const job = settled.jobs[0];
      if (
        settled.jobs.length !== 1 ||
        !job ||
        job.id !== before.jobs[0]?.id ||
        job.state !== "COMPLETED" ||
        !job.result
      )
        throw Error("No settled native generation result");
      const result = resultSchema.parse(JSON.parse(String(job.result)));
      if (job.experiment_id !== result.experimentId || job.actual_passes !== result.actualPasses)
        throw Error("Child settlement mismatch");
      const reconstructed = await reconcileArcGenerationCycle(
        runs,
        generationCyclePlan(settled.config, h.id, input),
        result.workflowId,
        String(job.id),
      );
      if (
        reconstructed.experimentId !== result.experimentId ||
        reconstructed.actualPasses !== result.actualPasses ||
        reconstructed.actualInvocations !== result.actualInvocations
      )
        throw Error("Adaptive validation archive reconciliation mismatch");
      if (
        !(await developmentDataAllowed(
          runs,
          choice.ticker,
          c.spec.config.protocol.development.from,
          c.spec.config.protocol.development.to,
        ))
      )
        throw Error("Protected adaptive development evidence");
      const rawSummary = await getExperimentArtifact(runs, result.experimentId, "summary.json");
      const summary = summarySchema.parse(rawSummary);
      const base = summary.scenarios.find((x) => x.name === "base");
      if (base && c.spec.config.protocol.data_source !== "TEST_ONLY") {
        const archived = z
          .object({ metrics: z.object({ net_profit: z.number().finite() }) })
          .parse(await getExperimentArtifact(runs, base.run, "summary.json"));
        const eq = realizedEquity(
          await getExperimentArtifact(runs, base.run, "ostester-report.json"),
          c.spec.capital,
          archived.metrics.net_profit,
        );
        if (
          base.metrics?.net_profit !== archived.metrics.net_profit ||
          base.equity?.closed_trades !== eq.closed_trades ||
          base.equity?.reconciled !== eq.reconciled ||
          base.equity?.drawdown_percent !== eq.drawdown_percent
        )
          throw Error("Development scenario financial evidence does not reconcile");
      }
      const observation: Step = {
        ...choice,
        index: i,
        child: member.id,
        hypothesis: h.id,
        experiment: result.experimentId,
        scenario: summary.scenarios.find((x) => x.name === "base")?.run ?? null,
        diagnosis: diagnose(summary, c.spec),
        passes: result.actualPasses,
        invocations: result.actualInvocations,
        summaryHash: arcFingerprint(rawSummary),
        workflowId: result.workflowId,
      };
      await store(runs, (db) =>
        arcTransaction(db, () => {
          if (!db.prepare("SELECT 1 FROM arc_native_adaptive WHERE id=? AND driver=?").get(id, driver))
            throw Error("Adaptive driver lost claim during settlement");
          const r = db
            .prepare("SELECT result FROM arc_native_adaptive_step WHERE controller_id=? AND ordinal=?")
            .get(id, i);
          if (r?.result && arcFingerprint(JSON.parse(String(r.result))) !== arcFingerprint(observation))
            throw Error("Conflicting settled observation");
          db.prepare("UPDATE arc_native_adaptive_step SET result=? WHERE controller_id=? AND ordinal=?").run(
            JSON.stringify(observation),
            id,
            i,
          );
        }),
      );
      if (!choose(c.spec, [...history, observation]) || i + 1 >= c.spec.maxIterations) {
        await store(runs, (db) =>
          db
            .prepare(
              "UPDATE arc_native_adaptive SET state='COMPLETED' WHERE id=? AND driver=? AND state='RUNNING'",
            )
            .run(id, driver),
        );
        break;
      }
    }
  } catch (error) {
    const c = await read(runs, id),
      last = c.rows.at(-1);
    const member = last?.child ? await campaignStatus(runs, String(last.child)) : null;
    const uncertain = member?.jobs.some((j) => ["RUNNING", "UNCERTAIN"].includes(String(j.state)));
    // Never retain secrets from a native error or arbitrary hosted transport in controller reports.
    const reason = uncertain
      ? "Uncertain child work; operator reconciliation required"
      : "Adaptive dispatch or evidence check did not settle";
    await store(runs, (db) =>
      db
        .prepare("UPDATE arc_native_adaptive SET state=?,error=? WHERE id=? AND driver=? AND state='RUNNING'")
        .run(uncertain ? "RECONCILIATION_REQUIRED" : "BLOCKED", reason, id, driver),
    );
    throw error;
  } finally {
    // A native driver owns the guardian until it has closed its kernel job.
    if (!claimed)
      await store(runs, (db) =>
        db
          .prepare(
            "UPDATE arc_native_adaptive SET driver=NULL,state=CASE WHEN state='RUNNING' THEN 'PAUSED' ELSE state END WHERE id=? AND driver=?",
          )
          .run(id, driver),
      );
  }
  return nativeAdaptiveStatus(runs, id);
}
export async function runTestOnlyNativeAdaptive(
  runs: string,
  id: string,
  invoke: Parameters<typeof runArcGenerationCycle>[2],
  steps = 1,
) {
  const c = await read(runs, id);
  if (c.spec.config.protocol.data_source !== "TEST_ONLY") throw Error("Fixture adapter requires TEST_ONLY");
  return driveNativeAdaptive(runs, id, (child) => runArcGenerationCycle(runs, child, invoke), steps);
}
/** A dedicated host-configured owned session, never an arbitrary MCP endpoint or key. */
export async function runNativeAdaptive(env: NodeJS.ProcessEnv, runs: string, id: string, steps?: number) {
  const c = await read(runs, id);
  const limits = c.spec.runtime_limits;
  if (c.spec.config.protocol.data_source === "TEST_ONLY" || !limits)
    throw Error("Native adaptive run requires a frozen DEVELOPMENT manifest and limits");
  if (c.state !== "READY" && c.state !== "RUNNING")
    throw Error("Adaptive campaign must be explicitly resumed");
  const e = z
    .strictObject({
      profileRoot: z.string().refine(isAbsolute),
      pythonExecutable: z.string().refine(isAbsolute),
      dotnetRoot: z.string().refine(isAbsolute),
      port: z.number().int().min(1024).max(65535),
      exeSha256: z.string().regex(/^[a-f0-9]{64}$/),
      dllSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .parse({
      profileRoot: env.OSENGINE_ARC_OWNED_PROFILE,
      pythonExecutable: env.OSENGINE_ARC_PYTHON,
      dotnetRoot: env.OSENGINE_ARC_DOTNET_ROOT,
      port: Number(env.OSENGINE_ARC_PORT),
      exeSha256: env.OSENGINE_ARC_EXE_SHA256,
      dllSha256: c.spec.config.protocol.engine_version.split("+sha256:").at(-1),
    });
  const { withOwnedOsEngine } = await import("./arc-owned-osengine.js");
  const requestedSteps = z
    .number()
    .int()
    .min(1)
    .max(10)
    .parse(steps ?? c.spec.maxIterations);
  if (requestedSteps !== c.spec.maxIterations)
    throw Error(
      "Native one-shot profile must reserve the entire bounded campaign; use pause/cancel rather than a short start",
    );
  const claim = await claimNativeAdaptive(runs, id);
  const abort = new AbortController();
  let monitoring = false;
  const timer = setInterval(async () => {
    if (monitoring || abort.signal.aborted) return;
    monitoring = true;
    try {
      if ((await read(runs, id)).state === "CANCELLED") abort.abort(Error("Adaptive cancellation"));
    } catch {
      abort.abort(Error("Adaptive status unavailable"));
    } finally {
      monitoring = false;
    }
  }, 250);
  try {
    await withOwnedOsEngine(
      {
        ...e,
        mode: "IsTester",
        startupTimeoutMs: 25000,
        controllerId: id,
        ...(env.OSENGINE_ARC_RESOURCE_BIN ? { resourceSourceBin: env.OSENGINE_ARC_RESOURCE_BIN } : {}),
        ...(env.OSENGINE_ARC_TEMPLATE_BIN || env.OSENGINE_ARC_READY_BIN_SHA256
          ? {
              reprovision: {
                templateBin: env.OSENGINE_ARC_TEMPLATE_BIN ?? "",
                readyBinSha256: env.OSENGINE_ARC_READY_BIN_SHA256 ?? "",
              },
            }
          : {}),
      },
      limits,
      Date.parse(c.spec.config.budget.deadlineUtc ?? ""),
      abort.signal,
      async (session) =>
        driveNativeAdaptive(
          runs,
          id,
          async (child) => {
            await session.attest();
            return runPinnedNativeArcGenerationCycle(session.env, runs, child, {
              signal: session.signal,
              compile: session.compile,
              attest: () => session.attest(),
              verify: (status) => session.verifyTerminal(status),
            });
          },
          requestedSteps,
          claim,
        ),
    );
  } finally {
    clearInterval(timer);
    await store(runs, (db) =>
      db
        .prepare(
          "UPDATE arc_native_adaptive SET driver=NULL,state=CASE WHEN state='RUNNING' THEN 'BLOCKED' ELSE state END WHERE id=? AND driver=?",
        )
        .run(id, claim),
    );
  }
  return nativeAdaptiveStatus(runs, id);
}
export async function hasNativeAdaptiveChild(runs: string, campaign: string) {
  return store(
    runs,
    (db) =>
      !!db
        .prepare(
          "SELECT 1 FROM arc_budget_member m JOIN arc_native_adaptive a ON a.id=m.group_id WHERE m.campaign_id=?",
        )
        .get(campaign),
  );
}

/** A dead driver claim can be abandoned only after OS PID absence and child reconciliation.
 * Live/reused PID or inaccessible process is intentionally not treated as dead. */
export async function recoverNativeAdaptive(runs: string, id: string) {
  const c = await read(runs, id);
  if (!["RUNNING", "PAUSED", "BLOCKED", "RECONCILIATION_REQUIRED"].includes(c.state))
    throw Error("Adaptive recovery unavailable in this state");
  if (c.driver) {
    const claim = z
      .object({ token: z.string(), pid: z.number().int().positive() })
      .parse(JSON.parse(String(c.driver)));
    try {
      process.kill(claim.pid, 0);
      throw Error("Recorded adaptive driver may still exist");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  const driver = JSON.stringify({ token: randomUUID(), pid: process.pid });
  const claimed = await store(runs, (db) =>
    db
      .prepare(
        "UPDATE arc_native_adaptive SET driver=?,state='RECONCILIATION_REQUIRED' WHERE id=? AND driver IS ? AND state=?",
      )
      .run(driver, id, c.driver ?? null, c.state),
  );
  if (claimed.changes !== 1) throw Error("Adaptive recovery raced another driver");
  let complete = false;
  try {
    const linked = await store(runs, (db) =>
      db
        .prepare(
          "SELECT campaign_id FROM arc_budget_member WHERE group_id=? AND role='research' AND logical_key GLOB 'iteration-[0-9]*'",
        )
        .all(id),
    );
    for (const row of linked) {
      const child = await campaignStatus(runs, String(row.campaign_id));
      if (
        (!child.jobs.length && child.state === "DRAFT") ||
        (child.jobs.length === 1 && child.jobs[0]?.state === "COMPLETED" && child.state === "COMPLETED") ||
        (child.jobs.length === 1 &&
          child.jobs[0]?.state === "QUEUED" &&
          ["READY", "RUNNING", "PAUSED"].includes(child.state))
      )
        continue;
      if (child.jobs.length !== 1 || !["RUNNING", "PAUSING", "PAUSED"].includes(child.state))
        throw Error("Reconcile unexpected adaptive child state");
      const settled = await recoverCampaign(
        runs,
        child.id,
        async (job) => {
          if (job.plan.kind !== "generation_cycle") throw Error("Unexpected adaptive job kind");
          const matches = await store(runs, (db) => {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_report'").get())
              return [];
            return db
              .prepare(`SELECT id FROM agent_report WHERE json_extract(body,'$.arc_owner.jobId')=?
            AND json_extract(body,'$.arc_owner.campaignId')=? LIMIT 2`)
              .all(job.id, child.id);
          });
          if (matches.length !== 1) return null;
          // Invalid or incomplete evidence leaves the existing reservation uncertain.
          return reconcileArcGenerationCycle(runs, job.plan, String(matches[0]!.id), job.id).catch(
            () => null,
          );
        },
        { completeIfSettled: true },
      );
      if (settled.state !== "COMPLETED") throw Error("Reconcile uncertain child before adaptive recovery");
    }
    complete = true;
  } finally {
    await store(runs, (db) =>
      db
        .prepare(`UPDATE arc_native_adaptive SET driver=NULL,
      state=CASE WHEN state='CANCELLED' THEN state ELSE ? END,error=? WHERE id=? AND driver=?`)
        .run(
          complete ? "PAUSED" : "RECONCILIATION_REQUIRED",
          complete ? null : "Unverified child work; reservation retained",
          id,
          driver,
        ),
    );
  }
  return nativeAdaptiveStatus(runs, id);
}
