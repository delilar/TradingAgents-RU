// SPDX-License-Identifier: Apache-2.0
// Host-only recovery of a fully settled role whose post-turn quota read failed.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { campaignStatus, transitionCampaign } from "../dist/integrations/osengine/arc-core.js";
import { arcFingerprint } from "../dist/integrations/osengine/arc-fingerprint.js";
import { arcDb, arcTransaction } from "../dist/integrations/osengine/arc-storage.js";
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
      "SELECT request_key,state,receipt FROM arc_llm_ledger WHERE campaign_id=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(campaign);
  assert.equal(latest.request_key, requestKey);
  assert.equal(latest.state, "SETTLED");
  const receipt = JSON.parse(latest.receipt);
  assert.equal(receipt.provider, "codex");
  assert.equal(receipt.subscription.authMode, "chatgpt");
  assert.equal(receipt.subscription.limitsAfter, null);
  const decisions = db
    .prepare("SELECT body FROM arc_decision WHERE campaign_id=? ORDER BY id DESC")
    .all(campaign)
    .map((x) => JSON.parse(x.body));
  assert.ok(
    decisions.some(
      (x) =>
        x.action === "PAUSE" &&
        x.reason === "CODEX_SUBSCRIPTION_QUOTA_NOT_CONFIRMED_AFTER_TURN" &&
        x.key === requestKey,
    ),
  );
  assert.ok(!decisions.some((x) => x.action === "CODEX_SUBSCRIPTION_QUOTA_RECHECK" && x.key === requestKey));
  return arcFingerprint(receipt);
};
const receiptHash = await arcDb(runs, verify);
// No model dispatch. On failure the active campaign remains paused, with its settled receipt unchanged.
const quota = await checkCodexSubscriptionQuota(
  officialCodexAppServer(process.env.OSENGINE_ARC_CODEX_EXECUTABLE),
  AbortSignal.timeout(90000),
);
assert.equal(quota.allowed, true);
assert.equal(quota.authMode, "chatgpt");
await arcDb(runs, (db) =>
  arcTransaction(db, () => {
    assert.equal(verify(db), receiptHash);
    assert.equal(db.prepare("SELECT state FROM arc_campaign WHERE id=?").get(campaign).state, "PAUSED");
    db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
      campaign,
      new Date().toISOString(),
      JSON.stringify({
        action: "CODEX_SUBSCRIPTION_QUOTA_RECHECK",
        key: requestKey,
        receiptHash,
        quota,
        modelTurns: 0,
        extraPaidMicros: 0,
      }),
    );
  }),
);
const resumed = await transitionCampaign(runs, campaign, "resume");
console.log(JSON.stringify({ state: resumed.state, quota, receiptHash, modelTurns: 0, extraPaidMicros: 0 }));
