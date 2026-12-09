import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const built = process.env.ARC_NATIVE_BENCHMARK_PROTOCOL_DIST
  ? pathToFileURL(
      resolve(
        process.env.ARC_NATIVE_BENCHMARK_PROTOCOL_DIST,
        "integrations/osengine/arc-native-benchmark-protocol.js",
      ),
    )
  : new URL("../../dist/integrations/osengine/arc-native-benchmark-protocol.js", import.meta.url);
const {
  benchmarkArms,
  benchmarkTasks,
  benchmarkCandidates,
  benchmarkSpecification,
  benchmarkProtocolHash,
  benchmarkPriorEvidenceIds,
  benchmarkEligible,
  chooseNextBenchmarkCandidate,
  selectBenchmarkWinner,
  summarizeNativeBenchmark,
} = await import(built);
const { arcFingerprint } = await import(new URL("./arc-fingerprint.js", built));
const { researchPeriodsValid } = await import(new URL("./research-strategies.js", built));
const task = benchmarkTasks[0];
const h = (n) => n.toString(16).padStart(64, "0");
const obs = (id, n, net, extra = {}) => ({
  candidateId: id,
  experimentId: `ta_${n.toString(16).padStart(32, "0")}`,
  phase: "DISCOVERY",
  actualPasses: 1,
  comparable: true,
  evidenceHash: h(n),
  metrics: { net_profit: net, closed_trades: 10, profit_factor: 1.3, max_drawdown_percent: 1 },
  ...extra,
});
const outcome = (arm, observations, validation = [], extra = {}) => ({
  taskId: task.id,
  arm,
  status: "PAUSED",
  observations,
  validation,
  elapsedMs: 1,
  llmRequests: 0,
  llmTokens: 0,
  paidCostMicros: 0,
  ...extra,
});

