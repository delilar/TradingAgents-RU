# ADR 0013 (runtime budget transaction and recovery)

- Version: 1.0 / proposed implementation decision, 2026-12-09.
- Baseline: ARC-1.0 sections 4, 13, 13.1, 13.3, 15, 15.1.
- Dependencies: existing SQLite archive, ARC ledger and unique native resource lease, validated native pass plans, explicit provider usage contracts.

## Gap before changes

The native queue already reserves passes atomically and keeps unknown native operations locked, but LLM fields are configured without usage accounting, there is no shared LLM capacity control, and wall time is only checked at dispatch. Cancellation may race with result settlement and interrupted work must not be assumed stopped. CPU/RAM are not enforced by the OS. A provider token count or optimizer report can be incomplete: an estimate is not an observation. Stage allocations in §13.2, mutable operator-authorized resource limits, isolated native worker pool, hard OS resource controls and end-to-end real-provider metering are unverified/partial.

## Decision

Retain the native ARC queue and pass ledger. Add a linked LLM reservation ledger in the same SQLite archive, never patch the original baseline, experiment rows or historical evidence. Use BEGIN IMMEDIATE across admission checks, reservation creation, capacity and campaign state changes. Each LLM key is unique in its campaign. A retry with the same key must never call the provider again, including after crash; reconcile a durable receipt instead. Trusted local adapters provide bounded requests and measured normalized usage, not agent-supplied billing claims. Require frozen model version and USD tariff version/rates; use integer microdollar accounting, conservative rounding and reject unknown tariffs or bounds. Input reservation is UTF-8 byte count plus explicit framing upper bound; this assumes a byte-based tokenizer bound attested by the adapter (unsupported tokenization is not safe). Reserve output and reasoning independently, avoiding overlap in settlement, and pass caps plus cancellation signal to the adapter. No real provider enabled by this implementation.

Native and LLM capacity count all reserved/unknown work. OsEngine remains globally serialized. Unknown execution after timeout/cancel/connection loss keeps budget and capacity locked, never retries automatically; only trusted measured reconciliation releases it, duplicate identical settlements are idempotent, conflicting settlements reject. An overrun is recorded as actual usage and stops further dispatch; no misleading clipping or retroactive assertion of a hard cost guarantee. Campaign cancellation is terminal even if a late settlement arrives. Budget exhaustion stops dispatch; temporarily occupied capacity is not consumable-budget exhaustion.

Wall time includes paused time since campaign's first start. Runtime time and optional local-process CPU/RSS thresholds are cooperative guards with sampled telemetry and abort signals; a signal is not proof a subprocess or remote provider stopped. Native operations may ignore the signal and require external reconciliation. CPU sampling measures percent of one logical core, RSS measures only this process; neither is a machine-wide or process-tree limit nor a hard OS quota. Settlements are only authoritative once measured usage is known. Status will expose reserved, actual, pending/unknown, currency, capacity and guard scope with no sealed results or prompt content.

## Verification

Temporary SQLite fixtures/mock workers and mock LLM only; test races, duplicate keys, conservative estimates, tariff pin, overlap and accounting, overrun, timeout/cancel, unknown reconciliation and status. No primary database, real external provider, paper/live trading or holdout execution. Existing ARC native tests remain intact, with wider checks at integration.

## Review amendments before integration (2026-12-09)

- Each usage receipt includes served provider/model/model version, bound to the frozen tariff. A durable unique SQLite receipt identity prohibits reusing a provider request ID across keys or campaigns. A mismatch or duplicate identity leaves the reservation unknown rather than assigning someone else's charge.
- Only a guard failure proven to occur before the executor/adapter callback starts is classified NOT_DISPATCHED. It records zero native passes/LLM tokens/cost, releases capacity and retains the historical reservation record/key. After callback entry, an abort is not proof of no external invocation.
- Distinguish queue iterations ("runs" for backwards-compatible status) from native experiment invocations: reviewed validation reserves three, tester/screening and optimizer reserve one. maxExperimentRuns applies to reserved plus actual native invocations; maxIterations applies to queue iterations. Settled historical rows without measured invocation count retain the conservative plan bound; no historical rows are modified.
- Existing tester/optimizer/validation APIs receive the ARC abort signal. This improves cooperative cancellation but does not establish native termination, so uncertain operations remain locked.

Focused local execution evidence: isolated TypeScript production build succeeded; node --test ran 41/41 tests (ARC core 8, execution 3, loop 7, retry 3, new runtime budget 11, staged 9), zero failures/skips. The temporary build and SQLite fixtures were removed. Full repository validation and final/cohort fixture compatibility remain integration checks.

## Compound generation controller (review amendment, 2026-12-09)

The existing direct generation workflow remains a distinct operator workflow. Its OsData preparation can reacquire files, so the new ARC compound controller currently accepts only a trusted injected TEST_ONLY adapter; no production CLI or chat dispatch is enabled pending verification of both pinned files immediately before each underlying native launch.

Internal generation_cycle plans commit deterministic generated class/source SHA256, the reviewed generation declaration with explicit compile/register, complete optimizer inputs and both exact discovery/development pins. A single ARC queue reservation covers 1 initial + full optimizer-grid + 3 validation stress passes and five native invocations. Both windows must be non-sealed and match the frozen protocol; development access is conservatively recorded before entering the injected adapter. The settlement independently rereads the workflow report and hash-checked experiment artifacts newer than the reservation, validates dependencies and exact source, engine, dataset, parameter/cost and stress identities, and derives counts from normalized complete optimizer reports and observed completed scenarios. No candidate permits a known two-invocation outcome only when the optimizer shows no eligible final in-sample candidate and the validation archive explicitly reports zero scenarios and NEEDS_MORE_TESTING. ACCEPT is never promoted. Missing or partial native evidence leaves the reservation unknown; retry is not automatic. Real adapter integration remains PARTIAL.

Budget status now explicitly identifies arc-runtime-budget-v1. Legacy campaign configs remain byte-unchanged; on resume this accounting version charges legacy settled compound validation at the conservative three-invocation bound unless measured counts are present. The predispatch guard recognizes only its own invocation marker: nested guard denial cannot assert zero work after entry; concurrent recovery to UNCERTAIN does not prevent release of independently proven never-dispatched work.

Compound focused evidence: isolated production TypeScript build, 22/22 core/runtime/compound mock tests; after adding explicit no-candidate accounting and verdict enum, isolated production build and the updated 3/3 compound tests passed. No real workflow adapter, native process or primary archive was called.

## Pinned operator adapter (integration extension)

The optional native path now uses the existing `runGenerationWorkflow` and `runValidation` through the same compound reservation. The operator explicitly supplies both canonical OsData files and SHA identities; `readPinnedOsDataSet` never downloads data, verifies the canonical TQBR set and `Settings.txt`, and the native adapters repeat the byte and selected-set checks immediately before start. Engine identity is checked between dispatches. The dedicated `generation-cycle-plan` and `generation-cycle-run` operations are operator-only; generic campaign dispatch still refuses the compound controller. Offline quality remains unavailable rather than being fabricated. Local byte checks are not an attestation of native cached bytes after loading; final admission remains separate and fail-closed.
