import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configureHistoricalSimpleTabs,
  verifyHistoricalRobot,
} from "../../dist/integrations/osengine/generation-native-tabs.js";

function terminal(mode, options = {}) {
  const state = new Map(),
    calls = [];
  const names = options.names ?? ["twinTabtab1", "twinTabtab0"];
  const call = async (tool, args = {}) => {
    calls.push(tool);
    if (tool === "terminal_get_status")
      return { mode: options.modeAfterWrite && state.size ? "IsOsTrader" : mode };
    if (tool === "bot_get_list")
      return { bots: [{ name: "twin", class_name: options.robot ?? "TA_TestOnlyTwin" }] };
    if (tool === "optimizer_bot_get")
      return { strategy_name: options.robot ?? "TA_TestOnlyTwin", is_loaded: true };
    if (tool === "bot_get_sources")
      return { sources: names.map((name) => ({ name, type: options.type ?? "Simple" })) };
    if (tool === "optimizer_bot_tab_get_config" && !args.tab_name)
      return { tabs: names.map((tab_name) => ({ tab_name, tab_type: options.type ?? "Simple" })) };
    if (tool.endsWith("_set_config") || tool === "bot_set_config_tab_simple") {
      state.set(args.tab_name, { ...args });
      if (options.clobber && state.size === 2) state.get("twinTabtab0").security_name = "WRONG.txt";
      return { ...args };
    }
    if (tool === "bot_get_config_tab_simple") return state.get(args.tab_name);
    if (tool === "optimizer_bot_tab_get_config")
      return { tabs: [{ ...state.get(args.tab_name), tab_type: "Simple" }] };
    throw new Error(`Unexpected native tool ${tool}`);
  };
  return { call, state, calls };
}
const request = { kind: "TEST_ONLY", topology: "multi_tab" };
test("a filtered optimizer inventory cannot route Pair or TEST_ONLY probes onto the single-tab execution path", async () => {
  for (const strategy of ["EnginePair", "TA_TestOnlyTwin", "TA_TestOnlyMtfTrace"]) {
    const api = terminal("IsOsOptimizer", { names: ["only"], robot: strategy });
    await assert.rejects(
      configureHistoricalSimpleTabs(
        api.call,
        { mode: "IsOsOptimizer" },
        {
          kind: "single",
          strategy,
          binding: { security: "FIXA.txt", timeframe: "Min30" },
        },
      ),
      /single Simple tab/,
    );
    assert.deepEqual(api.calls, []);
  }
});
for (const mode of ["IsTester", "IsOsOptimizer"]) {
  const target = mode === "IsTester" ? { mode, bot: "twin", commission: 0.05 } : { mode };
  test(`${mode} binds explicit twin roles in reverse discovery order and verifies both after the final write`, async () => {
    const api = terminal(mode);
    const verified = await configureHistoricalSimpleTabs(api.call, target, request);
    assert.deepEqual(
      verified.map((t) => [t.security_name, t.time_frame]),
      [
        ["FIXA.txt", "Min30"],
        ["FIXB.txt", "Min30"],
      ],
    );
    const mtf = await configureHistoricalSimpleTabs(api.call, target, {
      kind: "TEST_ONLY",
      topology: "multi_timeframe",
    });
    assert.deepEqual(
      mtf.map((t) => [t.security_name, t.time_frame]),
      [
        ["FIXA.txt", "Min30"],
        ["FIXA.txt", "Hour1"],
      ],
    );
    const bad = terminal(mode, { clobber: true });
    await assert.rejects(configureHistoricalSimpleTabs(bad.call, target, request), /readback/);
  });
  test(`${mode} rejects unknown strategies, duplicate/missing/Pair tabs, pair execution and mode changes`, async () => {
    for (const defect of [
      { robot: "unchecked" },
      { names: ["same", "same"] },
      { names: ["one"] },
      { type: "Pair" },
      { names: ["left", "right"] },
    ]) {
      const api = terminal(mode, defect);
      await assert.rejects(configureHistoricalSimpleTabs(api.call, target, request));
      assert.equal(api.state.size, 0);
    }
    const api = terminal(mode, { modeAfterWrite: true });
    await assert.rejects(configureHistoricalSimpleTabs(api.call, target, request), /mode changed/);
    assert.equal(api.state.size, 1);
    const unsupported = terminal(mode);
    await assert.rejects(
      configureHistoricalSimpleTabs(unsupported.call, target, { kind: "TEST_ONLY", topology: "pairs" }),
      /Unsupported/,
    );
    assert.equal(unsupported.state.size, 0);
  });
}

test("single historical runs verify the requested class and the current robot again before start", async () => {
  for (const mode of ["IsTester", "IsOsOptimizer"]) {
    const target = mode === "IsTester" ? { mode, bot: "twin", commission: 0.05 } : { mode };
    const options = { names: ["only"], robot: "Reviewed" };
    const api = terminal(mode, options);
    const req = {
      kind: "single",
      strategy: "Reviewed",
      binding: { security: "FIXA.txt", timeframe: "Min30" },
    };
    await configureHistoricalSimpleTabs(api.call, target, req);
    options.robot = "Replacement";
    await assert.rejects(verifyHistoricalRobot(api.call, target, "Reviewed"), /identity mismatch/);
    const wrong = terminal(mode, options);
    await assert.rejects(configureHistoricalSimpleTabs(wrong.call, target, req), /identity mismatch/);
    assert.equal(wrong.state.size, 0);
  }
  await assert.rejects(
    verifyHistoricalRobot(
      async (tool) =>
        tool === "terminal_get_status"
          ? { mode: "IsTester" }
          : {
              bots: [
                { class_name: "Reviewed", name: "ok" },
                { class_name: "other", name: "extra" },
              ],
            },
      { mode: "IsTester", bot: "ok", commission: 0 },
      "Reviewed",
    ),
    /identity mismatch/,
  );
  await assert.rejects(
    verifyHistoricalRobot(
      async (tool) =>
        tool === "terminal_get_status"
          ? { mode: "IsOsOptimizer" }
          : { strategy_name: "Reviewed", is_loaded: false },
      { mode: "IsOsOptimizer" },
      "Reviewed",
    ),
    /identity mismatch/,
  );
});
test("named dataset requires the three pinned native candle files and rejects substitutions", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { verifyNativeFixtureDataset } = await import("../../scripts/generation-native-fixture-data.mjs");
  const dir = await mkdtemp(join(tmpdir(), "native-tab-fixture-"));
  try {
    const selected = { source_type: "Set", set_name: "TESTONLY" };
    await mkdir(join(dir, "Set_TESTONLY", "FIXA", "Min30"), { recursive: true });
    await assert.rejects(verifyNativeFixtureDataset(dir, selected), /Missing/);
    await writeFile(join(dir, "Set_TESTONLY", "FIXA", "Min30", "FIXA.txt"), "modified candles");
    await assert.rejects(verifyNativeFixtureDataset(dir, selected), /Unverified/);
    await assert.rejects(
      verifyNativeFixtureDataset(dir, { ...selected, set_name: "TESTONLYCONTROL" }),
      /Unknown/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
