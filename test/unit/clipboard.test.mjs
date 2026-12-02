// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { clipboardTools, copyText } from "../../dist/cli/clipboard.js";

const TEXT = "Привет, Сбербанк — тест";

test("Windows copies through PowerShell's Set-Clipboard, the text on its input", () => {
  const [[command, args]] = clipboardTools("win32", {});
  assert.equal(command, "powershell");
  assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  const script = args[3];
  assert.match(script, /OpenStandardInput/);
  assert.match(script, /UTF8/);
  assert.match(script, /Set-Clipboard -Value/);
  // The other platforms' tools are as they were.
  assert.deepEqual(clipboardTools("darwin", {}), [["pbcopy", []]]);
  assert.deepEqual(clipboardTools("linux", { WSL_DISTRO_NAME: "Ubuntu" }), [["clip.exe", []]]);
  assert.deepEqual(clipboardTools("win32", { SSH_CONNECTION: "1 2 3 4" }), []);
});

test("copyText hands the text over unchanged, and reports what took it", () => {
  const calls = [];
  const copied = copyText(TEXT, {
    env: {},
    platform: "win32",
    write: () => {},
    run: (command, args, text) => {
      calls.push([command, args, text]);
      return true;
    },
  });
  assert.equal(calls.length, 1);
  const [command, , text] = calls[0];
  assert.equal(command, "powershell");
  assert.equal(text, TEXT);
  assert.deepEqual(copied, { local: true, terminal: true, unsupported: false });
});

// Overwrites the user's clipboard and runs PowerShell: opt in with TA_CLIPBOARD_TEST=1.
test("the Windows clipboard keeps Cyrillic (reads the clipboard back)", {
  skip: process.env.TA_CLIPBOARD_TEST !== "1" && "set TA_CLIPBOARD_TEST=1; it overwrites the clipboard",
}, (t) => {
  if (process.platform !== "win32") return t.skip("Windows only");
  const copied = copyText(TEXT, { env: {}, platform: "win32", write: () => {} });
  assert.ok(copied.local, "Set-Clipboard took the text");
  const read = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Clipboard -Raw)))",
    ],
    { encoding: "utf8" },
  );
  assert.equal(read.status, 0, read.stderr);
  assert.equal(Buffer.from(read.stdout.trim(), "base64").toString("utf8"), TEXT);
});
