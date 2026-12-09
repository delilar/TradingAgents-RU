// TEST_ONLY synthetic native round-trip. No data API, broker, terminal mode change or market data.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";

const base = resolve(process.argv[2]);
const bin = join(base, "bin"),
  data = join(base, "synthetic-data");
const settings = (await readFile(join(bin, "Engine/McpSettings.txt"), "utf8")).split(/\r?\n/);
if (settings[0] !== "16506" || !settings[1]) throw Error("Dedicated fixture port required");
const hash = createHash("sha256")
  .update(await readFile(join(bin, "OsEngine.dll")))
  .digest("hex");
const candleHash = createHash("sha256")
  .update(await readFile(join(data, "ARC_TEST_ONLY.txt")))
  .digest("hex");
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const ops = new Set([
  "terminal_get_status",
  "tester_get_status",
  "bot_get_list",
  "tester_data_set_config",
  "tester_get_securities",
  "tester_execution_set_config",
  "tester_portfolio_set_config",
  "tester_charges_set_config",
  "bot_create",
  "bot_get_sources",
  "bot_set_config_tab_simple",
  "tester_execution_get_config",
  "tester_data_get_config",
  "tester_portfolio_get_config",
  "tester_charges_get_config",
  "bot_get_config_tab_simple",
  "bot_get_params",
  "tester_start",
  "tester_get_report",
  "bot_journal_get_statistics",
  "bot_delete",
]);
let client, transport;
const connect = async () => {
  for (let k = 0; k < 45; k++) {
    client = new Client(
      { name: "TEST_ONLY deterministic market fixture", version: "1" },
      { capabilities: { experimental: {}, logging: {} } },
    );
    transport = new StreamableHTTPClientTransport(new URL("http://localhost:16506/api/v2/mcp"), {
      requestInit: { headers: { "X-Api-Key": settings[1] } },
    });
    try {
      await client.connect(transport, { timeout: 3000 });
      return;
    } catch {
      await client.close().catch(() => {});
      await pause(1000);
    }
  }
  throw Error("Dedicated local tester MCP endpoint unavailable");
};
const call = async (name, args = {}) => {
  if (!ops.has(name)) throw Error("Fixture operation forbidden");
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
  const raw = r.content?.find((x) => x.type === "text")?.text ?? "";
  if (r.isError) throw Error(name + ": " + raw.replaceAll(settings[1], "***").slice(0, 450));
  return r.structuredContent ?? JSON.parse(raw);
};
const require = (c, msg) => {
  if (!c) throw Error(msg);
};
const save = (folder, file, value) => writeFile(join(folder, file), JSON.stringify(value, null, 2));
const mode = async () => {
  const status = await call("terminal_get_status");
  require(status.mode === "IsTester", "Refuse any non-tester terminal");
  return status;
};
const write = async (name, args) => {
  await mode();
  return call(name, args);
};
try {
  await connect();
  const terminal = await mode();
  const existing = await call("bot_get_list");
  require((Array.isArray(existing) ? existing : existing.bots)?.length ===
    0, "Expected empty isolated tester");
  await write("tester_data_set_config", {
    source_type: "Folder",
    folder_path: data,
    type_tester_data: "Candle",
    date_from: "2001-01-01T00:00:00",
    date_to: "2001-02-19T00:00:00",
    delete_trades_from_memory: true,
  });
  let security;
  for (let i = 0; i < 20 && !security; i++) {
    const all = await call("tester_get_securities");
    security = (all.securities ?? []).find((x) => String(x.name).includes("ARC_TEST_ONLY"));
    if (!security) await pause(700);
  }
  require(security, "Dedicated synthetic security not found");
  const config0 = await call("tester_execution_get_config");
  require(config0.engine_sha256 === hash &&
    config0.candle_market_slippage_model === "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1" &&
    config0.tester_data_type === "Candle", "Unexpected native loaded build/mode");
  for (const [label, steps] of [
    ["baseline", 0],
    ["stress", 3],
  ]) {
    const folder = join(base, label),
      id = "ARC_TEST_ONLY_" + label;
    await mkdir(folder, { recursive: true });
    await write("tester_execution_set_config", {
      slippage_to_simple_order: steps,
      slippage_to_stop_order: steps,
      order_execution_type: "Intersection",
    });
    await write("tester_portfolio_set_config", {
      start_portfolio: 100000,
      portfolio_calculation_enabled: true,
    });
    await write("tester_charges_set_config", {
      dividends_is_on: false,
      taxes_is_on: false,
      margin_regime: "Off",
    });
    await write("bot_create", { strategy_name: "ArcSyntheticMarketProbe", name: id });
    const source = await call("bot_get_sources", { bot_id: id });
    require(source.sources?.length === 1, "Expected singleton synthetic robot source");
    const tab = source.sources[0].name;
    await write("bot_set_config_tab_simple", {
      bot_id: id,
      tab_name: tab,
      server_type: "Tester",
      server_full_name: "Tester",
      portfolio_name: "GodMode",
      emulator_is_on: true,
      security_name: security.name,
      time_frame: "Day",
      commission_type: "Percent",
      commission_value: 0.05,
    });
    await save(folder, "tester-config.json", {
      data: await call("tester_data_get_config"),
      execution: await call("tester_execution_get_config"),
      portfolio: await call("tester_portfolio_get_config"),
      charges: await call("tester_charges_get_config"),
      tab: await call("bot_get_config_tab_simple", { bot_id: id, tab_name: tab }),
      parameters: await call("bot_get_params", { bot_id: id }),
    });
    await save(folder, "test-only-metadata.json", {
      classification: "TEST_ONLY_SYNTHETIC",
      engine_sha256: hash,
      candle_sha256: candleHash,
      run: id,
      strategy: "ArcSyntheticMarketProbe",
      steps,
      ticker: security.name,
      timeframe: "Day",
      commission_percent: 0.05,
    });
    await pause(6000);
    await write("tester_start", { fast_forward: true });
    let status;
    for (let i = 0; i < 100; i++) {
      status = await call("tester_get_status");
      if (status.regime === "Pause" && status.progress_percent === 100) break;
      await pause(800);
    }
    await save(folder, "tester-status.json", status);
    require(status.regime === "Pause" && status.progress_percent === 100, "Tester did not finish");
    const report = await call("tester_get_report");
    await save(folder, "ostester-report.json", report);
    await save(
      folder,
      "robot-journal.json",
      await call("bot_journal_get_statistics", { bot_name: id, side: "All" }),
    );
    const rows = report.execution_export?.rows ?? [];
    require(rows.length === 8, "Expected eight native fills, observed " + rows.length);
    require(report.execution_export.complete === true, "Incomplete native execution export");
    console.log(label + ": " + rows.length + " native fills");
    await write("bot_delete", { bot_id: id });
  }
  const a = JSON.parse(await readFile(join(base, "baseline/ostester-report.json"), "utf8")).execution_export,
    b = JSON.parse(await readFile(join(base, "stress/ostester-report.json"), "utf8")).execution_export;
  const canonical = (r) => r.rows.slice().sort((x, y) => x.time_native.localeCompare(y.time_native));
  const x = canonical(a),
    y = canonical(b);
  const opens = new Map(
    (await readFile(join(data, "ARC_TEST_ONLY.txt"), "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const [date, , o] = line.split(",");
        return [date, Number(o)];
      }),
  );
  require(x.length === y.length, "Fill count mismatch");
  const pairs = [];
  for (let i = 0; i < x.length; i++) {
    const p = x[i],
      q = y[i];
    for (const k of [
      "side",
      "symbol",
      "time_native",
      "native_quantity",
      "price_step",
      "lot_size",
      "price_step_cost",
    ])
      require(p[k] === q[k], "Native identity differs at " + k);
    const date = p.time_native.slice(0, 10).replaceAll("-", "");
    require(opens.get(date) === p.price, "Baseline is not actual synthetic candle Open");
    const expected = (p.side === "Buy" ? 1 : -1) * 3 * p.price_step;
    require(Math.abs(q.price - p.price - expected) < 1e-8, "Adverse fill delta differs");
    require(p.price_step > 0, "Native tick invalid");
    const oa = a.orders.find((o) => o.order_ref === p.order_ref),
      ob = b.orders.find((o) => o.order_ref === q.order_ref);
    require(oa?.type_order === "Market" &&
      ob?.type_order === "Market" &&
      oa.is_stop_or_profit === false &&
      ob.is_stop_or_profit === false, "Branch must be plain Market");
    require(p.trade_parent_order_native === oa.order_number_market_native &&
      q.trade_parent_order_native ===
        ob.order_number_market_native, "MyTrade parent must match native order");
    pairs.push({
      time: p.time_native,
      side: p.side,
      tick: p.price_step,
      quantity: p.native_quantity,
      baseline_price: p.price,
      stressed_price: q.price,
      expected_delta: expected,
    });
  }
  for (const e of [a, b]) {
    for (const c of e.position_commissions) {
      const fills = e.rows.filter((r) => r.position_ref === c.position_ref);
      const expected = fills.reduce(
        (v, r) =>
          v + (r.price * r.native_quantity * c.lot_size * c.money_per_price_unit * c.commission_value) / 100,
        0,
      );
      require(c.commission_type === "Percent" &&
        c.commission_value === 0.05 &&
        c.open_native_quantity === 0 &&
        Math.abs(c.position_commission_total - expected) <
          1e-8, "Native cumulative commission differs from expected actual fill cost");
    }
  }
  require(a.position_commissions.reduce((n, c) => n + c.position_commission_total, 0) ===
    b.position_commissions.reduce(
      (n, c) => n + c.position_commission_total,
      0,
    ), "Unexpected commission change in balanced deterministic pair");
  await save(base, "native-pair-verification.json", {
    classification: "TEST_ONLY_SYNTHETIC",
    engine_sha256: hash,
    candle_sha256: candleHash,
    checks: "real native Tester MCP reports, plain-market fill type and unchanged fill metadata",
    pairs,
    baseline_commissions: a.position_commissions,
    stress_commissions: b.position_commissions,
  });
  console.log("Verified " + pairs.length + " real native fills");
} catch (e) {
  console.error(String(e.message ?? e).replaceAll(settings[1], "***"));
  process.exitCode = 1;
} finally {
  await transport?.terminateSession().catch(() => {});
  await client?.close().catch(() => {});
}
