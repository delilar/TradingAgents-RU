import assert from "node:assert/strict";
import { test } from "node:test";
import { completedSignalAt, replayCloseCallbacks } from "../../scripts/audit-generation-mtf-repeat.mjs";

const halfHour = 1800000;
const bars = (width, prices) => prices.map((close, i) => ({ start: i * width, end: (i + 1) * width, close }));
test("causal trace is cold on each run and independently gates unclosed, stale and incomplete lookbacks", () => {
  const p = bars(halfHour, [1, 2, 3, 4, 5, 6, 7, 8]),
    h = bars(halfHour * 2, [2, 4, 6, 8]);
  const t = halfHour * 6;
  const result = completedSignalAt(t, p, h);
  assert.equal(result.signal, "Buy");
  assert.equal(completedSignalAt(halfHour * 5, p, h).signal, "WARMUP");
  assert.equal(completedSignalAt(t, p.slice(0, 6), h.slice(0, 3)).signal, result.signal);
  const late = h.map((b, i) => (i === 2 ? { ...b, available: t + 1 } : b));
  assert.equal(completedSignalAt(t, p, late).signal, "WARMUP");
  assert.equal(completedSignalAt(t + 2 * halfHour, p, h.slice(0, 3)).signal, "STALE");
  assert.equal(completedSignalAt(t, p, [h[0], h[0], h[2]]).signal, "INVALID_LOOKBACK");
  assert.equal(
    completedSignalAt(
      t,
      p,
      h.map((b) => ({ ...b, available: b.start })),
    ).signal,
    "INVALID_LOOKBACK",
  );
  assert.deepEqual(completedSignalAt(t, p, h), result);
});

test("opposite orders at a shared close produce exactly one causal decision and a second run starts cold", () => {
  const primary = bars(halfHour, [1, 2, 3, 4, 5, 6, 7, 8]);
  const higher = bars(2 * halfHour, [2, 4, 6, 8]);
  const expected = [6, 7, 8].map((n) => ({ t: n * halfHour, signal: "Buy" }));
  for (const first of ["Min30", "Hour1"]) {
    assert.deepEqual(replayCloseCallbacks(primary, higher, first), expected);
    assert.deepEqual(replayCloseCallbacks(primary.slice(0, 5), higher.slice(0, 2), first), []);
    assert.deepEqual(replayCloseCallbacks(primary, higher, first), expected);
  }
});
