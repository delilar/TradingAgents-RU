# Optional Russian macro and microstructure servers

These are external processes. Their source code is not included in TradingAgents RU.
The optional entries in `config/mcp.example.json` are disabled until their paths and environment are configured.
Use `moex.context.finance` and `moex.context.algopack` to choose their aliases; null disables an adapter.
See [the tool contracts and limitations](../../docs/ru-research.md).

## RU Finance

Verified source: [diekinari/ru-finance-mcp](https://github.com/diekinari/ru-finance-mcp/tree/5f234f01b08016fac90a5dcca5f6414ca9a5accb),
commit `5f234f01b08016fac90a5dcca5f6414ca9a5accb`.
No license file or declared license was found at this commit; resolve redistribution rights before packaging its code.
Our adapter only calls its configured MCP process.

Create a separate Python 3.13 environment and install the checked-out source with
`uv pip install --python <runtime>/Scripts/python.exe -c <checkout>/integrations/ru-finance-runtime/constraints-py313-windows.txt --overrides <checkout>/integrations/ru-finance-runtime/security-overrides.txt <finance-checkout>`.
The constraints record the observed Windows environment, including MCP 1.30.0, rather than a portable hash lock.
Review the source and dependencies before enabling it. Do not apply the Windows constraints unchanged on Linux/macOS.
Launch `<runtime>/Scripts/python.exe -m ru_finance.mcp_server` with `MCP_TRANSPORT=stdio`.
The allowed CBR calls need no brokerage token. The actual test discovered 22 tools; our example allows only three.
RUONIA returned dated observations; the key-rate request timed out in the initial live probe.
A second probe through `ru_context` verified key rate, RUONIA and USD reference-rate data, each with an observation date.

The initial environment had 30 known audit findings in aiohttp/MCP. The separate patched environment has zero
known findings in auditable PyPI dependencies; the local RU Finance source itself is not covered by that database.
`moex` declares `aiohttp<=3.14.1`, which conflicts with the patched `aiohttp==3.14.4`. The explicit override is limited
to this CBR-only integration. `uv pip check` still reports this declaration mismatch: this is not a fully compatible
general-purpose RU Finance environment, and its other tools must remain disallowed. The patched environment
returned RUONIA and USD reference data; the key-rate source also showed intermittent connection failures.

## AlgoPack

Verified source: [notryheart/moex-algopack-mcp](https://github.com/notryheart/moex-algopack-mcp/tree/920324e3b16cb4be83d0a2648b0ee44be74e9249),
commit `920324e3b16cb4be83d0a2648b0ee44be74e9249`, Apache-2.0.
Use Python 3.12+ for the upstream checkout. Its `uv sync --frozen` baseline honors its `uv.lock`, but that baseline
had 37 known audit findings in seven dependencies. For the tested patched Windows environment use a separate
Python 3.13 venv and `uv pip install --python <runtime>/Scripts/python.exe -c <checkout>/integrations/algopack-runtime/constraints-py313-windows.txt <algopack-checkout>`.
Launch `<runtime>/Scripts/python.exe -m algopack_mcp` on Windows; Linux/macOS use `<runtime>/bin/python` with separately verified platform dependencies.
The actual test discovered nine tools. Its local tests passed with patched MCP 1.30.0: 69 tests, five integration tests deselected.
The patched environment passed `uv pip check` and had zero known findings in auditable PyPI dependencies;
the local AlgoPack source itself was skipped by the vulnerability database. The glossary returned data in this environment.
Public SBER candles and the metric glossary returned actual data without credentials.
Paid microstructure data was not verified: no entitlement credential was supplied, and the live request returned a TLS timeout.
Optional MOEX credentials belong in this subprocess environment, not the config text or repository.
`MOEX_ALGOPACK_TOKEN` is an exchange credential; an HTTP MCP gateway's Authorization header is a separate concern.

If a process requires the official Russian CA, supply an appropriate combined CA bundle through its supported
`SSL_CERT_FILE`/`REQUESTS_CA_BUNDLE` environment settings. Keep normal certificate verification enabled.
Our checks used an isolated bundle; the Windows trust store was unchanged.

Application and Node broker production audits also report zero known findings. Audit results are dated checks,
not a guarantee of security. Re-run audit, schema, regression and actual read-only checks before changing any runtime.
MCP 2.x was tested and rejected here because these sources still use FastMCP; use the compatible pinned 1.30.0,
not an untested major upgrade ([official migration guide](https://py.sdk.modelcontextprotocol.io/v2/migration/)).
