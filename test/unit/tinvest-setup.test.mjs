import assert from "node:assert/strict";
import test from "node:test";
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

test("T-Invest is a data connection in /login and never becomes an LLM provider", async () => {
  const f = fixture({ choices: ["public"] });
  let first = true;
  const ui = {
    ...f.ui,
    pick: async (step) => {
      if (first) {
        first = false;
        assert.ok(step.options.some((option) => option.id === "t-invest"));
        return "t-invest";
      }
      return f.ui.pick(step);
    },
  };
  const result = await loginFlow(ui, { signedIn: false, keyFrom: {}, connected: [] }, { tinvest: f.actions });
  assert.match(result.join(" "), /Перезапустите/);
  assert.deepEqual(f.log.marks, ["public"]);
});
