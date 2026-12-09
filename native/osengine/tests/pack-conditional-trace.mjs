// SPDX-License-Identifier: Apache-2.0
// Package only raw, contiguous native activation -> submit -> match triplets.
// Does not infer missing events, fabricate trace data, or overwrite archived files.
import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const [rawArg, ...dirs] = process.argv.slice(2);
if (!rawArg || dirs.length < 1)
  throw Error("Usage: node pack-conditional-trace.mjs <raw-jsonl> <run-dir> [run-dir ...]");
const pin = "a904ed475c0383ea08b931a083582cf93e242d100e966e0d4913a7a8b3e6caf1";
const raw = await readFile(resolve(rawArg));
const lines = raw
  .toString("utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const fail = (msg) => {
  throw Error(msg);
};
const check = (v, msg) => {
  if (!v) fail(msg);
};
const folders = dirs.map((d) => resolve(d));
const byRun = new Map(folders.map((folder) => [basename(folder), { folder, records: [] }]));
check(
  byRun.size === folders.length && [...byRun.keys()].every((run) => /^ta_[a-f0-9]{32}$/.test(run)),
  "Invalid or duplicate run directory",
);
check(lines.length > 0 && lines.length % 3 === 0, "Missing or incomplete trace triplets");
for (let i = 0; i < lines.length; i += 3) {
  const [act, sub, match] = lines.slice(i, i + 3);
  const run = typeof act.tab === "string" && act.tab.endsWith("tab0") ? act.tab.slice(0, -4) : null;
  const group = byRun.get(run);
  check(
    group &&
      act.event_type === "CONDITIONAL_ACTIVATION" &&
      sub.event_type === "CONDITIONAL_SUBMIT" &&
      match.event_type === "CONDITIONAL_CANDLE_MATCH" &&
      sub.tab === act.tab &&
      act.position === sub.position &&
      sub.order_user === match.order_user,
    "Unexpected or unaligned trace triplet",
  );
  group.records.push(act, sub, match);
}
const outputs = [];
for (const [run, group] of byRun) {
  const report = JSON.parse(await readFile(join(group.folder, "ostester-report.json"), "utf8"));
  const e = report.execution_export;
  check(
    report.robots?.length === 1 &&
      report.robots[0].name === run &&
      e?.complete === true &&
      e.engine_sha256 === pin &&
      report.tester_settings?.engine_sha256 === pin,
    "Wrong run or diagnostic engine identity",
  );
  const conditional = e.orders.filter((o) => o.is_stop_or_profit === true);
  check(
    conditional.length > 0 && group.records.length === 3 * conditional.length,
    "Trace count does not cover conditional orders",
  );
  const orders = new Map(conditional.map((o) => [o.order_number_user_native, o]));
  check(orders.size === conditional.length, "Duplicate conditional order identity");
  for (let i = 0; i < group.records.length; i += 3) {
    const [act, sub, match] = group.records.slice(i, i + 3);
    const order = orders.get(sub.order_user);
    check(
      order &&
        order.position_number_native === act.position &&
        order.order_number_market_native === match.order_market &&
        order.bot_name === act.tab &&
        order.position_symbol === act.symbol &&
        order.side === match.side &&
        e.rows.filter(
          (r) => r.order_ref === order.order_ref && r.trade_parent_order_native === match.order_market,
        ).length === 1,
      "Trace does not align with one actual native conditional fill",
    );
    orders.delete(sub.order_user);
  }
  check(orders.size === 0, "Conditional order trace coverage incomplete");
  const dst = join(group.folder, "native-conditional-trace.json");
  let exists = false;
  try {
    await access(dst);
    exists = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  check(!exists, "Trace sidecar already exists");
  outputs.push({ dst, run, records: group.records });
}
for (const { dst, run, records } of outputs) {
  await writeFile(
    dst,
    `${JSON.stringify(
      {
        schema_version: 1,
        engine_sha256: pin,
        run,
        raw_trace_sha256: createHash("sha256").update(raw).digest("hex"),
        records,
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
  console.log(`${run}: packed ${records.length} independently logged events`);
}
