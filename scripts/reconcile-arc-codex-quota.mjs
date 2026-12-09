// SPDX-License-Identifier: Apache-2.0
// Host-only recovery of a fully settled role whose post-turn quota read failed.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { campaignStatus, transitionCampaign } from "../dist/integrations/osengine/arc-core.js";
import { arcFingerprint } from "../dist/integrations/osengine/arc-fingerprint.js";
import { arcDb } from "../dist/integrations/osengine/arc-storage.js";
import {
  checkCodexSubscriptionQuota,
  officialCodexAppServer,
} from "../dist/models/arc-codex-subscription.js";

const [runsArg, campaign, groupId, requestKey] = process.argv.slice(2);
assert.ok(runsArg && campaign && groupId && requestKey && process.env.OSENGINE_ARC_CODEX_EXECUTABLE);
const runs = resolve(runsArg),
  state = await campaignStatus(runs, campaign);
assert.equal(state.state, "PAUSED");
assert.equal(state.sharedBudget.groupId, groupId);
assert.equal(state.budget.llm.pending, 0);
assert.equal(state.budget.llm.uncertain, 0);
const verify = (db) => {
  const membership = db
    .prepare("SELECT group_id,logical_key FROM arc_budget_member WHERE campaign_id=?")
    .get(campaign);
  assert.equal(membership.group_id, groupId);
  assert.match(membership.logical_key, /^benchmark:task-.*:ARC_LLM_CODEX:roles$/);
  const latest = db
    .prepare(
      "SELECT request_key,state,receipt,error,actual_tokens,actual_micros,request_hash FROM arc_llm_ledger WHERE campaign_id=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(campaign);
  assert.equal(latest.request_key, requestKey);
  const decisions = db
    .prepare("SELECT body FROM arc_decision WHERE campaign_id=? ORDER BY id DESC")
    .all(campaign)
    .map((x) => JSON.parse(x.body));
  // Only the latest role and the current quota pause can be recovered. Other pauses and uncertain turns fail closed.
  assert.ok(!decisions.some((x) => x.action === "CODEX_SUBSCRIPTION_QUOTA_RECHECK" && x.key === requestKey));
  if (latest.state === "SETTLED") {
    const receipt = JSON.parse(latest.receipt);
    assert.equal(receipt.provider, "codex");
    assert.equal(receipt.subscription.authMode, "chatgpt");
    assert.equal(receipt.subscription.limitsAfter, null);
    const lastState = decisions.find((x) =>
      ["PAUSE", "pause", "resume", "start", "cancel"].includes(x.action),
    );
    assert.equal(lastState.action, "PAUSE");
    assert.equal(lastState.reason, "CODEX_SUBSCRIPTION_QUOTA_NOT_CONFIRMED_AFTER_TURN");
    assert.equal(lastState.key, requestKey);
    return { proofHash: arcFingerprint(receipt), retryKey: null };
  }
  assert.equal(latest.state, "NOT_DISPATCHED");
  assert.equal(latest.receipt, null);
  assert.equal(latest.actual_tokens, 0);
  assert.equal(latest.actual_micros, 0);
  assert.ok(
    [
      "CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:subscription_credits",
      "CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:included_usage",
    ].includes(latest.error),
  );
  assert.ok(!requestKey.endsWith(":retry1"), "One verified preflight retry only");
  const retryKey = `${requestKey}:retry1`;
  assert.ok(
    !db
      .prepare(
        "SELECT 1 FROM arc_llm_ledger l JOIN arc_budget_member m ON l.campaign_id=m.campaign_id WHERE m.group_id=? AND l.request_key=?",
      )
      .get(groupId, retryKey),
  );
  return { proofHash: arcFingerprint(latest), retryKey };
};
const proof = await arcDb(runs, verify);
// No model dispatch. On failure the active campaign remains paused, with its settled receipt unchanged.
const quota = await checkCodexSubscriptionQuota(
  officialCodexAppServer(process.env.OSENGINE_ARC_CODEX_EXECUTABLE),
  AbortSignal.timeout(90000),
);
assert.equal(quota.allowed, true);
assert.equal(quota.authMode, "chatgpt");
const resumed = await transitionCampaign(runs, campaign, "resume", (db) => {
  assert.deepEqual(verify(db), proof);
  db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
    campaign,
    new Date().toISOString(),
    JSON.stringify({
      action: "CODEX_SUBSCRIPTION_QUOTA_RECHECK",
      key: requestKey,
      ...proof,
      quota,
      modelTurns: 0,
      extraPaidMicros: 0,
    }),
  );
});
console.log(JSON.stringify({ state: resumed.state, quota, ...proof, modelTurns: 0, extraPaidMicros: 0 }));
