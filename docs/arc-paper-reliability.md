# ARC paper reliability checks

TEST_ONLY virtual sessions are stored in a dedicated paper test profile, outside the real experiment archive. No broker adapter or trading endpoint is used by these tests.

`test/mcp/osengine-paper-reliability.test.mjs` verifies:

- 145 chronological observations, two completed virtual fills, and full SQLite-journal reconciliation after both fills have disappeared from the UI's latest 100 entries.
- Disconnection pauses the session; a fresh Node process reads the same paused regime, held shares and feed-disconnected reason. After explicit resume, an observation dated two weeks later continues the virtual session. This is simulated elapsed market time, not a two-week live endurance run.
- Identical observations remain idempotent after restart; conflicting event payloads are rejected.
- An older injected public last-price snapshot is rejected by event-time ordering; polling failure pauses the feed and cancels pending orders.
- Explicit emergency halt persists across a fresh process; no pending orders remain and cash/inventory reconcile to the entire fill ledger.

Validation: build passed; all four reliability tests and all four existing paper tests passed. Existing paper tests additionally exercise a killed SQLite write transaction, loss-limit persistence and delayed-ISS provenance.

Absolute freshness is now enforced for public polling: snapshots older than 60 minutes or more than 60 seconds in the future are rejected before applying fills, even if their timestamp is later than the last stored event. Polling then pauses and cancels outstanding orders. The last optional `runPaperCommand` argument is an injected millisecond clock; production defaults to Date.now. The one-hour bound accommodates the documented delayed ISS feed; outside active sessions it intentionally requires a fresh snapshot before resuming virtual execution. Historical replay does not use the wall-clock gate. A new test explicitly rejects a newer-than-last observation that is nevertheless two weeks old, and rejects a future observation.

These tests do not claim live public-flow endurance, order book queue simulation, liquidity/slippage calibration, or a multi-day real outage test. Existing one-observation public smoke evidence from the previous stage is historical evidence, not a new live check.
