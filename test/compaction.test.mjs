import assert from "node:assert/strict";
import { test } from "node:test";
import { registerKiroCompaction } from "../server/compaction.mjs";
import contextPricing from "../server/context-pricing.json" with { type: "json" };

// Fixed inputs for host policy tests, independent of future price updates.
const pricing = [
  { thresholdTokens: 272_000, family: "gpt-5.6", rates: {
    "gpt-5.6-sol": { base: 4, long: 8 }, "gpt-5.6-terra": { base: 2, long: 4 }, "gpt-5.6-luna": { base: 1, long: 2 },
  } },
  { thresholdTokens: 272_000, rates: { "gpt-6-luna": { base: 1, long: 2 }, "gpt-6.2-astra": { base: 2, long: 4 } } },
  { thresholdTokens: 100_000, rates: { "claude-haiku-5.5": { base: 0.1, long: 0.5 } } },
  { thresholdTokens: 200_000, rates: { "grok-4.7": { base: 3, long: 6 } } },
  { thresholdTokens: 135_000, rates: { "example-7.3-lite": { base: 2, long: 3 } } },
];

const pool = "kiro-http";
const pin = "kiro-work-team02";
const model = (id, provider = pool, contextWindow = 1_000_000) =>
  Object.freeze({ id, provider, contextWindow, api: "kiro-cli-http" });

// The host merges runtime records over the project/global layers. Overrides
// replace just the runtime layer; a persisted entry must never be copied there.
function scope({ enabled = true, byModel = true, keepRecentTokens = 20_000, thresholdTokens,
  saved = {}, runtime } = {}) {
  return {
    policy: { enabled, keepRecentTokens, thresholdTokens }, byModel, saved, runtime, revision: 0,
    ownOverrideValue() { return this.runtime; },
    underlyingValue() { return this.saved; },
    effective() { return { ...this.saved, ...this.runtime }; },
  };
}

async function host(mode, models, { settings = scope(), pricing } = {}) {
  const handlers = new Map();
  const routes = new Map([[pool, {}], [pin, {}]]);
  const modelRegistry = { getProviderModels: (provider) => models.filter((row) => row.provider === provider) };
  let active;
  await registerKiroCompaction({ on: (event, handler) => handlers.set(event, handler) }, routes, {
    mode,
    pricing,
    load: () => ({
      findScopedSettings: () => active,
      compaction: { get: (s) => s.policy },
      thresholdsEnabled: { get: (s) => s.byModel },
      thresholds: {
        get: (s) => s.effective(),
        override(s, next) {
          s.runtime = next;
          s.revision++;
        },
      },
      matchModelCompactionThreshold: (record, row) => Object.keys(record).find((key) =>
        key.endsWith("*") && `${row.provider}/${row.id}`.startsWith(key.slice(0, -1))),
      resolveThresholdTokens: (window, policy) => policy.thresholdTokens ?? Math.floor(window * 0.85),
    }),
  });
  return {
    routes,
    emit(type, selected = models[0], target = settings) {
      active = target;
      handlers.get(type)({ type }, { modelRegistry, model: selected });
      return target.effective();
    },
  };
}

