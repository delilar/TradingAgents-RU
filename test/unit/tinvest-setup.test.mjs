import assert from "node:assert/strict";
import test from "node:test";
import { misuseOf, parse } from "../../dist/cli/args.js";
import { COMMANDS } from "../../dist/cli/commands.js";
import { BACK, FlowCancelledError } from "../../dist/cli/form/form-ui.js";
import { loginFlow } from "../../dist/cli/setup/setup-flows.js";
import { needsTinvestSetup } from "../../dist/cli/setup/tinvest-actions.js";
import { tinvestSetupFlow } from "../../dist/cli/setup/tinvest-flow.js";

const token = "test-local-only-token-123456789";
function fixture({ choices = ["connect"], fields = [token], existing, validate } = {}) {
  const log = { messages: [], saved: [], marks: [], fields: [], validations: [] };
  const ui = {
    pick: async () => choices.shift() ?? "public",
    field: async (step) => {
      log.fields.push(step);
      const value = fields.shift();
      return value === BACK ? BACK : { take: () => value ?? "" };
    },
  };
  const actions = {
    existing: async () => (existing ? { token: existing } : {}),
    validate: async (key) => {
      log.validations.push(key);
      await validate?.(key);
    },
    save: async (key) => {
      log.saved.push(key);
    },
    mark: async (status) => {
      log.marks.push(status);
    },
    say: (message) => log.messages.push(message),
  };
  return { ui, actions, log };
}
test("first data setup validates a hidden token before saving and marking connected", async () => {
  const f = fixture();
  assert.equal(await tinvestSetupFlow(f.ui, f.actions), "connected");
  assert.equal(f.log.fields[0].kind, "secret");
  assert.deepEqual(f.log.validations, [token]);
  assert.deepEqual(f.log.saved, [token]);
  assert.deepEqual(f.log.marks, ["connected"]);
  assert.ok(f.log.messages.every((line) => !line.includes(token)));
});
test("invalid backend credential is not saved and its value is masked even in an unsafe error", async () => {
  const f = fixture({
    choices: ["connect", "public"],
    validate: async (key) => {
      throw new Error(`Unauthorized ${key}`);
    },
  });
  assert.equal(await tinvestSetupFlow(f.ui, f.actions), "public");
  assert.deepEqual(f.log.saved, []);
  assert.deepEqual(f.log.marks, ["public"]);
  assert.ok(f.log.messages.every((line) => !line.includes(token)));
});
test("a valid existing token is checked without asking for it again or copying an environment secret to disk", async () => {
  const f = fixture({ existing: token });
  assert.equal(await tinvestSetupFlow(f.ui, f.actions), "connected");
  assert.deepEqual(f.log.fields, []);
  assert.deepEqual(f.log.saved, []);
  assert.deepEqual(f.log.validations, [token]);
});
test("expired existing credentials can be replaced, while choosing public does not delete them", async () => {
  const f = fixture({
    existing: "expired-test-key-1234567890123",
    choices: ["public"],
    validate: async () => {
      throw new Error("Expired");
    },
  });
  assert.equal(await tinvestSetupFlow(f.ui, f.actions), "public");
  assert.deepEqual(f.log.saved, []);
});
test("empty input is not stored, back returns to choices and cancellation is explicit", async () => {
  const f = fixture({ choices: ["connect", "connect", "public"], fields: ["", BACK] });
  assert.equal(await tinvestSetupFlow(f.ui, f.actions), "public");
  assert.deepEqual(f.log.saved, []);
  const stopped = fixture({ choices: [BACK] });
  await assert.rejects(tinvestSetupFlow(stopped.ui, stopped.actions), FlowCancelledError);
});

test("failed local persistence never marks a connection ready and cannot echo the token", async () => {
  const f = fixture({ choices: ["connect", "public"] });
  f.actions.save = async (key) => {
    throw new Error(`Write failed: ${key}`);
  };
  assert.equal(await tinvestSetupFlow(f.ui, f.actions), "public");
  assert.deepEqual(f.log.marks, ["public"]);
  assert.ok(f.log.messages.every((line) => !line.includes(token)));
});

test("data onboarding respects an explicit public choice and external connection workflows", () => {
  const settings = { moex: { providers: { tinvest: "t-invest", market: "moex-public" } } };
  assert.equal(needsTinvestSetup(settings), true);
  assert.equal(needsTinvestSetup({ ...settings, tinvestSetup: "public" }), false);
  assert.equal(needsTinvestSetup({ ...settings, moex: { providers: { market: "moex-public" } } }), false);
  assert.equal(
    needsTinvestSetup({ ...settings, mcpServers: { "t-invest": { command: "external" } } }),
    false,
  );
});

test("model login lists providers while /tinvest opens a separate form without a token argument", async () => {
  const called = [];
  const notes = [];
  const context = { setup: (kind) => called.push(kind), notice: (_level, text) => notes.push(text) };
  COMMANDS.find((command) => command.name === "login").run(context, "");
  const tinvest = COMMANDS.find((command) => command.name === "tinvest");
  tinvest.run(context, "");
  tinvest.run(context, token);
  assert.deepEqual(called, ["login", "tinvest"]);
  assert.equal(notes.length, 1);
  assert.ok(!notes[0].includes(token));
  await assert.rejects(
    loginFlow(
      {
        pick: async (step) => {
          assert.ok(step.options.some((option) => option.id === "chatgpt"));
          assert.ok(step.options.every((option) => option.id !== "t-invest"));
          return BACK;
        },
      },
      { signedIn: true, keyFrom: {}, connected: [] },
      {},
    ),
    FlowCancelledError,
  );
  const usageError = (argv) => {
    const {
      positionals: [command, ...rest],
      values,
    } = parse(argv);
    return misuseOf(command, rest, values);
  };
  assert.equal(usageError(["tinvest", "connect"]), undefined);
  assert.equal(usageError(["login", "t-invest"]), undefined);
  assert.match(usageError(["tinvest"]), /tinvest connect/);
});

test("separate T-Invest setup lets a user replace or reuse a saved token", async () => {
  const old = "old-test-local-token-123456789";
  const f = fixture({ existing: old });
  assert.equal(await tinvestSetupFlow(f.ui, f.actions, "manage"), "connected");
  assert.deepEqual(f.log.validations, [token]);
  assert.deepEqual(f.log.saved, [token]);
  const reuse = fixture({ existing: old, choices: ["reuse"] });
  assert.equal(await tinvestSetupFlow(reuse.ui, reuse.actions, "manage"), "connected");
  assert.deepEqual(reuse.log.validations, [old]);
  assert.deepEqual(reuse.log.saved, []);
});
