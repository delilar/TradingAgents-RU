// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { renderToString } from "ink";
import React from "react";
import { dataSourceLabel, publicMoexReady } from "../../dist/cli/interactive.js";
import { transcriptMarkdown } from "../../dist/cli/transcript-export.js";
import { emptyTranscript, reduceTranscript } from "../../dist/cli/transcript-state.js";
import { Welcome } from "../../dist/cli/Welcome.js";

const settings = { moex: { providers: { market: "moex-public" }, builtin: true } };
function renderHeader(status, extra = {}) {
  const mcp = { states: () => [{ name: "moex-public", status }] };
  const state = reduceTranscript(emptyTranscript, {
    type: "local.header",
    version: "test",
    model: "ChatGPT",
    keyed: false,
    dataLabel: dataSourceLabel(settings, mcp),
    publicMoexReady: publicMoexReady(settings, mcp),
    ...extra,
  });
  const block = state.done[0];
  return {
    block,
    text: renderToString(React.createElement(Welcome, { ...block, columns: 120 }), { columns: 120 }),
  };
}

test("ready public MOEX source survives transcript and renders its data label without a Tauric signup", () => {
  const { block, text } = renderHeader("ready");
  assert.equal(block.keyed, false, "public data must not masquerade as a Tauric credential");
  assert.equal(block.publicMoexReady, true);
  assert.match(text, /MOEX public data \+ Yahoo prices/);
  assert.doesNotMatch(text, /Yahoo prices only|Get the Tauric API|Add your key with \/login/);
  assert.match(transcriptMarkdown([block]), /MOEX public data/);
  assert.doesNotMatch(transcriptMarkdown([block]), /Yahoo prices only/);
});

test("failed, connecting and disabled public sources retain the original data-key signup", () => {
  for (const status of ["connecting", "error", "disabled", "closed"]) {
    const { block, text } = renderHeader(status);
    assert.equal(block.publicMoexReady, false);
    assert.match(text, /Yahoo prices only/);
    assert.match(text, /Get the Tauric API/);
    assert.match(text, /Add your key with \/login/);
  }
});

test("ready public MOEX keeps release news rather than substituting the signup advertisement", () => {
  const { text } = renderHeader("ready", { news: "A release is available" });
  assert.match(text, /A release is available/);
  assert.doesNotMatch(text, /Get the Tauric API/);
});

test("legacy transcript headers without extra source fields keep their original behavior", () => {
  const state = reduceTranscript(emptyTranscript, {
    type: "local.header",
    version: "test",
    model: "stub",
    keyed: false,
  });
  const text = renderToString(React.createElement(Welcome, { ...state.done[0], columns: 120 }), {
    columns: 120,
  });
  assert.match(text, /Yahoo prices only/);
  assert.match(text, /Get the Tauric API/);
});
