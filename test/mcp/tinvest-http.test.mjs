// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { BuiltinTinvestError, createBuiltinTinvestRest } from "../../dist/mcp/builtin/tinvest-http.js";

const TOKEN = "synthetic-http-test-token-never-a-real-credential";
const METHOD = "InstrumentsService/TradingSchedules";
const BODY = { exchange: "MOEX", from: "2026-12-04T09:00:00Z", to: "2026-12-11T09:00:00Z" };

// Emulate only the documented request/response events. No network or broker credentials are used.
function transport(steps) {
  const calls = [];
  const request = (options, callback) => {
    const req = new EventEmitter();
    const call = { options, req, body: undefined, closed: false };
    const step = steps[calls.length];
    assert.notEqual(step, undefined, "transport exceeded its expected attempt limit");
    calls.push(call);
    req.destroyed = false;
    const close = () => {
      if (call.closed) return;
      call.closed = true;
      options.signal?.removeEventListener("abort", abort);
      req.emit("close");
    };
    req.destroy = (error) => {
      if (req.destroyed) return req;
      req.destroyed = true;
      if (error) req.emit("error", error);
      close();
      return req;
    };
    const abort = () => req.destroy(options.signal.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    req.end = (body) => {
      call.body = body;
      queueMicrotask(() => {
        if (req.destroyed) return;
        if (step === "silent") return;
        if (step.error) {
          req.destroy(step.error);
          return;
        }
        const res = new EventEmitter();
        res.statusCode = step.status ?? 200;
        res.resume = close;
        callback(res);
        if (req.destroyed || call.closed) return;
        if (step.streamError) res.emit("error", new Error("stream reset"));
        else {
          res.emit("data", Buffer.from(step.raw ?? JSON.stringify(step.data ?? { exchanges: [] })));
          if (!req.destroyed) res.emit("end");
        }
        close();
      });
      return req;
    };
    return req;
  };
  return { request, calls };
}

function client(fake, extra = {}) {
  return createBuiltinTinvestRest(TOKEN, {
    request: fake.request,
    timeoutMs: 30,
    retryDelayMs: 1,
    ...extra,
  });
}

test("one stalled read is cancelled and retried with the same official request", {
  timeout: 2000,
}, async () => {
  const fake = transport(["silent", { data: { exchanges: [{ exchange: "MOEX", days: [] }] } }]);
  const result = await client(fake)(METHOD, BODY);
  assert.equal(result.exchanges[0].exchange, "MOEX");
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[0].req.destroyed, true);
  assert.ok(fake.calls.every((call) => call.closed));
  for (const call of fake.calls) {
    assert.equal(call.options.hostname, "invest-public-api.tbank.ru");
    assert.equal(call.options.rejectUnauthorized, true);
    assert.equal(call.options.headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(call.body), BODY);
  }
});

test("persistent timeout stops after two attempts and releases both requests", {
  timeout: 2000,
}, async () => {
  const fake = transport(["silent", "silent"]);
  await assert.rejects(client(fake)(METHOD, BODY), (error) => {
    assert.ok(error instanceof BuiltinTinvestError);
    assert.equal(error.kind, "unavailable");
    assert.match(error.message, /timed out/i);
    return true;
  });
  assert.equal(fake.calls.length, 2);
  assert.ok(fake.calls.every((call) => call.closed && call.req.destroyed));
});

test("connection reset and HTTP 503 recover through one bounded retry", async () => {
  for (const first of [{ error: new Error("ECONNRESET") }, { status: 503 }]) {
    const fake = transport([first, { data: { recovered: true } }]);
    assert.deepEqual(await client(fake)(METHOD, BODY), { recovered: true });
    assert.equal(fake.calls.length, 2);
    assert.ok(fake.calls.every((call) => call.closed));
  }
});

test("HTTP 408 and 429 are retried once", async () => {
  for (const status of [408, 429]) {
    const fake = transport([{ status }, { data: { recovered: true } }]);
    assert.deepEqual(await client(fake)(METHOD, BODY), { recovered: true });
    assert.equal(fake.calls.length, 2);
  }
});

test("HTTP authentication, scope and invalid argument failures are never retried", async () => {
  for (const status of [401, 403, 400]) {
    const fake = transport([{ status }]);
    await assert.rejects(client(fake)(METHOD, BODY), (error) => {
      assert.ok(error instanceof BuiltinTinvestError);
      assert.equal(error.status, status);
      assert.equal(error.kind, status === 400 ? "invalid" : "rejected");
      return true;
    });
    assert.equal(fake.calls.length, 1);
  }
});

test("malformed JSON and response-stream interruption can recover once", async () => {
  for (const first of [{ raw: "<upstream temporarily unavailable>" }, { streamError: true }]) {
    const fake = transport([first, { data: { recovered: true } }]);
    assert.deepEqual(await client(fake)(METHOD, BODY), { recovered: true });
    assert.equal(fake.calls.length, 2);
  }
});

test("oversized response is rejected without a retry", async () => {
  const fake = transport([{ raw: "x".repeat(8 * 1024 * 1024 + 1) }]);
  await assert.rejects(client(fake)(METHOD, BODY), /size limit/i);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].req.destroyed, true);
});

test("oversized request is rejected before opening a connection", async () => {
  const fake = transport([]);
  await assert.rejects(client(fake)(METHOD, { query: "x".repeat(256 * 1024) }), /size limit/i);
  assert.equal(fake.calls.length, 0);
});

test("aborting an in-flight call cancels the request without retrying", { timeout: 2000 }, async () => {
  const fake = transport(["silent"]);
  const controller = new AbortController();
  const reason = new Error("user cancelled fixture request");
  const pending = client(fake, { timeoutMs: 1000 })(METHOD, BODY, controller.signal);
  queueMicrotask(() => controller.abort(reason));
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].req.destroyed, true);
  assert.equal(fake.calls[0].closed, true);
});

test("aborting retry backoff returns promptly without opening attempt two", { timeout: 2000 }, async () => {
  const fake = transport([{ status: 503 }]);
  const controller = new AbortController();
  const reason = new Error("user cancelled fixture backoff");
  const started = performance.now();
  const pending = client(fake, { retryDelayMs: 1000 })(METHOD, BODY, controller.signal);
  const timer = setTimeout(() => controller.abort(reason), 20);
  try {
    await assert.rejects(
      pending,
      (error) => error === reason || (error.name === "AbortError" && error.cause === reason),
    );
  } finally {
    clearTimeout(timer);
  }
  assert.equal(fake.calls.length, 1);
  assert.ok(performance.now() - started < 500, "abort waited for the backoff timer");
});

test("a pre-aborted call never opens a connection", async () => {
  const fake = transport([]);
  const controller = new AbortController();
  const reason = new Error("already cancelled");
  controller.abort(reason);
  await assert.rejects(client(fake)(METHOD, BODY, controller.signal), (error) => error === reason);
  assert.equal(fake.calls.length, 0);
});

test("transport failure text never repeats the supplied credential", async () => {
  const fake = transport([
    { error: new Error(`ECONNRESET Authorization: Bearer ${TOKEN}`) },
    { error: new Error(`ECONNRESET Authorization: Bearer ${TOKEN}`) },
  ]);
  await assert.rejects(client(fake)(METHOD, BODY), (error) => {
    assert.equal(error.message.includes(TOKEN), false);
    assert.match(error.message, /\*\*\*/);
    return true;
  });
  assert.equal(fake.calls.length, 2);
});
