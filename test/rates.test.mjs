import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readCachedKiroModels, saveCachedKiroModels, saveKiroAuth } from "../server/auth.mjs";
import { providerModels, refreshManagedKiroCatalog } from "../server/catalog-refresh.mjs";
import { discoverHttpModels } from "../server/http.mjs";

const credential = { kind: "api-key", provider: "api-key", access_token: "ksk_fixture", region: "us-east-1" };

test("discovery does not interpret missing, malformed or non-credit rates as credit multipliers", async () => {
  const models = [
    { modelId: "missing" },
    { modelId: "unitless", rateMultiplier: 1 },
    { modelId: "other", rateUnit: "Token", rateMultiplier: 0 },
    { modelId: "negative", rateUnit: "Credit", rateMultiplier: -1 },
    { modelId: "string", rateUnit: "Credit", rateMultiplier: "1.5" },
    { modelId: "null", rateUnit: "Credit", rateMultiplier: null },
    { modelId: "overflow", rateUnit: "Credit", rateMultiplier: "overflow-number" },
  ];
  // A valid JSON number can overflow Number even though JSON.stringify(Infinity) emits null.
  const payload = JSON.stringify({ models }).replace('"overflow-number"', "1e400");
  const rows = await discoverHttpModels({
    authProvider: async () => credential,
    fetchImpl: async () => new Response(payload),
  });
  assert.deepEqual(rows, models.map(({ modelId }) => ({ id: modelId, name: modelId })));
  for (const model of providerModels(rows, "http")) {
    assert.equal(Object.hasOwn(model, "premiumMultiplier"), false);
    assert.equal(model.name, `Kiro · ${model.id}`);
  }
});

test("pooled and pinned OMP models keep the advertised rate as metadata and a visible label, not token pricing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-rates-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "accounts.sqlite3");
  const options = { authFile, credential, useEnv: false };
  await saveKiroAuth(credential, { authFile });
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    assert.match(request.headers["x-amz-target"], /\.ListAvailableModels$/);
    return Response.json({ models: [
      { modelId: "first", modelName: "First", rateUnit: "Credit", rateMultiplier: 1.25 },
      { modelId: "second", modelName: "Second", rateUnit: "Credit", rateMultiplier: 0 },
      { modelId: "unknown", modelName: "Unknown" },
    ] });
  });
  const { providers } = await refreshManagedKiroCatalog({ authFile });
  const cached = await readCachedKiroModels(options);
  assert.deepEqual(cached, [
    { id: "first", name: "First", premiumMultiplier: 1.25 },
    { id: "second", name: "Second", premiumMultiplier: 0 },
    { id: "unknown", name: "Unknown" },
  ]);
  for (const [provider, label] of [["kiro-http", undefined], ["kiro-default-key", "default"]]) {
    const { models } = providers.find((entry) => entry.provider === provider);
    assert.deepEqual(providerModels(cached, "http", label), models);
    const prefix = label ? `Kiro · ${label}` : "Kiro";
    assert.equal(models[0].premiumMultiplier, 1.25);
    assert.equal(models[0].name, `${prefix} · First · 1.25× credit rate`);
    assert.equal(models[1].premiumMultiplier, 0);
    assert.equal(models[1].name, `${prefix} · Second · 0× credit rate`);
    assert.equal(Object.hasOwn(models[2], "premiumMultiplier"), false);
    assert.equal(models[2].name, `${prefix} · Unknown`);
    assert.ok(Object.values(models[0].cost).every((value) => value === 0));
  }
  for (const fields of [{ premiumMultiplier: null }, { premiumMultiplier: -1 }, { premiumMultiplier: Infinity },
    { premiumMultiplier: "1" }, { rateUnit: "Credit", rateMultiplier: 1 }]) {
    await assert.rejects(saveCachedKiroModels([{ ...cached[2], ...fields }], options), /invalid or duplicate/);
  }
  assert.deepEqual(await readCachedKiroModels(options), cached);
});
