import assert from "node:assert/strict";
import test from "node:test";
import {
  benchmarkCandidates,
  benchmarkTasks,
} from "../../dist/integrations/osengine/arc-native-benchmark-protocol.js";
import { benchmarkRoleDecisionValid } from "../../dist/integrations/osengine/research-role-workflow.js";

const id = (n) => `ta_${String(n).padStart(32, "0")}`;
const context = {
  benchmarkId: "test",
  taskId: benchmarkTasks[0].id,
  candidates: benchmarkCandidates(benchmarkTasks[0]),
  priorIds: [id(1)],
  measurements: [],
};
const proposal = {
  summary: "Falsifiable hypothesis",
  action: "PROPOSE",
  candidateId: "c01",
  evidenceIds: [id(1)],
  proposals: [
    {
      mechanism: "Bounded trend hypothesis",
      refutation: "Gate does not pass",
      requiredData: ["OHLCV"],
      evidenceIds: [id(1)],
    },
  ],
};
const critic = {
  summary: "Review accepted",
  action: "APPROVE",
  candidateId: "c01",
  evidenceIds: [id(1)],
  proposals: [],
};

test("benchmark generator and critic bind an unmeasured frozen candidate; valid refusal is allowed", () => {
  assert.equal(benchmarkRoleDecisionValid("generator", proposal, context), true);
  assert.equal(benchmarkRoleDecisionValid("generator", { ...proposal, candidateId: "c99" }, context), false);
  assert.equal(
    benchmarkRoleDecisionValid(
      "generator",
      { ...proposal, action: "ABSTAIN", candidateId: null, proposals: [] },
      context,
    ),
    true,
  );
  assert.equal(benchmarkRoleDecisionValid("critic", critic, context, proposal), true);
  assert.equal(
    benchmarkRoleDecisionValid("critic", { ...critic, candidateId: "c02" }, context, proposal),
    false,
  );
  assert.equal(
    benchmarkRoleDecisionValid(
      "generator",
      { ...proposal, proposals: [{ ...proposal.proposals[0], requiredData: ["ticks"] }] },
      context,
    ),
    false,
  );
});

test("later model decision cites the latest observed native experiment and cannot repeat candidates", () => {
  const ctx = { ...context, measurements: [{ candidateId: "c01", experimentId: id(2) }] };
  const next = {
    ...proposal,
    action: "CONTINUE",
    candidateId: "c02",
    evidenceIds: [id(2)],
    proposals: [{ ...proposal.proposals[0], evidenceIds: [id(2)] }],
  };
  assert.equal(benchmarkRoleDecisionValid("failure", next, ctx, critic), true);
  assert.equal(benchmarkRoleDecisionValid("failure", { ...next, candidateId: "c01" }, ctx, critic), false);
  assert.equal(benchmarkRoleDecisionValid("failure", { ...next, evidenceIds: [id(1)] }, ctx, critic), false);
  assert.equal(
    benchmarkRoleDecisionValid("failure", { ...next, proposals: proposal.proposals }, ctx, critic),
    false,
  );
  assert.equal(
    benchmarkRoleDecisionValid(
      "failure",
      { ...next, action: "STOP", candidateId: null, proposals: [] },
      ctx,
      critic,
    ),
    true,
  );
});
