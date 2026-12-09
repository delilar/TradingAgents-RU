import assert from "node:assert/strict";
import test from "node:test";
import { misuseOf, parse } from "../../dist/cli/args.js";
import { osEngineDatasetTools, osEngineRegistryTools } from "../../dist/integrations/osengine/chat-tool.js";
import {
  registryCommandInput,
  runRegistryCommand,
} from "../../dist/integrations/osengine/strategy-registry.js";

const env = {
  OSENGINE_MCP_API_KEY: "PRIVATE_TEST_KEY",
  OSENGINE_TESTER_ISOLATED: "1",
  OSENGINE_MCP_PORT: "6551",
};
const bundled = (class_name, extra = {}) => ({
  class_name,
  location: "Include",
  description: "Trend PRIVATE_TEST_KEY",
  sources: [{ type: "Simple", count: 1 }],
  indicators: ["Ema"],
  error: null,
  ...extra,
});
function sessionFactory(overrides = {}) {
  const calls = [];
  const factory = async (_env, required) => {
    calls.push(["required", required]);
    return {
      availableReads: [
        "wiki_robot_info",
        "wiki_robots_list",
        "wiki_securities_mapping_info",
        "terminal_get_status",
        "terminal_launch",
        "bot_get_list",
      ],
      ping: async () => {
        calls.push(["ping"]);
      },
      close: async () => {
        calls.push(["close"]);
      },
      call: async (name, args = {}) => {
        calls.push([name, args]);
        if (name === "terminal_get_status")
          return {
            mode: overrides.mode ?? "IsTester",
            version: "2.0.2.0",
            apiKey: "PRIVATE_TEST_KEY",
            secret: "broker",
          };
        if (name === "wiki_robots_list")
          return {
            robots: [bundled("IntersectionOfTwoEma"), bundled("BreakMomentum"), bundled("UnreviewedRobot")],
          };
        if (name === "wiki_robot_info")
          return bundled(args.class_name, {
            parameters: [
              { name: "Period", type: "Int", value: 15, start: 5, stop: 30, step: 1 },
              { name: "API Key", type: "String", value: "secret-broker" },
              { name: "Note", type: "String", value: "PRIVATE_TEST_KEY" },
            ],
          });
        if (name === "wiki_indicators_list")
          return {
            indicators: [
              {
                class_name: "Ema",
                display_name: "EMA",
                location: "Include",
                description: "EMA indicator",
                parameters_count: 1,
                series_count: 1,
                error: null,
              },
            ],
          };
        if (name === "wiki_indicator_info")
          return {
            class_name: args.class_name,
            display_name: "EMA",
            location: "Include",
            description: "EMA indicator",
            parameters: [{ name: "Length", type: "Int", value: 14 }],
            series: [{ name: "EMA", type: "Line", color: "#123456", is_paint: true }],
          };
        if (name === "wiki_securities_mapping_info")
          return {
            total: 2,
            results: [
              {
                connector: args.connector,
                connector_short: "moex_iss",
                is_data_feed_supported: true,
                is_trading_supported: false,
                security: {
                  name: args.query,
                  nameClass: "stock#shares#TQBR",
                  nameId: "public instrument",
                  priceStep: 0.01,
                  brokerToken: "must-not-return",
                },
              },
            ],
          };
        throw Error("unexpected native method");
      },
    };
  };
  return { calls, factory };
}
test("metadata capability inventory exposes fixed public methods only and sanitized mode/version", async () => {
  const { calls, factory } = sessionFactory();
  const result = await runRegistryCommand(env, { operation: "capabilities" }, undefined, factory);
  assert.deepEqual(result.terminal, { mode: "IsTester", version: "2.0.2.0" });
  assert.equal(result.trade_operations_allowed, false);
  assert.equal(result.available_metadata_methods.includes("terminal_launch"), false);
  assert.deepEqual(
    calls.map((x) => x[0]),
    ["required", "ping", "terminal_get_status", "close"],
  );
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TEST_KEY|broker/);
});
test("bundled registry list filters and paginates deterministically without native script refresh", async () => {
  const { calls, factory } = sessionFactory();
  const result = await runRegistryCommand(
    env,
    { operation: "list", query: "ema", limit: 1, offset: 1 },
    undefined,
    factory,
  );
  assert.equal(result.total, 3);
  assert.equal(result.data[0].class_name, "IntersectionOfTwoEma");
  assert.equal(result.data[0].adapter_reviewed, true);
  assert.equal(result.next_offset, 2);
  assert.deepEqual(calls.find((x) => x[0] === "wiki_robots_list")[1], {
    location: "Include",
    include_engines: false,
    refresh: false,
  });
  assert.equal(result.data[0].description, "Trend ***");
  const grouped = await runRegistryCommand(
    env,
    { operation: "list", group: "Trend Following" },
    undefined,
    factory,
  );
  assert.equal(grouped.total, 1);
  assert.equal(grouped.data[0].classification.groups[0], "Trend Following");
});
test("bundled indicator list/info are paged, validate identity and never request scripts", async () => {
  const { calls, factory } = sessionFactory();
  const list = await runRegistryCommand(env, { operation: "indicators", query: "ema" }, undefined, factory);
  assert.equal(list.data[0].parameters_count, 1);
  const info = await runRegistryCommand(
    env,
    { operation: "indicator-info", class_name: "Ema" },
    undefined,
    factory,
  );
  assert.equal(info.parameters[0].value, 14);
  assert.equal(info.series[0].name, "EMA");
  assert.deepEqual(calls.find((x) => x[0] === "wiki_indicators_list")[1], {
    location: "Include",
    refresh: false,
  });
  assert.deepEqual(calls.find((x) => x[0] === "wiki_indicator_info")[1], {
    class_name: "Ema",
    is_script: false,
  });
});
test("native strategy detail validates identity, parameter declarations and redacts sensitive values", async () => {
  const { calls, factory } = sessionFactory();
  const result = await runRegistryCommand(
    env,
    { operation: "info", class_name: "IntersectionOfTwoEma" },
    undefined,
    factory,
  );
  assert.deepEqual(calls.find((x) => x[0] === "wiki_robot_info")[1], {
    class_name: "IntersectionOfTwoEma",
    is_script: false,
  });
  assert.equal(result.parameters[0].start, 5);
  assert.equal(result.parameters[1].redacted, true);
  assert.equal(result.parameters[2].value, "***");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TEST_KEY|secret-broker/);
});
test("known reviewed adapter can return explicit local profile if bundled metadata is unavailable", async () => {
  const { factory } = sessionFactory();
  const missing = async (...args) => {
    const session = await factory(...args);
    const call = session.call;
    session.call = async (name, input) => {
      if (name === "wiki_robot_info") throw Error("native class absent");
      return call(name, input);
    };
    return session;
  };
  const result = await runRegistryCommand(
    env,
    { operation: "info", class_name: "IntersectionOfTwoEma" },
    undefined,
    missing,
  );
  assert.equal(result.native_metadata_available, false);
  assert.equal(result.adapter_reviewed, true);
  assert.deepEqual(result.adapter_profile.axes, ["fast EMA1 period", "slow EMA2 period"]);
  await assert.rejects(
    runRegistryCommand(env, { operation: "info", class_name: "UnreviewedRobot" }, undefined, missing),
    /unavailable/,
  );
});
test("exact native mapping returns ambiguous/truncated evidence without unsupported identity/lot claim", async () => {
  const { calls, factory } = sessionFactory();
  const result = await runRegistryCommand(
    env,
    { operation: "instrument", query: "SBER", limit: 1 },
    undefined,
    factory,
  );
  assert.equal(result.unique_exact_name, false);
  assert.equal(result.truncated, true);
  assert.equal(result.data[0].security.nameClass, "stock#shares#TQBR");
  assert.equal("brokerToken" in result.data[0].security, false);
  assert.deepEqual(calls.find((x) => x[0] === "wiki_securities_mapping_info")[1], {
    query: "SBER",
    connector: "MoexDataServer",
    limit: 1,
    exact: true,
  });
});
test("live terminal metadata calls fail closed without exposing raw errors or starting robots", async () => {
  const { calls, factory } = sessionFactory({ mode: "IsOsTrader" });
  await assert.rejects(
    runRegistryCommand(env, { operation: "list" }, undefined, factory),
    /historical registry unavailable/,
  );
  assert.deepEqual(
    calls.map((x) => x[0]),
    ["required", "ping", "terminal_get_status", "close"],
  );
  assert.throws(() => registryCommandInput.parse({ operation: "list", refresh: true }));
  assert.throws(() => registryCommandInput.parse({ operation: "info", class_name: "../Custom" }));
  assert.throws(() => registryCommandInput.parse({ operation: "instrument", query: "*", limit: 1000 }));
  assert.throws(() => registryCommandInput.parse({ operation: "terminal_launch" }));
  await assert.rejects(
    runRegistryCommand(env, { operation: "status" }, undefined, async () => {
      throw Error("PRIVATE_TEST_KEY");
    }),
    (error) => !error.message.includes("PRIVATE_TEST_KEY"),
  );
});
test("high-level registry and guarded dataset tools are named and registered as CLI commands", () => {
  assert.deepEqual(
    osEngineRegistryTools(env).map((t) => t.name),
    [
      "osengine_get_status",
      "osengine_discover_capabilities",
      "osengine_list_strategies",
      "osengine_get_strategy_info",
      "osengine_resolve_instrument",
      "osengine_list_indicators",
      "osengine_get_indicator_info",
    ],
  );
  assert.deepEqual(
    osEngineDatasetTools(env, "unused").map((t) => t.name),
    ["osengine_prepare_dataset", "osengine_get_dataset_status"],
  );
  const misuse = (argv) => {
    const {
      positionals: [command, ...rest],
      values,
    } = parse(argv);
    return misuseOf(command, rest, values);
  };
  for (const op of ["registry", "prepare-dataset", "dataset-status"]) {
    assert.equal(misuse(["osengine", op, "input.json"]), undefined);
    assert.ok(misuse(["osengine", op]));
  }
});
