// SPDX-License-Identifier: Apache-2.0

import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Independent full-journal reconciliation, including events older than the UI's last 100. */
export function auditPaperSession(runs: string, session: string) {
  const db = new DatabaseSync(join(dirname(runs), "osengine-paper-tests", "paper.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db.prepare("SELECT state FROM sessions WHERE id=?").get(session);
    if (!row) throw new Error("Paper session not found");
    const state = JSON.parse(String(row.state));
    let cash = state.configuration.initial_cash as number;
    let shares = 0;
    let fills = 0;
    for (const row of db
      .prepare("SELECT body FROM journal WHERE session=? AND kind='fill' ORDER BY seq")
      .all(session)) {
      const fill = JSON.parse(String(row.body));
      const value = fill.shares * fill.price;
      cash += (fill.side === "buy" ? -value : value) - fill.commission;
      shares += (fill.side === "buy" ? 1 : -1) * fill.shares;
      fills++;
    }
    const pending = Number(
      db.prepare("SELECT COUNT(*) AS n FROM orders WHERE session=? AND status='pending'").get(session)?.n,
    );
    return {
      label: "TEST_ONLY",
      fills,
      cash,
      shares,
      reconciled: Math.abs(cash - state.cash) < 1e-7 && shares === state.shares,
      halted_orders_cancelled: state.regime !== "halted" || pending === 0,
      equity: state.price === null && shares !== 0 ? null : cash + shares * (state.price ?? 0),
    };
  } finally {
    db.close();
  }
}
