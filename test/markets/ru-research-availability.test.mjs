import assert from "node:assert/strict";
import test from "node:test";
import { ruResearchTool } from "../../dist/markets/ru/research.js";
import { setupRuResearch } from "../../dist/markets/ru/setup.js";
import { inputSchema } from "../../dist/tools/tool.js";

const config = { providers: { market: "moex-public", tinvest: "t-invest" } };
const calls = [];
const service = (tools, states = [{ name: "moex-public", status: "ready" }]) => ({
  caller: {
    call: async (...args) => {
      calls.push(args);
      throw new Error("Unexpected call");
    },
  },
  control: { states: () => states, toolsOf: (name) => tools[name] ?? [] },
});
test("public startup exposes instrument only and never binds a missing T-Invest alias", async () => {
  calls.length = 0;
  const options = setupRuResearch(
    config,
    service({ "moex-public": [{ tool: "find_instrument" }, { tool: "get_quote" }, { tool: "get_candles" }] }),
  );
  assert.equal(options.tinvestServer, undefined);
  const tool = ruResearchTool(options);
  assert.deepEqual(inputSchema(tool).properties.operation.enum, ["instrument"]);
  assert.equal(
    tool.input.safeParse({ operation: "trading_schedules", from: "2026-12-07", to: "2026-12-11" }).success,
    false,
  );
  await assert.rejects(
    tool.run({ operation: "trading_schedules" }, { signal: AbortSignal.timeout(1000) }),
    (error) => error.kind === "unsupported",
  );
  assert.deepEqual(calls, []);
});
test("only ready and permitted broker methods extend the advertised operations", () => {
  const states = [{ name: "t-invest", status: "ready" }];
  const options = setupRuResearch(
    config,
    service(
      {
        "t-invest": [
          { tool: "get_trading_schedules" },
          { tool: "find_instrument" },
          { tool: "get_instrument" },
          { tool: "get_forecasts", blocked: "deny" },
        ],
      },
      states,
    ),
  );
  assert.deepEqual(inputSchema(ruResearchTool(options)).properties.operation.enum, [
    "instrument",
    "trading_schedules",
  ]);
  assert.equal(
    setupRuResearch(config, service({}, [{ name: "t-invest", status: "disabled" }])).tinvestServer,
    undefined,
  );
});
test("schedule date bounds filter actual rows and flag uncovered days without inventing holidays", async () => {
  const tool = ruResearchTool({
    caller: {
      call: async (server, name, args) => {
        assert.equal(server, "broker");
        assert.equal(name, "get_trading_schedules");
        assert.deepEqual(args, { exchange: "MOEX" });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify([
                {
                  exchange: "MOEX",
                  days: [
                    { date: "2026-12-04", isTradingDay: true },
                    { date: "2026-12-07", isTradingDay: true },
                    { date: "2026-12-08", isTradingDay: false },
                  ],
                },
              ]),
            },
          ],
        };
      },
    },
    tinvestServer: "broker",
    availableTools: { broker: ["get_trading_schedules"] },
  });
  const result = await tool.run(
    { operation: "trading_schedules", from: "2026-12-07", to: "2026-12-11" },
    { signal: AbortSignal.timeout(1000) },
  );
  assert.equal(result.payload.status, "partial");
  assert.equal(result.payload.coverage.requested_range_covered, false);
  assert.deepEqual(
    result.payload.data[0].days.map((day) => [day.date, day.is_trading_day]),
    [
      ["2026-12-07", true],
      ["2026-12-08", false],
    ],
  );
  const complete = await tool.run(
    { operation: "trading_schedules", from: "2026-12-07", to: "2026-12-08" },
    { signal: AbortSignal.timeout(1000) },
  );
  assert.equal(complete.payload.coverage.requested_range_covered, true);
  assert.equal(complete.payload.status, "ok");
});
