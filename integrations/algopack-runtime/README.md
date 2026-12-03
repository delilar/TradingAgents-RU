# Patched AlgoPack runtime

The checked source is `notryheart/moex-algopack-mcp` at
`920324e3b16cb4be83d0a2648b0ee44be74e9249` (Apache-2.0). Source is external, not vendored.

Use a separate Windows Python 3.13 environment and `uv pip install --python <runtime>/Scripts/python.exe -c <checkout>/integrations/algopack-runtime/constraints-py313-windows.txt <algopack-checkout>`.
The constraints capture the tested dependency versions, including MCP 1.30.0. They are not a portable hash lock.
The original frozen installation had audit findings; use the tested patched environment for this integration.

69 local tests passed, five integration tests deselected; `uv pip check` passed and pip-audit found no known
vulnerabilities in auditable dependencies. The local server package could not itself be audited through PyPI.
No paid entitlement or microstructure dataset is certified by those checks.

See [the combined integration notes](../ru-finance-runtime/README.md) and [research tool contracts](../../docs/ru-research.md).
