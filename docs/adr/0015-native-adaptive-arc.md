# ADR-0015 — Own native ARC instances and share adaptive research budgets

Date: 2026-12-09. Proposed before implementation. Baseline local 1044c23, CI 170b35b (only documentation differs), branch codex/arc-native-2026-12-09. Immutable OSENGINE-1.0 and ARC-1.0 unchanged.

- ARC-1: owned Windows kernel process tree, fresh isolated root/port, pinned runtime and fail-closed lifecycle; never kill non-owned processes. Associate status and verified cleanup with a named instance.
- Shared budget: transactional group with stable logical child keys; aggregate reservations and independent validation reserve. The existing local campaign and job ledgers remain authoritative; unknown outcomes retain reservation.
- Research roles: host-owned budgeted provider, strict structured output, observed usage only; no paid request without explicit budget.
- Adaptive controller: freeze a protocol, reviewed family axes and pinned development universe, not a sequential experiment list. Dynamically derive each candidate only after the prior archived result, record reasoning and exact input fingerprint, create idempotent linked child, use existing generation-cycle and reconciliation. Missing financial evidence stops or reports a technical gap; no ACCEPT from development. Keep TEST_ONLY and production archive routes separate.
- User controls: create/preview, explicit review of frozen plan hash, bounded start/resume, pause at settled iteration boundary, cancel, read-only tree/budget/report. Native session must be independently verified at operator boundary; no credentials or raw code supplied by chat.
- Pilot: use already exposed discovery/development only; no holdout; require hash-pinned data per instrument and adequate ownership. Do not assert actual multi-instrument results if data/engine unavailable. Preserve all technical attempts.
- Regression: independent reviews, immutable 140 experiments/trials/947 artifacts, paper not interrupted, separate CI branch.

Checkpoint SQLite SHA256 b845ff908b7317b45fb1c695db2fe605f027b00502213390037e465a9bc9ac05, integrity ok. No real trading or paid API.
