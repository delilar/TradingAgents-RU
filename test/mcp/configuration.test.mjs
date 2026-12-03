// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${NAME}` in plain strings is the syntax under test
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  MCP_CONNECT_TIMEOUT_MS,
  MCP_TOOL_TIMEOUT_MS,
  mcpServersSchema,
  resolveMcpServers,
} from "../../dist/mcp/configuration.js";

const baseDir = join(tmpdir(), "ta-mcp-config");

test("a stdio server resolves with the defaults, ${NAME} filled from the environment and nothing else", () => {
  const { servers, problems } = resolveMcpServers(
    {
      "t-invest": {
        command: "npx",
        args: ["-y", "t-invest-mcp@0.2.1"],
        env: {
          TINKOFF_API_TOKEN: "${TINKOFF_API_TOKEN}",
          LITERAL:
            "$HOME, %HOME% and ${1BAD} are not substitutions, ${TINKOFF_API_TOKEN} twice: ${TINKOFF_API_TOKEN}",
        },
      },
    },
    { TINKOFF_API_TOKEN: "t-secret" },
    baseDir,
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(servers, [
    {
      name: "t-invest",
      transport: "stdio",
      command: "npx",
      args: ["-y", "t-invest-mcp@0.2.1"],
      cwd: undefined,
      url: undefined,
      headers: {},
      env: {
        TINKOFF_API_TOKEN: "t-secret",
        LITERAL: "$HOME, %HOME% and ${1BAD} are not substitutions, t-secret twice: t-secret",
      },
      enabled: true,
      timeoutMs: MCP_CONNECT_TIMEOUT_MS,
      toolTimeoutMs: MCP_TOOL_TIMEOUT_MS,
      allow: undefined,
      deny: [],
    },
  ]);
});

test("an http server resolves with its headers and limits; a relative cwd is against the config's directory", () => {
  const { servers, problems } = resolveMcpServers(
    {
      moex: {
        transport: "http",
        url: "https://example.invalid/mcp",
        headers: { Authorization: "Bearer ${MOEX_ALGOPACK_TOKEN}" },
        timeoutMs: 5000,
        toolTimeoutMs: 1000,
        allow: ["get_*"],
        deny: ["place_*"],
      },
      local: { command: "node", cwd: "servers", enabled: false, args: ["server.js"] },
    },
    { MOEX_ALGOPACK_TOKEN: "abc" },
    baseDir,
  );
  assert.deepEqual(problems, []);
  const [moex, local] = servers;
  assert.equal(moex.transport, "http");
  assert.equal(moex.headers.Authorization, "Bearer abc");
  assert.equal(moex.timeoutMs, 5000);
  assert.equal(moex.toolTimeoutMs, 1000);
  assert.deepEqual(moex.deny, ["place_*"]);
  assert.equal(local.cwd, join(baseDir, "servers"));
  assert.equal(local.enabled, false);
  assert.deepEqual(local.args, ["server.js"]);
});

test("a server missing a variable is a problem naming it, and the other servers still resolve", () => {
  const { servers, problems } = resolveMcpServers(
    {
      broken: { command: "npx", env: { A: "${ONE_MISSING}", B: "${ANOTHER_MISSING} then ${ONE_MISSING}" } },
      fine: { command: "node" },
    },
    {},
    baseDir,
  );
  assert.deepEqual(
    servers.map((s) => s.name),
    ["fine"],
  );
  assert.deepEqual(problems, [
    {
      name: "broken",
      message: "needs ANOTHER_MISSING, ONE_MISSING set in the environment",
      transport: "stdio",
      missingEnv: ["ANOTHER_MISSING", "ONE_MISSING"],
    },
  ]);
});

test("a server that cannot work is a problem on its own, saying what is wrong", () => {
  const { servers, problems } = resolveMcpServers(
    {
      "no-command": {},
      "no-url": { transport: "http" },
      both: { command: "npx", url: "https://example.invalid/mcp" },
      "stray-command": { command: "npx", transport: "http", url: "https://example.invalid/mcp" },
      "-leading-dash": { command: "npx" },
      "bad-timeout": { command: "npx", timeoutMs: -1 },
      "bad-url": { transport: "http", url: "not a url" },
      "bad-env": { command: "npx", env: { PORT: 8080 } },
    },
    {},
    baseDir,
  );
  assert.deepEqual(servers, []);
  assert.deepEqual(
    problems.map((p) => [p.name, p.message, p.transport]),
    [
      ["no-command", 'command: transport "stdio" needs "command"', "stdio"],
      ["no-url", 'url: transport "http" needs "url"', "http"],
      ["both", 'url: "url" goes with transport "http"', "stdio"],
      ["stray-command", 'command: "command" goes with transport "stdio"', "http"],
      [
        "-leading-dash",
        'the name must start with a letter or digit and contain only letters, digits, "_" and "-"',
        "stdio",
      ],
      ["bad-timeout", "timeoutMs: Too small: expected number to be >0", "stdio"],
      ["bad-url", "url: Invalid URL", "http"],
      ["bad-env", "env.PORT: Invalid input: expected string, received number", "stdio"],
    ],
  );
});

test("a mcpServers field that is not an object is one problem; an absent one is nothing", () => {
  assert.deepEqual(resolveMcpServers(undefined, {}, baseDir), { servers: [], problems: [] });
  assert.deepEqual(resolveMcpServers(["npx"], {}, baseDir), {
    servers: [],
    problems: [{ name: "mcpServers", message: "must be an object of servers by name" }],
  });
});

test("mcpServersSchema checks the whole field at once", () => {
  assert.equal(
    mcpServersSchema.safeParse({ a: { command: "npx" }, b: { transport: "http", url: "https://x.invalid" } })
      .success,
    true,
  );
  assert.equal(mcpServersSchema.safeParse({ "bad name": { command: "npx" } }).success, false);
  assert.equal(mcpServersSchema.safeParse({ a: { transport: "http" } }).success, false);
  assert.equal(mcpServersSchema.safeParse("npx").success, false);
});

test("an omitted allow list differs from an explicit empty whitelist", () => {
  const { servers, problems } = resolveMcpServers(
    {
      omitted: { command: "node" },
      empty: { command: "node", allow: [] },
      listed: { command: "node", allow: ["get_*"] },
    },
    {},
    baseDir,
  );
  assert.deepEqual(problems, []);
  assert.equal(servers[0].allow, undefined);
  assert.deepEqual(servers[1].allow, []);
  assert.deepEqual(servers[2].allow, ["get_*"]);
});
