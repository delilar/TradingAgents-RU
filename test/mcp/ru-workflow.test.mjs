import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fixture, ROOT, run, stubEnv } from "../windows/helpers/stub.mjs";

test("headless research → MCP history → recorded-series backtest preserves source lot and OOS results", async () => {
  const f = fixture("ta-ru-workflow-");
  const requests = [];
  const calls = [
    ["ru_research", { operation: "instrument", symbol: "MOEX:SBER" }],
    ["price_history", { symbol: "MOEX:SBER", period: "1mo", end: "2026-12-02" }],
    [
      "backtest_strategy",
      {
        series: { ref: "e2" },
        instrument_type: "share",
        strategy: { fast: 2, slow: 3 },
        initial_cash: 100_000,
        lot_size: 10,
        commission_bps: 10,
        slippage_bps: 5,
        split_date: "2026-11-26",
      },
    ],
  ];
  const model = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const step = request.messages.filter((message) => message.role === "tool").length;
    const call = calls[step];
    const delta = call
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call-${step}`,
              type: "function",
              function: { name: call[0], arguments: JSON.stringify(call[1]) },
            },
          ],
        }
      : { role: "assistant", content: "Russian workflow checked." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: "stub", choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  try {
    writeFileSync(
      join(f.home, "config.json"),
      JSON.stringify({
        providers: { "openai-compatible": { contextWindow: 262144 } },
        moex: { providers: { tinvest: null, market: "public" } },
        mcpServers: {
          public: {
            command: process.execPath,
            args: [join(ROOT, "test/mcp/helpers/market-server.mjs")],
            env: { MARKET_MANY_BARS: "1" },
            allow: ["find_instrument", "get_candles"],
          },
        },
      }),
    );
    const result = await run(["-p", "Research and backtest MOEX:SBER", "--json"], {
      env: stubEnv(f, model.address().port),
      cwd: f.cwd,
    });
    assert.equal(result.code, 0, result.stderr);
    const events = result.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line).event);
    assert.equal(
      events.some((event) => event.type === "tool.failed"),
      false,
      result.stdout,
    );
    const replies = requests.at(-1).messages.filter((message) => message.role === "tool");
    assert.equal(replies.length, 3);
    assert.match(replies[0].content, /mcp:public\/find_instrument/);
    assert.match(replies[1].content, /MOEX:SBER/);
    assert.match(replies[2].content, /out_of_sample/);
    assert.match(replies[2].content, /commissions/);
    assert.match(result.stdout, /Russian workflow checked/);
  } finally {
    await new Promise((resolve) => model.close(resolve));
    f.cleanup();
  }
});
