# Market MCP and scoped TLS trust

Tested upstream: [konstantinmk/market-mcp](https://github.com/konstantinmk/market-mcp/tree/8cd695488b82c2fefef97dcf2cee96cabc2cabd4), MIT, version 0.1.0. Python 3.13.14, uv 0.13.12 and its frozen dependency lock (MCP Python SDK 2.2.0) were used on Windows. Python is needed only for this optional external server.

Install in your chosen external server folder:

```powershell
git clone https://github.com/konstantinmk/market-mcp.git
cd market-mcp
git checkout 8cd695488b82c2fefef97dcf2cee96cabc2cabd4
uv sync --frozen
uv run pytest
```

Run the server's venv Python with this application's `scripts/market-mcp.py` as its argument. Use absolute paths in MCP configuration. Set `TINVEST_TOKEN` to an empty string and `ENABLE_PORTFOLIO=false` for public MOEX ISS only. `CACHE_PATH` may name a writable application cache. Seven tools are discovered without a broker token; normalizing quotes/history needs `find_instrument`, `get_quote`, `get_candles`.

The local Windows trust store rejected the actual MOEX certificate chain (`SEC_E_UNTRUSTED_ROOT`). MOEX documents its [migration to Russian Trusted CA](https://www.moex.com/n106155?nt=106), and [Gosuslugi](https://www.gosuslugi.ru/crt) distributes the roots. This project does not import anything into Windows trust stores or disable TLS verification.

`russian-trusted-root-ca.pem` is the public certificate downloaded over verified HTTPS from:

https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt

- Subject/issuer: Russian Trusted Root CA, Ministry of Digital Development and Communications.
- SHA-256 certificate fingerprint (DER): `D26D2D0231B7C39F92CC738512BA54103519E4405D68B5BD703E9788CA8ECF31`.
- SHA-256 of the bundled PEM file: `936A43FEA6E8E525BCC0F81ACD9C3D21B4FC4B9B68ACEA7906D698005AFC6504`.
- The actual `iss.moex.com` leaf and supplied intermediate chain were successfully validated against this root, including hostname, on 2026-12-03.

To extend trust only for Market MCP, set `MARKET_MCP_CA_FILE` to this certificate's absolute path and run `scripts/market-mcp.py`. The pinned upstream explicitly creates a truststore context and bypasses ordinary HTTPX `SSL_CERT_FILE` handling; the wrapper adds this CA to that context. Certificate and hostname checks remain mandatory. Without the variable, the wrapper retains upstream trust behavior.

Example from the TradingAgents checkout:

```powershell
$env:MOEX_CA_FILE = (Resolve-Path .\integrations\market-runtime\russian-trusted-root-ca.pem).Path
```

Then reference `${MOEX_CA_FILE}` in the MCP server's `env` block. For the Node T-Invest server use `NODE_EXTRA_CA_CERTS`; for Market MCP use `MARKET_MCP_CA_FILE`. Both are scoped to the launched server process.

The certificate is public trust material, not a credential. Supplying an additional trust anchor is a security decision: review its official origin and fingerprint when deploying elsewhere. The wrapper is tied to the pinned upstream's private context function, so repeat compatibility and live TLS tests before upgrading that server.
