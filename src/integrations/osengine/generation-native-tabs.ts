// SPDX-License-Identifier: Apache-2.0
import { isRecord } from "../../config/json.js";

type Row = Record<string, unknown>;
export type HistoricalTabTool =
  | "bot_get_list"
  | "optimizer_bot_get"
  | "terminal_get_status"
  | "bot_get_sources"
  | "bot_get_config_tab_simple"
  | "bot_set_config_tab_simple"
  | "optimizer_bot_tab_get_config"
  | "optimizer_bot_tab_set_config";

type Mode = { mode: "IsTester"; bot: string; commission: number } | { mode: "IsOsOptimizer" };
type Binding = { security: string; timeframe: string };
type Request =
  | { kind: "single"; strategy: string; binding: Binding }
  | { kind: "TEST_ONLY"; topology: "multi_tab" | "multi_timeframe" };

type NativeCall = (tool: HistoricalTabTool, args?: Row) => Promise<unknown>;

export async function verifyHistoricalRobot(call: NativeCall, target: Mode, strategy: string) {
  const state = await call("terminal_get_status");
  if (!isRecord(state) || state.mode !== target.mode) throw new Error("Historical terminal mode changed.");
  const info = await call(target.mode === "IsTester" ? "bot_get_list" : "optimizer_bot_get");
  const matches =
    typeof strategy === "string" &&
    strategy.length > 0 &&
    isRecord(info) &&
    (target.mode === "IsTester"
      ? Array.isArray(info.bots) &&
        info.bots.length === 1 &&
        isRecord(info.bots[0]) &&
        info.bots[0].class_name === strategy &&
        info.bots[0].name === target.bot
      : info.strategy_name === strategy && info.is_loaded === true);
  if (!matches) throw new Error("Historical robot identity mismatch.");
}

export async function configureHistoricalSimpleTabs(call: NativeCall, target: Mode, request: Request) {
  if (
    (target.mode !== "IsTester" && target.mode !== "IsOsOptimizer") ||
    (request.kind !== "single" && request.kind !== "TEST_ONLY")
  )
    throw new Error("Unsupported historical binding request.");
  if (
    request.kind === "single" &&
    ["EnginePair", "TA_TestOnlyTwin", "TA_TestOnlyMtfTrace"].includes(request.strategy)
  )
    throw new Error("This robot cannot use the single Simple tab execution path.");
  async function checkMode() {
    const status = await call("terminal_get_status");
    if (!isRecord(status) || status.mode !== target.mode)
      throw new Error("Historical terminal mode changed.");
  }
  const tester = target.mode === "IsTester";
  if (
    request.kind === "TEST_ONLY" &&
    request.topology !== "multi_tab" &&
    request.topology !== "multi_timeframe"
  )
    throw new Error("Unsupported native topology.");
  await verifyHistoricalRobot(call, target, request.kind === "single" ? request.strategy : "TA_TestOnlyTwin");
  const identity = tester ? { bot_id: target.bot } : {};
  const discovered = tester
    ? await call("bot_get_sources", identity)
    : await call("optimizer_bot_tab_get_config");
  const tabs = isRecord(discovered) ? discovered[tester ? "sources" : "tabs"] : undefined;
  const bindings =
    request.kind === "single"
      ? [request.binding]
      : [
          { security: "FIXA.txt", timeframe: "Min30" },
          request.topology === "multi_tab"
            ? { security: "FIXB.txt", timeframe: "Min30" }
            : { security: "FIXA.txt", timeframe: "Hour1" },
        ];
  if (
    !Array.isArray(tabs) ||
    tabs.length !== bindings.length ||
    !tabs.every((t) => isRecord(t) && t[tester ? "type" : "tab_type"] === "Simple")
  ) {
    throw new Error("Expected the exact historical Simple tab topology.");
  }
  const names = tabs.map((t) => t[tester ? "name" : "tab_name"]);
  if (
    !names.every((name): name is string => typeof name === "string" && name.length > 0) ||
    new Set(names).size !== names.length
  )
    throw new Error("Historical tab names are missing or ambiguous.");
  if (request.kind === "TEST_ONLY") {
    names.sort();
    if (!names[0]?.endsWith("tab0") || names[1] !== `${names[0].slice(0, -1)}1`)
      throw new Error("Unknown twin robot tab layout.");
  }
  const expected = bindings.map((binding, index) => ({
    name: names[index],
    fields: {
      security_name: binding.security,
      time_frame: binding.timeframe,
      ...(tester
        ? {
            server_type: "Tester",
            server_full_name: "Tester",
            portfolio_name: "GodMode",
            emulator_is_on: true,
            commission_type: "Percent",
            commission_value: target.commission,
          }
        : {}),
    },
  }));
  for (const { name, fields } of expected) {
    await checkMode();
    await call(tester ? "bot_set_config_tab_simple" : "optimizer_bot_tab_set_config", {
      ...identity,
      tab_name: name,
      ...fields,
    });
  }
  await checkMode();
  const verified: Row[] = [];
  for (const { name, fields } of expected) {
    const state = await call(tester ? "bot_get_config_tab_simple" : "optimizer_bot_tab_get_config", {
      ...identity,
      tab_name: name,
    });
    const actual = tester
      ? state
      : isRecord(state) && Array.isArray(state.tabs) && state.tabs.length === 1
        ? state.tabs[0]
        : null;
    if (
      !isRecord(actual) ||
      (!tester && (actual.tab_name !== name || actual.tab_type !== "Simple")) ||
      Object.entries(fields).some(([key, value]) => actual[key] !== value)
    ) {
      throw new Error("Historical tab configuration failed independent readback.");
    }
    verified.push(actual);
  }
  return verified;
}
