import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import {
  declarationSchema,
  declarationSignals,
} from "../../dist/integrations/osengine/declarative-strategy.js";
import { registeredProfile } from "../../dist/integrations/osengine/generated-profile.js";
import { loadGeneratedStrategy, runGeneration } from "../../dist/integrations/osengine/generation.js";
import { runPaperCommand } from "../../dist/integrations/osengine/paper.js";

test("actual configured declaration, including filters and ATR, is tested before generation", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-declaration-gate-"));
  try {
    const declaration = declarationSchema.parse({
      signal: "ema_cross",
      filters: ["volume", "adx_trend"],
      atr_stop: true,
      volume_multiplier: 1.5,
    });
    const result = await runGeneration(
      {},
      {
        hypothesis: "Completed EMA and two filters in historical research",
        model: "ema_cross",
        declaration,
        compile: false,
      },
      join(folder, "runs"),
    );
    assert.equal(result.logic.passed, true);
    assert.deepEqual(result.logic.tested_declaration, declaration);
    const prior = await readFile(join(dirname(result.source_file), "hypothesis.json"), "utf8");
    await runGeneration(
      {},
      {
        hypothesis: "Another hypothesis with unchanged executable declaration",
        model: "ema_cross",
        declaration,
        compile: false,
      },
      join(folder, "runs"),
    );
    assert.equal(await readFile(join(dirname(result.source_file), "hypothesis.json"), "utf8"), prior);
    assert.equal(
      (await readdir(dirname(result.source_file))).filter((name) => name.startsWith("hypothesis-")).length,
      2,
    );
    const analogues = await runGeneration(
      {},
      { hypothesis: "A deterministic MACD momentum strategy", model: "macd_momentum", compile: false },
      join(folder, "runs"),
    );
    assert.ok(analogues.analogues.includes("BreakMomentum"));
    const bars = Array.from({ length: 30 }, (_, i) => ({
      high: i + 102,
      low: i + 100,
      close: i + 101,
      volume: 100,
    }));
    assert.equal(declarationSignals(declaration, bars.slice(0, 29), 5, 15).at(-1), "warmup");
    assert.notEqual(declarationSignals(declaration, bars, 5, 15).at(-1), "warmup");
    assert.throws(
      () =>
        declarationSignals(
          declaration,
          bars.map((b) => ({ ...b, volume: NaN })),
          5,
          15,
        ),
      /requires volume/,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("compiled manifest points to verified canonical source rather than an arbitrary provenance path", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-source-path-"));
  try {
    const root = join(folder, "runs");
    const r = await runGeneration(
      {},
      { hypothesis: "A deterministic completed SMA predicate", model: "sma_cross", compile: false },
      root,
    );
    const source = await readFile(r.source_file);
    const manifest = {
      id: r.id,
      class_name: r.class_name,
      source_sha256: createHash("sha256").update(source).digest("hex"),
      model: "sma_cross",
      axes: ["fast SMA period", "slow SMA period"],
      source_file: r.source_file,
      status: "compiled",
      registered_file: null,
      execution: "HISTORICAL_ONLY",
    };
    const manifestPath = join(dirname(r.source_file), "manifest.json");
    await writeFile(manifestPath, JSON.stringify(manifest));
    assert.equal((await loadGeneratedStrategy(root, r.id)).source_file, r.source_file);
    const wrongPath = join(folder, "unrelated.cs");
    await writeFile(wrongPath, source);
    await writeFile(manifestPath, JSON.stringify({ ...manifest, source_file: wrongPath }));
    await assert.rejects(loadGeneratedStrategy(root, r.id), /Manifest source path/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("registered source and reviewed template identity are bound to the selected native engine", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-engine-binding-"));
  try {
    const root = join(folder, "runs");
    const r = await runGeneration(
      {},
      { hypothesis: "Reviewed historical EMA template", model: "ema_cross", compile: false },
      root,
    );
    const source = await readFile(r.source_file);
    const engine = async (name) => {
      const base = join(folder, name);
      const generated = join(base, "Custom", "Robots");
      const data = join(base, "Data");
      await mkdir(generated, { recursive: true });
      await mkdir(data);
      const binary = join(base, "OsEngine.dll");
      await writeFile(binary, "test-only binary anchor");
      const registered = join(generated, `${r.class_name}.cs`);
      await writeFile(registered, source);
      return {
        registered,
        env: {
          OSENGINE_BINARY_FILE: binary,
          OSENGINE_LOCAL_DATA_DIR: data,
          OSENGINE_GENERATED_DIR: generated,
        },
      };
    };
    const a = await engine("engine-a");
    const b = await engine("engine-b");
    const manifestPath = join(dirname(r.source_file), "manifest.json");
    const manifest = {
      id: r.id,
      class_name: r.class_name,
      source_sha256: createHash("sha256").update(source).digest("hex"),
      model: "ema_cross",
      axes: ["fast period", "slow period"],
      source_file: r.source_file,
      status: "registered",
      registered_file: a.registered,
      execution: "HISTORICAL_ONLY",
    };
    await writeFile(manifestPath, JSON.stringify(manifest));
    assert.equal((await registeredProfile(root, r.id, a.env)).model, "ema_cross");
    await assert.rejects(registeredProfile(root, r.id, b.env), /not the selected native engine/);
    await assert.rejects(registeredProfile(root, r.id, {}), /consistent isolated engine/);
    await assert.rejects(
      registeredProfile(root, r.id, { ...a.env, OSENGINE_LOCAL_DATA_DIR: b.env.OSENGINE_LOCAL_DATA_DIR }),
      /consistent isolated engine/,
    );
    await assert.rejects(
      registeredProfile(root, r.id, { ...a.env, OSENGINE_GENERATED_DIR: b.env.OSENGINE_GENERATED_DIR }),
      /directory differs/,
    );
    await writeFile(manifestPath, JSON.stringify({ ...manifest, axes: ["slow period", "fast period"] }));
    await assert.rejects(registeredProfile(root, r.id, a.env), /identity|axes/i);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(a.registered, "unreviewed change");
    await assert.rejects(registeredProfile(root, r.id, a.env), /registered|source/i);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("public feed cannot be impersonated; stale in-flight quote does not cross lifecycle epoch", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-paper-epoch-"));
  try {
    const root = join(folder, "runs"),
      run = (input, service) =>
        runPaperCommand({}, input, root, undefined, service, () => Date.parse("2025-01-09T10:20:00Z"));
    const cfg = {
      label: "TEST_ONLY",
      feed_mode: "public",
      ticker: "SBER",
      initial_cash: 1000,
      lot: 1,
      commission_percent: 0.1,
      slippage_bps: 10,
      max_position_value: 500,
      max_order_lots: 2,
      max_loss_fraction: 0.1,
      strategy: { kind: "TEST_ONLY_THRESHOLD", buy_below: 95, sell_above: 105 },
    };
    const { session } = await run({ operation: "create", configuration: cfg });
    await run({ operation: "start", session });
    const manual = {
      ticker: "SBER",
      id: "fake",
      time: "2025-01-09T10:00:00Z",
      price: 90,
      source: "MOEX_ISS_DELAYED",
    };
    await assert.rejects(run({ operation: "tick", session, tick: manual }), /only accepts/);
    await run({ operation: "order", session, order_id: "old-order", side: "buy", lots: 1 });
    let quote;
    let ready;
    const started = new Promise((r) => (ready = r));
    const poll = run(
      { operation: "poll", session, observations: 1, interval_ms: 1000 },
      {
        getQuote: () => {
          ready();
          return new Promise((r) => (quote = r));
        },
      },
    );
    await started;
    await run({ operation: "pause", session });
    await run({ operation: "resume", session });
    await run({ operation: "order", session, order_id: "new-order", side: "buy", lots: 1 });
    quote({ data: { price: 92, price_type: "last", updated_at: manual.time } });
    const discarded = await poll;
    assert.equal(discarded.shares, 0);
    assert.equal(discarded.last_time, null);
    assert.equal(discarded.orders.find((x) => x.id === "old-order").status, "cancelled");
    assert.equal(discarded.orders.find((x) => x.id === "new-order").status, "pending");
    assert.ok(
      discarded.journal.some(
        (j) =>
          j.kind === "order_cancelled" && j.event.id === "old-order" && j.event.reason === "operator_pause",
      ),
    );
    const source = {
      getQuote: async () => ({ data: { price: 92, price_type: "last", updated_at: manual.time } }),
    };
    assert.equal(
      (await run({ operation: "poll", session, observations: 1, interval_ms: 1000 }, source)).shares,
      1,
    );
    const duplicate = await run({ operation: "poll", session, observations: 1, interval_ms: 1000 }, source);
    assert.equal(duplicate.shares, 1);
    assert.ok(duplicate.journal.some((j) => j.kind === "public_poll" && j.event.outcome === "duplicate"));
    const replay = await run({ operation: "create", configuration: { ...cfg, feed_mode: "replay" } });
    await assert.rejects(
      run({ operation: "poll", session: replay.session, observations: 1, interval_ms: 1000 }, source),
      /cannot poll/,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("paper public polling respects sealed data boundary before calling source", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-paper-exposure-"));
  try {
    const root = join(folder, "runs"),
      run = (input, service) =>
        runPaperCommand({}, input, root, undefined, service, () => Date.parse("2025-01-09T10:20:00Z"));
    await recordDataExposure(root, {
      campaign: "sealed",
      actor: "operator",
      instrument: "SBER",
      from: "2025-01-09",
      to: "2025-01-09",
      purpose: "SEALED_FINAL",
      evidence: "test-only",
    });
    const cfg = {
      label: "TEST_ONLY",
      feed_mode: "public",
      ticker: "SBER",
      initial_cash: 1000,
      lot: 1,
      commission_percent: 0.1,
      slippage_bps: 10,
      max_position_value: 500,
      max_order_lots: 2,
      max_loss_fraction: 0.1,
      strategy: { kind: "TEST_ONLY_THRESHOLD", buy_below: 95, sell_above: 105 },
    };
    const { session } = await run({ operation: "create", configuration: cfg });
    await run({ operation: "start", session });
    let called = 0;
    await assert.rejects(
      run(
        { operation: "poll", session, observations: 1, interval_ms: 1000 },
        {
          getQuote: async () => {
            called++;
            throw Error("must not call");
          },
        },
      ),
      /Sealed final/,
    );
    assert.equal(called, 0);
    const state = await run({ operation: "status", session });
    assert.equal(state.regime, "paused");
    assert.equal(state.price, null);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
