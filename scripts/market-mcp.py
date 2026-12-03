# SPDX-License-Identifier: Apache-2.0
"""Run pinned Market MCP with an optional extra CA file scoped to this process.

The pinned upstream explicitly creates a truststore SSLContext, bypassing HTTPX's
usual SSL_CERT_FILE handling. MARKET_MCP_CA_FILE extends that context without
changing the operating system's trust store or disabling certificate/host checks.
Compatible with konstantinmk/market-mcp 8cd695488b82c2fefef97dcf2cee96cabc2cabd4.
"""
import os
import ssl
from pathlib import Path

import market_mcp.http as market_http

ca_file = os.environ.get("MARKET_MCP_CA_FILE")
if ca_file:
    ca_path = Path(ca_file)
    if not ca_path.is_absolute() or not ca_path.is_file():
        raise ValueError("MARKET_MCP_CA_FILE must name an existing absolute CA file")
    original_context = market_http._ssl_context

    def context_with_ca():
        context = original_context()
        if context is True:
            context = ssl.create_default_context()
        if context is False or context.verify_mode != ssl.CERT_REQUIRED or not context.check_hostname:
            raise RuntimeError("Market MCP TLS certificate and hostname checks must remain enabled")
        context.load_verify_locations(cafile=str(ca_path))
        return context

    market_http._ssl_context = context_with_ca

from market_mcp.server import main

main()
