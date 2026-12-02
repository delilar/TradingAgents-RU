// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { colourLevel, themeFrom } from "../../dist/cli/theme.js";

const win32 = "win32";

test("NO_COLOR and TERM=dumb still win over every Windows mark", () => {
  assert.equal(colourLevel({ NO_COLOR: "1", WT_SESSION: "s", FORCE_COLOR: "3" }, win32), "none");
  assert.equal(colourLevel({ NO_COLOR: "", WT_SESSION: "s" }, win32), "truecolor");
  assert.equal(colourLevel({ TERM: "dumb", WT_SESSION: "s", FORCE_COLOR: "3" }, win32), "none");
});

test("TERM and COLORTERM decide first, as before, on every platform", () => {
  assert.equal(colourLevel({ COLORTERM: "truecolor" }, "linux"), "truecolor");
  assert.equal(colourLevel({ COLORTERM: "24bit" }, "darwin"), "truecolor");
  assert.equal(colourLevel({ TERM: "xterm-256color" }, win32), "256");
  assert.equal(colourLevel({ TERM: "xterm" }, "linux"), "16");
  assert.equal(colourLevel({}, "linux"), "16");
});

test("Linux and macOS ignore the Windows marks and FORCE_COLOR, as before", () => {
  const env = {
    WT_SESSION: "s",
    TERM_PROGRAM: "vscode",
    ANSICON: "1.71",
    ConEmuANSI: "ON",
    FORCE_COLOR: "3",
  };
  assert.equal(colourLevel(env, "linux"), "16");
  assert.equal(colourLevel(env, "darwin"), "16");
});

test("Windows Terminal and the VS Code terminal get truecolor", () => {
  assert.equal(colourLevel({ WT_SESSION: "s" }, win32), "truecolor");
  assert.equal(colourLevel({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.90" }, win32), "truecolor");
});

test("ConEmu with ANSI on and ANSICON get 256", () => {
  assert.equal(colourLevel({ ConEmuANSI: "ON" }, win32), "256");
  assert.equal(colourLevel({ ConEmuANSI: "Off" }, win32), "16");
  assert.equal(colourLevel({ ANSICON: "1.71" }, win32), "256");
});

test("FORCE_COLOR names the level; anything else non-empty only asks for colour", () => {
  assert.equal(colourLevel({ FORCE_COLOR: "1" }, win32), "16");
  assert.equal(colourLevel({ FORCE_COLOR: "2" }, win32), "256");
  assert.equal(colourLevel({ FORCE_COLOR: "3" }, win32), "truecolor");
  assert.equal(colourLevel({ FORCE_COLOR: "true" }, win32), "16");
  assert.equal(colourLevel({ FORCE_COLOR: "" }, win32), "16");
  assert.equal(colourLevel({ FORCE_COLOR: "0", WT_SESSION: "s" }, win32), "none");
  assert.equal(colourLevel({ FORCE_COLOR: "false" }, win32), "none");
});

test("FORCE_COLOR beats the terminal marks", () => {
  assert.equal(colourLevel({ FORCE_COLOR: "1", WT_SESSION: "s" }, win32), "16");
});

test("a bare Windows console stays at 16", () => {
  assert.equal(colourLevel({}, win32), "16");
});

test("themeFrom takes its level from colourLevel on this platform", () => {
  const env = { WT_SESSION: "s" };
  const level = colourLevel(env, process.platform);
  const theme = themeFrom(env);
  assert.equal(theme.colours, level);
  assert.equal(theme.accent, level === "16" ? "green" : level === "none" ? undefined : "#0f9e75");
  assert.equal(themeFrom({ NO_COLOR: "1", WT_SESSION: "s" }).accent, undefined);
});
