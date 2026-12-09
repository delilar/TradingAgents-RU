// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { addHypothesis, arcFingerprint, arcHypothesis, campaignStatus } from "./arc-core.js";
import {
  arcGenerationCycleInput,
  generationCyclePlan,
  planArcGenerationCycle,
  runArcGenerationCycle,
} from "./arc-generation-cycle.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { developmentDataAllowed } from "./data-exposure.js";
import { getExperimentArtifact } from "./experiment-store.js";
import { critiqueResearchProposal, researchMemory } from "./research-intelligence.js";

const limit = z.number().int().positive().max(100000);
const pilotInput = z.strictObject({
  version: z.literal("TEST_ONLY_COMPOUND_EVOLUTION_V1"),
  limits: z.strictObject({
    iterations: limit,
    initial: limit,
    optimization: limit,
    validation: limit,
    invocations: limit,
  }),
  candidates: z
    .array(
      z.strictObject({
        campaign: z.string().min(1),
        hypothesis: arcHypothesis,
        cycle: arcGenerationCycleInput,
      }),
    )
    .min(2)
    .max(16),
});
type Pilot = z.infer<typeof pilotInput>;
type Candidate = Pilot["candidates"][number];
type Invoke = Parameters<typeof runArcGenerationCycle>[2];
const same = (a: unknown, b: unknown) => arcFingerprint(a) === arcFingerprint(b);
const manifestAction = "TEST_ONLY_COMPOUND_EVOLUTION_V1";

async function freeze(runs: string, pilot: Pilot) {
  const ids = pilot.candidates.map((c) => c.campaign);
  if (new Set(ids).size !== ids.length) throw Error("Repeated compound campaign");
  const hash = arcFingerprint(pilot);
  const manifests = () =>
    arcDb(runs, (db) =>
      ids.map((id) =>
        db
          .prepare("SELECT body FROM arc_decision WHERE campaign_id=? AND json_extract(body,'$.action')=?")
          .get(id, manifestAction),
      ),
    );
  const registered = await manifests();
  if (registered.some(Boolean)) {
    if (!registered.every((r) => r && JSON.parse(String(r.body)).hash === hash))
      throw Error("Compound pilot manifest is immutable");
    return;
  }
  const anchor = await campaignStatus(runs, ids[0]!);
  if (anchor.config.protocol.data_source !== "TEST_ONLY" || anchor.config.protocol.holdout)
    throw Error("TEST_ONLY campaign required");
  const known = new Set(
    (await researchMemory(runs, { before: anchor.config.protocol.discovery.from })).evidence.map((e) => e.id),
  );
  let largestGrid = 0;
  const identities = new Set<string>();
  for (const c of pilot.candidates) {
    const member = await campaignStatus(runs, c.campaign);
    const cfg = member.config;
    if (
      member.state !== "DRAFT" ||
      member.hypotheses.length ||
      member.jobs.length ||
      cfg.protocol.data_source !== "TEST_ONLY" ||
      cfg.protocol.holdout ||
      cfg.execution.liveTradingEnabled ||
      !same({ ...cfg, name: "" }, { ...anchor.config, name: "" })
    )
      throw Error("Pilot requires matching empty TEST_ONLY campaigns and no holdout");
    const h = c.hypothesis,
      w = c.cycle.workflow;
    if (
      h.parentId ||
      h.evolutionReason ||
      h.family !== w.generation.model ||
      h.mechanism !== w.generation.hypothesis ||
      critiqueResearchProposal(
        {
          mechanism: h.mechanism,
          refutation: h.falsification,
          requiredData: h.requiredData,
          evidenceIds: h.sources,
          usesSealedResults: false,
        },
        known,
      ).decision !== "ELIGIBLE_FOR_PLANNING"
    )
      throw Error("Compound candidate failed evidence or model review");
    const plan = generationCyclePlan(cfg, "candidate", c.cycle);
    const identity = arcFingerprint({ strategy: plan.strategyVersion, ticker: plan.ticker });
    if (identities.has(identity)) throw Error("Duplicate compound family/instrument");
    identities.add(identity);
    for (const period of [cfg.protocol.discovery, cfg.protocol.development]) {
      if (!(await developmentDataAllowed(runs, plan.ticker, period.from, period.to)))
        throw Error("Protected compound window");
    }
    largestGrid = Math.max(largestGrid, plan.estimatedPasses - 4);
  }
  const l = pilot.limits;
  const b = anchor.config.budget;
  const deadline = b.deadlineUtc ? Date.parse(b.deadlineUtc) : NaN;
  if (
    !Number.isFinite(deadline) ||
    deadline <= Date.now() ||
    deadline > Date.now() + b.maxWallTimeHours * 3600000
  )
    throw Error("A shared absolute pilot deadline within the frozen wall-time budget is required");
  const stages = b.stagePassLimits;
  if (
    l.iterations > Math.min(b.maxHypotheses, b.maxIterations) ||
    l.invocations > b.maxExperimentRuns ||
    l.initial + l.optimization + l.validation > b.maxBacktestPasses ||
    (stages &&
      (l.initial > stages.screening || l.optimization > stages.detailed || l.validation > stages.development))
  )
    throw Error("Compound manifest exceeds shared campaign budget");
  if (
    l.iterations > ids.length ||
    l.initial < l.iterations ||
    l.optimization < largestGrid * l.iterations ||
    l.validation < 3 * l.iterations ||
    l.invocations < 5 * l.iterations
  )
    throw Error("Insufficient compound stage budget");
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      for (const id of ids) {
        const exists = db
          .prepare("SELECT body FROM arc_decision WHERE campaign_id=? AND json_extract(body,'$.action')=?")
          .get(id, manifestAction);
        if (exists && JSON.parse(String(exists.body)).hash !== hash)
          throw Error("Conflicting compound reservation");
        if (
          !exists &&
          !db
            .prepare(
              "SELECT 1 FROM arc_campaign c WHERE c.id=? AND c.state='DRAFT' AND NOT EXISTS(SELECT 1 FROM arc_job j WHERE j.campaign_id=c.id) AND NOT EXISTS(SELECT 1 FROM arc_hypothesis h WHERE h.campaign_id=c.id)",
            )
            .get(id)
        )
          throw Error("Compound campaign changed before freeze");
        if (!exists)
          db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
            id,
            new Date().toISOString(),
            JSON.stringify({
              action: manifestAction,
              hash,
              anchor: ids[0],
              ...(id === ids[0] ? { pilot } : {}),
            }),
          );
      }
    }),
  );
}
const validation = z.object({
  scenarios: z.array(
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
  ),
});
type Step = {
  campaign: string;
  hypothesis: string;
  experiment: string;
  scenario: string | null;
  diagnosis: string;
  passes: number;
  invocations: number;
  optimization: number;
  validation: number;
};
function nextCandidate(current: Candidate, remaining: Candidate[], diagnosis: string) {
  const w = current.cycle.workflow;
  return remaining.find((c) => {
    const other = c.cycle.workflow;
    if (diagnosis === "LOW_TRADE_COUNT")
      return (
        other.calibration.ticker !== w.calibration.ticker &&
        same(other.generation, w.generation) &&
        same({ ...other.calibration, ticker: "" }, { ...w.calibration, ticker: "" }) &&
        same(other.control, w.control)
      );
    return (
      diagnosis === "RETURN_OR_DRAWDOWN_FAILURE" &&
      other.calibration.ticker === w.calibration.ticker &&
      other.generation.model !== w.generation.model &&
      same(other.control, w.control) &&
      same(other.calibration, w.calibration)
    );
  });
}