test("unset mode lowers the native trigger by default without blocking hosts that lack per-model settings", async (t) => {
  const previous = process.env.OMP_KIRO_COMPACTION;
  delete process.env.OMP_KIRO_COMPACTION;
  t.after(() => {
    if (previous !== undefined) process.env.OMP_KIRO_COMPACTION = previous;
  });
  const models = [];
  const expected = {};
  for (const { thresholdTokens, rates } of contextPricing) {
    for (const id of Object.keys(rates)) {
      for (const provider of [pool, pin]) {
        models.push(model(id, provider, thresholdTokens * 2));
        expected[`${provider}/${id}`] = `f${Math.floor(thresholdTokens * 9 / 10)}`;
      }
    }
  }
  const h = await host(undefined, models);
  assert.deepEqual(h.emit("session_start"), expected);

  const handlers = new Map();
  const pi = { on: (event, handler) => handlers.set(event, handler) };
  const routes = new Map([[pool, {}]]);
  await registerKiroCompaction(pi, routes, { load: () => ({}) });
  const missing = Object.assign(new Error("Host does not export compaction"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  await registerKiroCompaction(pi, routes, { load: async () => { throw missing; } });
  assert.equal(handlers.size, 0);
  const broken = new Error("Settings initialization failed");
  await assert.rejects(registerKiroCompaction(pi, routes, { load: async () => { throw broken; } }), broken);
});

test("auto installs exact fixed OMP triggers for known models on the pool and live HTTP pins only", async () => {
  const h = await host("auto", [
    model("gpt-5.6-sol"), model("gpt-5.6-terra"), model("gpt-5.6-luna"), model("gpt-6-luna"),
    model("gpt-6.2-astra"), model("gpt-6.2-astra", pin), model("claude-haiku-5.5", pin),
    model("grok-4.7", pool, 500_000), model("auto"), model("gpt-6.3-astra"), model("gpt-5.60"),
    model("claude-haiku-5.5-preview"), model("grok-4.7", "kiro-another-provider"),
    { ...model("gpt-6-luna", pin), api: "kiro-cli-acp" }, model("gpt-5.6-sol", pin, 128_000),
  ], { pricing });
  assert.deepEqual(h.emit("session_start"), {
    "kiro-http/gpt-5.6-sol": "f244800",
    "kiro-http/gpt-5.6-terra": "f244800",
    "kiro-http/gpt-5.6-luna": "f244800",
    "kiro-http/gpt-6-luna": "f244800",
    "kiro-http/gpt-6.2-astra": "f244800",
    "kiro-work-team02/gpt-6.2-astra": "f244800",
    "kiro-work-team02/claude-haiku-5.5": "f90000",
    "kiro-http/grok-4.7": "f180000",
  });
});

test("new tiers and exact catalog aliases work without enabling sibling models", async () => {
  const h = await host("auto", [
    model("gpt-5.6"), model("gpt-5-6-sol"), model("gpt-6.0-luna"), model("GPT-6-0-LUNA", pin),
    model("claude-haiku-5-5"), model("example-7.3-lite"), model("example-7-3-lite", pin),
    model("example-7.3-lite-preview"), model("example-7.3"), model("gpt-5.6-plus"),
  ], { pricing });
  assert.deepEqual(h.emit("session_start"), {
    "kiro-http/gpt-5.6": "f244800",
    "kiro-http/gpt-5-6-sol": "f244800",
    "kiro-http/gpt-6.0-luna": "f244800",
    "kiro-work-team02/GPT-6-0-LUNA": "f244800",
    "kiro-http/claude-haiku-5-5": "f90000",
    "kiro-http/example-7.3-lite": "f121500",
    "kiro-work-team02/example-7-3-lite": "f121500",
  });
});

test("custom limits only lower tier triggers and never delay an earlier native compaction", async () => {
  const rows = [model("gpt-6.2-astra"), model("claude-haiku-5.5"), model("grok-4.7"), model("auto")];
  const h = await host("120000", rows, { pricing });
  assert.deepEqual(h.emit("session_start"), {
    "kiro-http/gpt-6.2-astra": "f120000",
    "kiro-http/claude-haiku-5.5": "f90000",
    "kiro-http/grok-4.7": "f120000",
  });
  for (const settings of [scope({ enabled: false }), scope({ byModel: false }),
    scope({ thresholdTokens: 80_000 }), scope({ keepRecentTokens: 120_000 })]) {
    assert.deepEqual(h.emit("session_start", rows[0], settings), {});
    assert.equal(settings.runtime, undefined);
  }
});

test("model overrides retain their layer and precedence across route changes, concurrent sessions and shutdown", async () => {
  const saved = Object.freeze({ "kiro-http/gpt-*": "85%", "other/default": 150000 });
  const runtime = Object.freeze({ "kiro-http/grok-4.7": "f150000", "other/chat": null });
  const first = scope({ saved, runtime });
  const second = scope();
  const rows = [model("gpt-6-luna"), model("grok-4.7"), model("claude-haiku-5.5", pin)];
  const h = await host("auto", rows, { settings: first, pricing });
  h.emit("session_start");
  assert.deepEqual(first.runtime, { ...runtime, "kiro-work-team02/claude-haiku-5.5": "f90000" });
  h.emit("session_start", rows[0], second);
  assert.equal(second.runtime["kiro-http/gpt-6-luna"], "f244800");
  h.routes.delete(pin);
  h.emit("before_agent_start");
  assert.deepEqual(first.runtime, runtime);
  h.routes.set(pin, {});
  h.emit("before_agent_start", rows[2]);
  assert.equal(first.runtime["kiro-work-team02/claude-haiku-5.5"], "f90000");
  first.saved = { ...saved, "kiro-work-team02/*": "f70000" };
  first.revision++;
  h.emit("before_agent_start", rows[2]);
  assert.deepEqual(first.runtime, runtime);
  second.runtime["kiro-http/gpt-6-luna"] = "f50000";
  h.emit("session_shutdown", rows[0], second);
  assert.deepEqual(second.runtime, { "kiro-http/gpt-6-luna": "f50000" });
  assert.deepEqual(first.effective(), { ...first.saved, ...runtime });
});

test("disabling native compaction drops the temporary override without creating an empty runtime layer", async () => {
  const settings = scope();
  const h = await host("auto", [model("gpt-6-luna")], { settings, pricing });
  h.emit("session_start");
  assert.equal(settings.runtime["kiro-http/gpt-6-luna"], "f244800");
  settings.policy.enabled = false;
  settings.revision++;
  h.emit("before_agent_start");
  assert.equal(settings.runtime, undefined);
});

test("off needs no host API and malformed compaction caps fail before any changes", async () => {
  const load = () => assert.fail("must not load host settings");
  await registerKiroCompaction({}, new Map(), { mode: "off", load });
  for (const mode of ["", "on", "0", "-1", "31999", "90000.1", "9e4", "90000extra", "9007199254740992"])
    await assert.rejects(registerKiroCompaction({}, new Map(), { mode, load }), /OMP_KIRO_COMPACTION/);
  await assert.rejects(registerKiroCompaction({}, new Map(), { mode: "auto", load: () => ({}) }),
    /OMP_KIRO_COMPACTION requires OMP/);
});