test("frozen paired repeated tasks, common native candidate universe and shared caps", () => {
  assert.equal(benchmarkTasks.length, 10);
  assert.equal(benchmarkArms.length, 4);
  assert.equal(
    new Set(benchmarkTasks.flatMap((t) => [t.discovery.datasetVersion, t.development.datasetVersion])).size,
    6,
  );
  assert.equal(benchmarkSpecification.maxComparisonPasses, 10 * 4 * (8 + 3));
  assert.equal(benchmarkSpecification.maxPhysicalPasses, 480);
  assert.equal(benchmarkSpecification.maxPaidCostMicros, 0);
  assert.equal(benchmarkSpecification.holdout, null);
  assert.equal(benchmarkSpecification.independentTrialCount, null);
  assert.equal(benchmarkSpecification.permitsAdmission, false);
  assert.equal(benchmarkProtocolHash, `sha256:${arcFingerprint(benchmarkSpecification)}`);
  assert.equal(benchmarkPriorEvidenceIds.length, 13);
  const universe = benchmarkCandidates(task).map(({ ticker, ...c }) => c);
  assert.equal(new Set(universe.map((c) => c.id)).size, 8);
  for (const t of benchmarkTasks) {
    assert.deepEqual(
      benchmarkCandidates(t).map(({ ticker, ...c }) => c),
      universe,
    );
    for (const c of benchmarkCandidates(t))
      assert(researchPeriodsValid(c.strategy, c.fast, c.fast, c.slow, c.slow));
  }
  assert.throws(() => benchmarkCandidates({ ...task, seed: 999 }), /Non-frozen/);
});
function runSearch(t, arm, offset = 0) {
  const rows = [];
  for (;;) {
    const next = chooseNextBenchmarkCandidate(t, arm, rows);
    if (!next) return rows;
    rows.push(obs(next.id, offset + rows.length + 1, Number(next.id.slice(1))));
  }
}
test("exhaustive grid and seeded random have unique passes and converge at full budget", () => {
  const grid = runSearch(task, "GRID"),
    random = runSearch(task, "RANDOM", 10);
  assert.deepEqual(
    grid.map((o) => o.candidateId),
    benchmarkCandidates(task).map((c) => c.id),
  );
  assert.equal(new Set(random.map((o) => o.candidateId)).size, 8);
  assert.notDeepEqual(
    random.map((o) => o.candidateId),
    grid.map((o) => o.candidateId),
  );
  assert.deepEqual(
    random.map((o) => o.candidateId),
    runSearch(task, "RANDOM").map((o) => o.candidateId),
  );
  assert.notDeepEqual(
    random.map((o) => o.candidateId),
    runSearch(benchmarkTasks[3], "RANDOM").map((o) => o.candidateId),
  );
  assert.equal(selectBenchmarkWinner(grid).candidateId, "c08");
  assert.equal(selectBenchmarkWinner(random).candidateId, "c08");
});
test("comparison excludes unreconciled and unknown observations; diagnostic winner does not pass gate", () => {
  const a = obs("c02", 1, 10),
    b = obs("c01", 2, 10);
  assert.equal(selectBenchmarkWinner([a, b]).candidateId, "c01");
  assert.equal(benchmarkEligible(b), false);
  assert.equal(selectBenchmarkWinner([obs("c01", 3, 100, { comparable: false })]), null);
  assert.equal(selectBenchmarkWinner([obs("c01", 4, null)]), null);
  assert.throws(() => selectBenchmarkWinner([a, obs("c02", 5, 99)]), /Duplicate/);
  assert.throws(() => selectBenchmarkWinner([obs("c03", 6, NaN)]), /numeric metric/);
  const q = obs("c03", 7, 10, {
    metrics: { net_profit: 10, closed_trades: 50, profit_factor: 1.2, max_drawdown_percent: 10 },
  });
  assert.equal(benchmarkEligible(q), true);
  assert.equal(benchmarkEligible({ ...q, metrics: { ...q.metrics, max_drawdown_percent: 10.01 } }), false);
  assert.equal(benchmarkEligible({ ...q, metrics: { ...q.metrics, profit_factor: null } }), false);
});
test("deterministic anchor stops or transforms only from measured outcomes", () => {
  assert.equal(chooseNextBenchmarkCandidate(task, "ARC_DETERMINISTIC", []).id, "c01");
  assert.equal(chooseNextBenchmarkCandidate(task, "ARC_DETERMINISTIC", [obs("c01", 1, 1)]), null);
  assert.equal(chooseNextBenchmarkCandidate(task, "ARC_DETERMINISTIC", [obs("c01", 1, -1)]).id, "c03");
  assert.equal(
    chooseNextBenchmarkCandidate(task, "ARC_DETERMINISTIC", [obs("c01", 1, -1, { comparable: false })]),
    null,
  );
});
const receipt = (role, n) => ({
  role,
  status: "REVIEW_REQUIRED",
  model: "gpt-6.2-sol",
  paidCostMicros: 0,
  reportHash: h(n),
  receiptHash: h(n + 100),
  requestKey: `role:${role}:task/${n}`,
});
const decision = (candidateId, role = "generator") => ({
  candidateId,
  proposer: receipt(role, 1),
  critic: { ...receipt("critic", 2), candidateId, approved: true },
});
test("LLM never substitutes deterministic decisions for missing, refused or rejected actual role receipts", () => {
  assert.equal(chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", []), null);
  assert.equal(
    chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", [], { ...decision(null), critic: null }),
    null,
  );
  assert.equal(chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", [], decision("c05")).id, "c05");
  const d = decision("c05");
  assert.equal(
    chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", [], {
      ...d,
      critic: { ...d.critic, approved: false },
    }),
    null,
  );
  assert.throws(
    () => chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", [], { ...d, critic: null }),
    /no critic/,
  );
  assert.throws(
    () =>
      chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", [], {
        ...d,
        critic: { ...d.critic, candidateId: "c04" },
      }),
    /linkage/,
  );
  assert.throws(
    () =>
      chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", [], {
        ...d,
        proposer: { ...d.proposer, paidCostMicros: 1 },
      }),
    /no fallback/,
  );
  const previous = [obs("c05", 1, -1)];
  assert.throws(
    () => chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", previous, decision("c04")),
    /no fallback/,
  );
  assert.throws(
    () => chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", previous, decision("c05", "failure")),
    /already evaluated/,
  );
  assert.equal(
    chooseNextBenchmarkCandidate(task, "ARC_LLM_CODEX", previous, decision("c04", "failure")).id,
    "c04",
  );
});
test("summary retains missing pairs and rejects extra/reused or incorrect stress passes", () => {
  const grid = runSearch(task, "GRID"),
    winner = selectBenchmarkWinner(grid);
  const stress = ["DEVELOPMENT_BASE", "DEVELOPMENT_COMMISSION", "DEVELOPMENT_SLIPPAGE"].map((phase, i) =>
    obs(winner.candidateId, 20 + i, 2 - i, { phase }),
  );
  const result = summarizeNativeBenchmark([outcome("GRID", grid, stress, { status: "COMPLETE" })], 7);
  assert.equal(result.observedCells, 1);
  assert.equal(result.fullyCompared, false);
  assert.equal(result.physicalPasses, 11);
  assert.equal(result.totalPhysicalPasses, 18);
  assert.equal(result.paired[0].rows[1], null);
  assert.equal(result.paired[0].developmentDeltaVsGrid[0].delta, null);
  assert.equal(result.cells[0].eligibleDevelopmentAndStress, false);
  assert.equal(result.independentTrialCount, null);
  assert.throws(
    () => summarizeNativeBenchmark([outcome("GRID", grid, stress.slice(0, 2), { status: "COMPLETE" })]),
    /stress passes/,
  );
  assert.throws(
    () =>
      summarizeNativeBenchmark([
        outcome(
          "GRID",
          grid,
          stress.map((o, i) => (i === 1 ? { ...o, candidateId: "c01" } : o)),
        ),
      ]),
    /frozen discovery winner/,
  );
  assert.throws(() => summarizeNativeBenchmark([outcome("GRID", [grid[1]])]), /order/);
  assert.throws(
    () => summarizeNativeBenchmark([outcome("GRID", grid), outcome("GRID", grid)]),
    /Duplicate paired/,
  );
  assert.throws(() => summarizeNativeBenchmark([outcome("GRID", grid), outcome("RANDOM", grid)]), /reused/);
  assert.throws(() => summarizeNativeBenchmark([], 41), /Diagnostic/);
  assert.throws(
    () => summarizeNativeBenchmark([outcome("ARC_LLM_CODEX", [obs("c01", 2, 1)])]),
    /Invalid benchmark outcome/,
  );
});