/** TEST_ONLY adapter boundary. Replaying reconstructs the lineage from settled owned workflow archives;
 * a per-call step limit permits interruption only at a settled boundary. Unknown jobs are never retried. */
export async function runCompoundResearchPilot(runs: string, raw: unknown, invoke: Invoke, steps = 16) {
  const pilot = pilotInput.parse(raw);
  z.number().int().min(1).max(16).parse(steps);
  await freeze(runs, pilot);
  const history: Step[] = [];
  let candidate: Candidate | undefined = pilot.candidates[0],
    dispatched = 0;
  while (candidate && history.length < pilot.limits.iterations) {
    let member = await campaignStatus(runs, candidate.campaign);
    const parent = history.at(-1);
    const h = arcHypothesis.parse({
      ...candidate.hypothesis,
      sources: [
        ...new Set([
          ...candidate.hypothesis.sources,
          ...(parent ? [parent.experiment, ...(parent.scenario ? [parent.scenario] : [])] : []),
        ]),
      ],
      evolutionReason: parent
        ? `Test ${parent.diagnosis} observed in ${parent.hypothesis} (${parent.experiment})`
        : null,
    });
    let hypothesis = member.hypotheses[0];
    if (member.hypotheses.length > 1 || (hypothesis && !same(hypothesis.body, h)))
      throw Error("Compound hypothesis lineage mismatch");
    if (!hypothesis) {
      if (member.state !== "DRAFT") return { status: member.state, history };
      const added = await addHypothesis(runs, candidate.campaign, h);
      member = await campaignStatus(runs, candidate.campaign);
      hypothesis = member.hypotheses[0];
      if (
        member.hypotheses.length !== 1 ||
        !hypothesis ||
        hypothesis.id !== added.id ||
        !same(hypothesis.body, h)
      )
        throw Error("Compound hypothesis lineage changed before planning");
    }
    const expected = generationCyclePlan(member.config, hypothesis.id, candidate.cycle);
    if (!member.jobs.length) {
      await planArcGenerationCycle(runs, candidate.campaign, hypothesis.id, candidate.cycle);
      member = await campaignStatus(runs, candidate.campaign);
    }
    const job = member.jobs[0];
    if (member.jobs.length !== 1 || !job) throw Error("Unrelated compound job");
    const stored = await arcDb(runs, (db) =>
      db.prepare("SELECT body FROM arc_job WHERE id=? AND campaign_id=?").get(String(job.id), member.id),
    );
    if (!stored || !same(JSON.parse(String(stored.body)), expected)) throw Error("Unrelated compound job");
    if (job.state === "UNCERTAIN" || job.state === "RUNNING")
      return { status: "RECONCILIATION_REQUIRED", history, campaign: member.id };
    if (member.state === "CANCELLED" || member.state === "FAILED" || member.state === "BUDGET_EXHAUSTED")
      return { status: member.state, history };
    if (job.state !== "COMPLETED") {
      if (dispatched >= steps) return { status: "PAUSED_AT_BOUNDARY", history };
      if (member.state === "PAUSED") return { status: "PAUSED", history, campaign: member.id };
      dispatched++;
      member = await runArcGenerationCycle(runs, member.id, invoke);
      if (member.state !== "COMPLETED") return { status: member.state, history, campaign: member.id };
    } else if (member.state === "PAUSED") {
      return { status: "PAUSED", history, campaign: member.id };
    } else if (member.state !== "COMPLETED") {
      member = await runArcGenerationCycle(runs, member.id, invoke);
      if (member.state !== "COMPLETED") return { status: member.state, history, campaign: member.id };
    }
    const result = z
      .object({
        experimentId: z.string().regex(/^val_[0-9a-f]{32}$/),
        actualPasses: z.number().int().positive(),
        actualInvocations: z.number().int().positive(),
      })
      .parse(JSON.parse(String(member.jobs[0]!.result)));
    const w = candidate.cycle.workflow;
    if (!(await developmentDataAllowed(runs, w.calibration.ticker, w.control.from, w.control.to)))
      throw Error("Protected development evidence");
    const report = validation.parse(await getExperimentArtifact(runs, result.experimentId, "summary.json"));
    const opt = result.actualPasses - 1 - report.scenarios.length;
    const used = history.reduce(
      (a, h) => ({
        optimization: a.optimization + h.optimization,
        validation: a.validation + h.validation,
        invocations: a.invocations + h.invocations,
      }),
      { optimization: 0, validation: 0, invocations: 0 },
    );
    if (
      opt < 1 ||
      opt > expected.estimatedPasses - 4 ||
      ![0, 3].includes(report.scenarios.length) ||
      result.actualInvocations !== 2 + report.scenarios.length ||
      history.length + 1 > pilot.limits.initial ||
      used.optimization + opt > pilot.limits.optimization ||
      used.validation + report.scenarios.length > pilot.limits.validation ||
      used.invocations + result.actualInvocations > pilot.limits.invocations
    )
      throw Error("Settled compound usage exceeds frozen stage envelope");
    const base = report.scenarios.find((s) => s.name === "base");
    const diagnosis =
      !base?.equity?.reconciled || !base.metrics
        ? "INSUFFICIENT_EVIDENCE"
        : base.equity.closed_trades < w.control.min_trades
          ? "LOW_TRADE_COUNT"
          : base.metrics.net_profit <= 0 ||
              (base.equity.drawdown_percent !== null &&
                base.equity.drawdown_percent > w.control.max_drawdown_percent)
            ? "RETURN_OR_DRAWDOWN_FAILURE"
            : base.equity.drawdown_percent === null
              ? "INSUFFICIENT_EVIDENCE"
              : "NO_MEASURED_FAILURE";
    const step = {
      campaign: member.id,
      hypothesis: hypothesis.id,
      experiment: result.experimentId,
      scenario: base?.run ?? null,
      diagnosis,
      passes: result.actualPasses,
      invocations: result.actualInvocations,
      optimization: opt,
      validation: report.scenarios.length,
    };
    await arcDb(runs, (db) =>
      arcTransaction(db, () => {
        const body = {
          action: "COMPOUND_EVOLUTION_OBSERVATION",
          step,
          priorCampaign: parent?.campaign ?? null,
          priorHypothesis: parent?.hypothesis ?? null,
        };
        const row = db
          .prepare("SELECT body FROM arc_decision WHERE campaign_id=? AND json_extract(body,'$.action')=?")
          .get(member.id, body.action);
        if (row && !same(JSON.parse(String(row.body)), body))
          throw Error("Settled compound observation changed on replay");
        if (!row)
          db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
            member.id,
            new Date().toISOString(),
            JSON.stringify(body),
          );
      }),
    );
    history.push(step);
    candidate = nextCandidate(
      candidate,
      pilot.candidates.filter((c) => !history.some((s) => s.campaign === c.campaign)),
      diagnosis,
    );
    if (
      candidate &&
      history.length > member.config.budget.maxHypothesisDepth &&
      history.length < pilot.limits.iterations
    )
      return { status: "HYPOTHESIS_DEPTH_EXHAUSTED", history };
    if (dispatched >= steps && candidate && history.length < pilot.limits.iterations)
      return { status: "PAUSED_AT_BOUNDARY", history };
  }
  return {
    status: history.length === pilot.limits.iterations ? "ITERATION_LIMIT" : "NO_REVIEWED_SUCCESSOR",
    history,
  };
}
