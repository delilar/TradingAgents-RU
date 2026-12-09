import assert from "node:assert/strict";
import test from "node:test";
import { confirmMarkedValidation } from "../../dist/integrations/osengine/validation.js";

const decision = { verdict: "ACCEPT", reasons: ["legacy closed equity passed"] };
const audit = {
  status: "COMPUTED",
  equity_complete: true,
  native_reconciled: true,
  confirmed_drawdown: null,
  metrics: { status: "COMPUTED", max_drawdown: 0.03 },
};
test("legacy passing closed equity cannot hide open-position marked drawdown", () => {
  assert.equal(
    confirmMarkedValidation(
      decision,
      [{ ...audit, metrics: { status: "COMPUTED", max_drawdown: 0.25 } }, audit, audit],
      20,
    ).verdict,
    "REJECT",
  );
  assert.equal(confirmMarkedValidation(decision, [audit, audit, audit], 20).verdict, "NEEDS_MORE_TESTING");
  assert.equal(confirmMarkedValidation(decision, [null, audit, audit], 20).verdict, "NEEDS_MORE_TESTING");
});
test("marked gate needs complete reconciliation and coverage before preserving a passing verdict", () => {
  const confirmed = { ...audit, confirmed_drawdown: 0.03 };
  assert.equal(confirmMarkedValidation(decision, [confirmed, confirmed, confirmed], 20).verdict, "ACCEPT");
  assert.equal(
    confirmMarkedValidation(decision, [{ ...confirmed, native_reconciled: false }, confirmed, confirmed], 20)
      .verdict,
    "NEEDS_MORE_TESTING",
  );
});
