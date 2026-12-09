# Requirements and acceptance

Follow [requirements governance](docs/requirements/README.md) for all TradingAgents RU and ARC work.

- Original specifications in `docs/requirements/baselines/` are immutable byte copies. Never silently edit them or replace their acceptance criteria with current implementation behavior.
- Record technical clarifications separately in an ADR or Change Log, with the requirement, reason, dependencies, decision status and version. Before fixing a specification/implementation conflict, record the gap and proposed resolution.
- Do not weaken acceptance thresholds or remove meaningful tests to make a stage pass. Technical component readiness and quantitative research outcomes are separate statuses.
- Add new requirements to the roadmap with their reason and dependencies. A baseline specification change needs explicit architectural/product rationale and a separately versioned successor; retain the original and decision history.
- At every stage completion, update the traceability matrix: requirement -> implementation -> test -> execution evidence. Mark unsupported or unverified scope PARTIAL/DEFERRED; do not infer completion from test count alone.
- Never describe previous retrospective ADRs as decisions approved before implementation. Historical experiment results remain immutable.

## Development sub-agent budget

User preference recorded 2026-12-09: choose models to fit delegated tasks. Use Terra for simple checks/documentation. For complex development use Sol or Astra at High reasoning effort or below; do not select higher effort. This governs development delegation, not the application's user-selected trading/research model.
