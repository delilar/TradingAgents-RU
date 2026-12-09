import assert from "node:assert/strict";
import test from "node:test";
import { builtinCatalog } from "../../dist/agents/catalog.js";

const tools = [
  "research_create_campaign",
  "research_plan_campaign",
  "research_status_campaign",
  "research_memory_campaign",
  "research_hypothesis_campaign",
  "research_staged_preflight_campaign",
  "research_staged_plan_campaign",
  "research_staged_run_campaign",
  "research_comparison_plan_campaign",
  "research_comparison_run_campaign",
];
test("ARC agents require their complete capability set", () => {
  assert.equal(builtinCatalog().agents.filter((a) => a.name.startsWith("research-")).length, 0);
  const agents = builtinCatalog(tools).agents.filter((a) => a.name.startsWith("research-"));
  assert.equal(agents.length, 5);
  assert.equal(
    builtinCatalog(tools.filter((t) => t !== "research_staged_run_campaign")).agents.some(
      (a) => a.name === "research-director",
    ),
    false,
  );
  for (const missing of ["research_comparison_plan_campaign", "research_comparison_run_campaign"]) {
    assert.equal(
      builtinCatalog(tools.filter((t) => t !== missing)).agents.some((a) => a.name === "research-director"),
      false,
    );
  }
  const director = agents.find((a) => a.name === "research-director");
  assert.match(director.prompt, /comparison-plan and comparison-run/);
  assert.match(director.prompt, /uncalibrated modeled liquidity-friction/);
  for (const a of agents) {
    assert.ok(a.tools.every((t) => tools.includes(t)));
    assert.match(a.prompt, /sealed holdout/);
    assert.match(a.prompt, /unverified LLM hypotheses/);
  }
  const restricted = builtinCatalog(tools.filter((t) => t !== "research_memory_campaign")).agents;
  assert.equal(
    restricted.some((a) => a.name.startsWith("research-")),
    false,
  );
});
