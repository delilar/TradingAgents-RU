// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
//
// Mock MCP servers as the tests configure them, and a way to tell the processes they start apart.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { listProcesses } from "../../windows/helpers/stub.mjs";

const execFileAsync = promisify(execFile);

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const MOCK = join(ROOT, "test", "mcp", "helpers", "mock-server.mjs");
export const MOCK_CMD = join(ROOT, "test", "mcp", "mock-server.cmd");

/**
 * A mock server's configuration, as `resolveMcpServers` would produce it, with `overrides` applied.
 * The last argument is a marker naming the server's processes: the test files run in parallel, so
 * "mock-server" in a command line alone would match the other files' servers.
 */
export function mockServer(name = "mock", { env = {}, args = [MOCK], ...overrides } = {}) {
  const marker = `${name}-${randomUUID()}`;
  return {
    name,
    transport: "stdio",
    command: process.execPath,
    args: [...args, "--marker", marker],
    env,
    headers: {},
    cwd: undefined,
    url: undefined,
    enabled: true,
    timeoutMs: 15_000,
    toolTimeoutMs: 15_000,
    allow: [],
    deny: [],
    ...overrides,
  };
}

/** The mock's processes still running, as `pid=… command line`: none is what a closed manager leaves. */
export async function stranded(server) {
  const marker = server.args.at(-1);
  // Windows: the Windows tests' reader (Get-CimInstance). Elsewhere: ps, for the CI matrix's other systems.
  const lines =
    process.platform === "win32"
      ? (await listProcesses()).map((p) => `pid=${p.pid} ${p.commandLine}`)
      : (await execFileAsync("ps", ["-ww", "-axo", "pid=,args="])).stdout.split("\n");
  return lines.filter((line) => line.includes(marker));
}

/** A server that starts and never answers initialize: `node` reading its stdin (the `--` keeps node's own options apart from the marker). */
export const SILENT_ARGS = ["-e", "process.stdin.resume()", "--"];
