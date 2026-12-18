import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import {
  readAuthSnapshot, readCachedKiroModels, saveCachedKiroModels, saveKiroAuth, saveProfileCatalog,
} from "../server/auth.mjs";
import { kiroCatalogAccountId } from "../server/model-catalog.mjs";
import { crc32 } from "../server/eventstream.mjs";

// Supply the host event stream and schema projection. Catalog loading, HTTP request
// construction, auth, and response decoding run through the real extension.
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, nextResolve) {
    if (specifier === "@oh-my-pi/pi-ai") return {
      url: "data:text/javascript," + encodeURIComponent(\`
        export function toolWireSchema({ parameters }) { return parameters.toJsonSchema?.() ?? parameters; }
        export class AssistantMessageEventStream {
          events = [];
          completion = Promise.withResolvers();
          push(event) { this.events.push(event); }
          end() { this.completion.resolve(this.events.at(-1)); }
          result() { return this.completion.promise; }
        }
      \`),
      shortCircuit: true,
    };
    return nextResolve(specifier, context);
  }
`)}`, import.meta.url);
const { default: kiroExtension } = await import("../index.js");

const auth = {
  kind: "social",
  provider: "google",
  access_token: "catalog-access-secret",
  refresh_token: "catalog-refresh-secret",
  expires_at: "2000-01-01T00:00:00Z",
};
const currentAuth = { ...auth, expires_at: "2999-01-01T00:00:00Z" };
const profile = {
  arn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/catalog-fixture",
  name: "Original",
};
const pin = "kiro-default-catalogfixture";
const models = [
  { id: "vendor.Exact-ID:2026/v2", name: "Exact model · name", contextWindow: 234567, maxTokens: 12345 },
  { id: "second", name: "Second" },
];

async function fixture(t, { credential = auth, discovery = "manual", profiles = [profile] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "kiro-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authFile = join(root, "accounts.sqlite3");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_TRANSPORT", undefined);
  setEnv(t, "OMP_KIRO_DISCOVERY", discovery);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  await saveKiroAuth(credential, { authFile });
  if (credential.kind === "api-key") return { authFile, credential };
  if (profiles) assert.ok(await saveProfileCatalog(profiles, { authFile, credential }));
  // A pin carries its own ARN even when the saved login has no selection.
  return { authFile, profileArn: profile.arn, credential: { ...credential, profile_arn: profile.arn } };
}

function noNetwork(t) {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    throw new Error("Catalog startup must not contact the network");
  });
  t.after(() => assert.equal(calls, 0));
}

function setEnv(t, name, value) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

test("offline cache preserves exact rows without refreshing an expired login or copying secrets", async (t) => {
  noNetwork(t);
  const f = await fixture(t);
  await saveCachedKiroModels(models, f);
  const before = await readAuthSnapshot(f);
  const modified = (await stat(f.authFile)).mtimeMs;
  assert.deepEqual(await readCachedKiroModels(f), models);
  assert.equal(await readAuthSnapshot(f), before);
  assert.equal((await stat(f.authFile)).mtimeMs, modified);
  const db = new DatabaseSync(f.authFile, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM credentials WHERE account = ? AND id = ?")
      .get("default", `models:${profile.arn}`);
    assert.doesNotMatch(row.value, /catalog-access-secret|catalog-refresh-secret|arn:aws/);
  } finally {
    db.close();
  }
});

test("managed models retain native schemas without synthesizing absent controls", async (t) => {
  const f = await fixture(t);
  const schema = {
    type: "object",
    properties: {
      reasoning: { properties: { effort: { type: "string", enum: ["low", "high", "default"], default: "default" } } },
    },
    additionalProperties: false,
  };
  const rows = [
    { ...models[0], additionalModelRequestFieldsSchema: schema },
    { ...models[1], additionalModelRequestFieldsSchema: null },
  ];
  await saveCachedKiroModels(rows, f);
  assert.deepEqual(await readCachedKiroModels(f), [rows[0], models[1]]);
  for (const malformed of [[], "{}", false, { properties: [] }, {
    properties: { output_config: { properties: { effort: { enum: ["high", 1] } } } },
  }]) {
    await assert.rejects(saveCachedKiroModels([
      { ...models[0], additionalModelRequestFieldsSchema: malformed },
    ], f), /malformed.*schema/);
  }
  assert.deepEqual(await readCachedKiroModels(f), [rows[0], models[1]]);
});

test("renewal preserves profile caches, but stale discovery and changed identities cannot reuse them", async (t) => {
  const f = await fixture(t);
  await saveCachedKiroModels(models, f);
  const renewed = { ...auth, access_token: "new-access", refresh_token: "new-refresh" };
  await saveKiroAuth(renewed, f);
  assert.deepEqual(await readCachedKiroModels(f), models);
  await assert.rejects(saveCachedKiroModels([], f), { code: "credential_changed" });
  assert.deepEqual(await readCachedKiroModels(f), models);
  for (const changed of [
    { ...auth, provider: "github" },
    { ...auth, region: "eu-central-1" },
    { ...auth, kind: "oidc", provider: "builder-id", region: "us-east-1", client_id: "other-client" },
  ]) {
    await saveKiroAuth(changed, f);
    assert.equal(await readCachedKiroModels(f), undefined);
  }
});

test("OAuth caches require a listed profile, not an access token, refresh token or saved selection", async (t) => {
  noNetwork(t);
  const f = await fixture(t, { credential: { ...auth, profile_arn: profile.arn }, profiles: null });
  assert.throws(() => kiroCatalogAccountId(auth), /no managed profile binding/);
  assert.throws(() => kiroCatalogAccountId({ ...auth, refresh_token: undefined }), /no managed profile binding/);
  await assert.rejects(saveCachedKiroModels(models, f), { code: "credential_changed" });
  const h = registrationHost();
  await kiroExtension(h.pi);
  assert.deepEqual([...h.providers.keys()], ["kiro-http"]);
  assert.deepEqual(h.providers.get("kiro-http").models, []);
  assert.ok(await saveProfileCatalog([profile], f));
  await saveCachedKiroModels(models, f);
  assert.equal(await readCachedKiroModels({ authFile: f.authFile }), undefined);
  assert.ok(await saveProfileCatalog([{ ...profile, arn: `${profile.arn}-other` }], f));
  assert.equal(await readCachedKiroModels(f), undefined);
  await assert.rejects(saveCachedKiroModels(models, f), { code: "credential_changed" });
});

test("replacing one login clears its cached profiles without disturbing another account in the same store", async (t) => {
  noNetwork(t);
  const f = await fixture(t);
  const other = { ...f, account: "work" };
  await saveKiroAuth(auth, other);
  assert.ok(await saveProfileCatalog([profile], { ...other, credential: auth }));
  await saveCachedKiroModels([models[0]], f);
  await saveCachedKiroModels([models[1]], other);
  assert.deepEqual(await readCachedKiroModels(f), [models[0]]);
  assert.deepEqual(await readCachedKiroModels(other), [models[1]]);
  await saveKiroAuth(currentAuth, { ...f, replacesLogin: true, profiles: [profile] });
  assert.equal(await readCachedKiroModels(f), undefined);
  assert.deepEqual(await readCachedKiroModels(other), [models[1]]);
  const h = registrationHost();
  await kiroExtension(h.pi);
  assert.deepEqual(h.providers.get(pin).models, []);
  for (const provider of ["kiro-http", "kiro-work-catalogfixture"])
    assert.deepEqual(h.providers.get(provider).models.map(({ id }) => id), [models[1].id]);
});

test("missing and corrupt cache rows are misses; invalid writes do not overwrite an empty catalog", async (t) => {
  const f = await fixture(t);
  assert.equal(await readCachedKiroModels(f), undefined);
  await saveCachedKiroModels([], f);
  for (const invalid of [
    null, [{ id: "", name: "Missing ID" }], [{ id: "one", name: " " }],
    [{ id: "one", name: "One", contextWindow: 0 }], [{ id: "one", name: "One", maxTokens: 1.5 }],
    [{ ...models[0], additionalModelRequestFieldsSchema: {
      properties: { max_tokens: { minimum: 20000, maximum: 64000 } },
    } }],
    [models[0], models[0]], [{ ...models[0], token: "secret" }],
    [{ ...models[0], name: "x".repeat(4 * 1024 * 1024) }],
  ]) await assert.rejects(saveCachedKiroModels(invalid, f), /model catalog/);
  assert.deepEqual(await readCachedKiroModels(f), []);
  const valid = { version: 1, accountId: kiroCatalogAccountId(f.credential), models };
  const db = new DatabaseSync(f.authFile);
  try {
    const update = db.prepare("UPDATE credentials SET value = ? WHERE account = ? AND id = ?");
    for (const value of [
      "not JSON", "\ufffd", JSON.stringify({ ...valid, version: 2 }),
      JSON.stringify({ ...valid, accountId: undefined }),
      JSON.stringify({ ...valid, models: [{ ...models[0], token: "secret" }] }),
      " ".repeat(4 * 1024 * 1024) + JSON.stringify(valid),
    ]) {
      update.run(value, "default", `models:${profile.arn}`);
      assert.equal(await readCachedKiroModels(f), undefined);
    }
  } finally {
    db.close();
  }
});

function registrationHost() {
  const providers = new Map();
  return {
    providers,
    pi: { zod: z, on() {}, registerCommand() {}, registerTool() {},
      registerProvider: (id, config) => providers.set(id, config),
      unregisterProvider: (id) => providers.delete(id) },
  };
}

function profileCommandHost() {
  const h = registrationHost();
  h.commands = new Map();
  h.messages = [];
  h.selected = [];
  const catalogs = new Map();
  h.ctx = {
    model: cachedModel,
    isIdle: () => true,
    modelRegistry: {
      async refreshProvider(provider) {
        const config = h.providers.get(provider);
        catalogs.set(provider, config.fetchDynamicModels ? await config.fetchDynamicModels() : config.models);
      },
      find: (provider, id) => {
        const model = catalogs.get(provider)?.find((model) => model.id === id);
        return model ? { ...model, provider, api: "kiro-cli-http" } : undefined;
      },
    },
  };
  h.pi.registerCommand = (name, command) => h.commands.set(name, command);
  h.pi.sendMessage = (message) => h.messages.push(message);
  h.pi.setModel = async (model) => {
    h.selected.push(model);
    h.ctx.model = model;
    return true;
  };
  return h;
}

test("manual discovery publishes the sole OAuth profile and the HTTP pool offline, even for an empty cache", async (t) => {
  noNetwork(t);
  const f = await fixture(t);
  await saveCachedKiroModels(models, f);
  const h = registrationHost();
  await kiroExtension(h.pi);
  assert.deepEqual(new Set(h.providers.keys()), new Set(["kiro-http", pin]));
  for (const [provider, label] of [["kiro-http", "Kiro"], [pin, "Kiro · default · Original"]]) {
    const config = h.providers.get(provider);
    assert.deepEqual(config.models.map(({ id, name, contextWindow, maxTokens }) => ({ id, name, contextWindow, maxTokens })), [
      { ...models[0], name: `${label} · ${models[0].name}` },
      { ...models[1], name: `${label} · ${models[1].name}`, contextWindow: 128000, maxTokens: 16000 },
    ]);
    assert.equal(Object.hasOwn(config, "fetchDynamicModels"), false);
    assert.equal(typeof config.streamSimple, "function");
  }
  await saveCachedKiroModels([], f);
  const empty = registrationHost();
  await kiroExtension(empty.pi);
  for (const provider of ["kiro-http", pin]) {
    assert.deepEqual(empty.providers.get(provider).models, []);
    assert.equal(Object.hasOwn(empty.providers.get(provider), "fetchDynamicModels"), false);
  }
});

test("the retired file option rejects before registration; automatic discovery exposes both lazy providers", async (t) => {
  noNetwork(t);
  const f = await fixture(t, { discovery: "automatic" });
  process.env.OMP_KIRO_MODEL_CATALOG_FILE = join(dirname(f.authFile), "models.json");
  const h = registrationHost();
  await assert.rejects(kiroExtension(h.pi), /Unset OMP_KIRO_MODEL_CATALOG_FILE.*OMP_KIRO_DISCOVERY=manual/);
  assert.equal(h.providers.size, 0);
  delete process.env.OMP_KIRO_MODEL_CATALOG_FILE;
  await kiroExtension(h.pi);
  assert.deepEqual(new Set(h.providers.keys()), new Set(["kiro-http", pin]));
  for (const config of h.providers.values()) {
    assert.equal(Object.hasOwn(config, "models"), false);
    assert.equal(typeof config.fetchDynamicModels, "function");
  }
});


function frame(event, payload) {
  const headers = Buffer.concat([
    [":message-type", "event"], [":event-type", event],
  ].map(([name, value]) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(Buffer.byteLength(value));
    return Buffer.concat([Buffer.from([name.length]), Buffer.from(name), Buffer.from([7]), size, Buffer.from(value)]);
  }));
  const body = Buffer.from(JSON.stringify(payload));
  const bytes = Buffer.alloc(16 + headers.length + body.length);
  bytes.writeUInt32BE(bytes.length, 0);
  bytes.writeUInt32BE(headers.length, 4);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, 8)), 8);
  headers.copy(bytes, 12);
  body.copy(bytes, 12 + headers.length);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
  return bytes;
}

const answer = (content) => frame("assistantResponseEvent", { content });
const reasoningEvent = (data) => frame("reasoningContentEvent", data);

function textResponse() {
  return new Response(answer("Kiro answer"));
}

const turnContext = { messages: [{ role: "user", content: "Say hello" }] };
const cachedModel = { id: "cached", provider: "kiro-http", api: "kiro-cli-http", reasoning: true };
const cachedSchema = {
  properties: { reasoning: { properties: { effort: { enum: ["low", "high", "none"] } } } },
};

test("host cache hits recover native effort schemas in each new extension instance", async (t) => {
  await fixture(t, { credential: currentAuth, discovery: "automatic" });
  let discoveries = 0;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management.")) {
      discoveries++;
      return Response.json({ models: [
        { modelId: "cached", additionalModelRequestFieldsSchema: cachedSchema },
        { modelId: "plain" },
      ] });
    }
    requests.push(JSON.parse(init.body));
    return textResponse();
  });
  for (let instance = 1; instance <= 2; instance++) {
    const h = registrationHost();
    await kiroExtension(h.pi);
    const config = h.providers.get("kiro-http");
    assert.equal(discoveries, instance - 1, "registration stays lazy");
    // OMP restored its own model cache, so fetchDynamicModels is never invoked.
    for (const options of [{ reasoning: "high" }, { forceReasoningOff: true }]) {
      const result = await config.streamSimple(cachedModel, turnContext, options).result();
      assert.equal(result.type, "done");
      assert.deepEqual(result.message.content, [{ type: "text", text: "Kiro answer" }]);
    }
    const plain = await config.streamSimple({ ...cachedModel, id: "plain", reasoning: false }, turnContext).result();
    assert.equal(plain.type, "done");
    assert.equal(discoveries, instance, "one catalog load also covers models without schemas");
  }
  assert.deepEqual(requests.map((request) => request.additionalModelRequestFields), [
    { reasoning: { effort: "high" } }, { reasoning: { effort: "none" } }, undefined,
    { reasoning: { effort: "high" } }, { reasoning: { effort: "none" } }, undefined,
  ]);
  for (const request of requests) {
    assert.equal(request.conversationState.currentMessage.userInputMessage.content, "Say hello");
    assert.deepEqual(request.conversationState.history, []);
  }
});

test("manual effort generation uses its native schema without live model discovery", async (t) => {
  const f = await fixture(t, { credential: currentAuth });
  await saveCachedKiroModels([
    { id: "cached", name: "Cached", additionalModelRequestFieldsSchema: cachedSchema },
  ], f);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "runtime.us-east-1.kiro.dev");
    requests.push(JSON.parse(init.body).additionalModelRequestFields);
    return textResponse();
  });
  const h = registrationHost();
  await kiroExtension(h.pi);
  for (const provider of [pin, "kiro-http"]) {
    const model = { ...cachedModel, provider };
    const result = await h.providers.get(provider).streamSimple(model, turnContext, { reasoning: "low" }).result();
    assert.equal(result.type, "done");
    assert.deepEqual(result.message.content, [{ type: "text", text: "Kiro answer" }]);
  }
  assert.deepEqual(requests, [{ reasoning: { effort: "low" } }, { reasoning: { effort: "low" } }]);
});

test("failed cache hydration rejects the turn before generation and can be retried", async (t) => {
  await fixture(t, { credential: currentAuth, discovery: "automatic" });
  let discoveries = 0;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management.")) {
      if (++discoveries === 1) return new Response(null, { status: 403 });
      return Response.json({ models: [{ modelId: "cached", additionalModelRequestFieldsSchema: cachedSchema }] });
    }
    requests.push(JSON.parse(init.body).additionalModelRequestFields);
    return textResponse();
  });
  const h = registrationHost();
  await kiroExtension(h.pi);
  const config = h.providers.get("kiro-http");
  const failure = await config.streamSimple(cachedModel, turnContext, { reasoning: "high" }).result();
  assert.equal(failure.type, "error");
  assert.match(failure.error.errorMessage, /model catalog failed \(HTTP 403\)/);
  assert.deepEqual(requests, []);
  const recovered = await config.streamSimple(cachedModel, turnContext, { reasoning: "high" }).result();
  assert.equal(recovered.type, "done");
  assert.deepEqual(requests, [{ reasoning: { effort: "high" } }]);
  assert.equal(discoveries, 2);
});

test("cancelling one concurrent cache-hit turn leaves the shared schema load usable", async (t) => {
  await fixture(t, { credential: currentAuth, discovery: "automatic" });
  const discovery = Promise.withResolvers();
  const started = Promise.withResolvers();
  let discoveries = 0;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management.")) {
      discoveries++;
      started.resolve();
      return discovery.promise;
    }
    requests.push(JSON.parse(init.body).additionalModelRequestFields);
    return textResponse();
  });
  const h = registrationHost();
  await kiroExtension(h.pi);
  const config = h.providers.get("kiro-http");
  const controller = new AbortController();
  const cancelled = config.streamSimple(cachedModel, turnContext, {
    reasoning: "high", signal: controller.signal,
  });
  const continuing = config.streamSimple(cachedModel, turnContext, { reasoning: "low" });
  await started.promise;
  controller.abort();
  const aborted = await cancelled.result();
  assert.equal(aborted.type, "error");
  assert.equal(aborted.error.stopReason, "aborted");
  assert.deepEqual(requests, []);
  discovery.resolve(Response.json({
    models: [{ modelId: "cached", additionalModelRequestFieldsSchema: cachedSchema }],
  }));
  const completed = await continuing.result();
  assert.equal(completed.type, "done");
  assert.deepEqual(completed.message.content, [{ type: "text", text: "Kiro answer" }]);
  assert.deepEqual(requests, [{ reasoning: { effort: "low" } }]);
  assert.equal(discoveries, 1);
});

test("OMP Auto/off uses the native minimum for mandatory reasoning, not the model default", async (t) => {
  await fixture(t, { credential: currentAuth, discovery: "automatic" });
  let schema;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management."))
      return Response.json({ models: [{ modelId: "cached", additionalModelRequestFieldsSchema: schema }] });
    requests.push(JSON.parse(init.body).additionalModelRequestFields);
    return textResponse();
  });
  for (const [path, levels, minimum] of [
    ["output_config", ["max", "high", "low", "medium", "xhigh"], "low"],
    ["reasoning", ["max", "high", "medium"], "medium"],
  ]) {
    schema = { properties: {
      [path]: { properties: { effort: { enum: levels, default: "high" } } },
      thinking: { properties: { type: { enum: ["adaptive"] } } },
    } };
    const h = registrationHost();
    await kiroExtension(h.pi);
    const config = h.providers.get("kiro-http");
    const start = requests.length;
    // No dynamic discovery callback: the request schema must also be hydrated
    // when the host supplies a cached model with missing thinking metadata.
    for (const options of [
      {},
      { disableReasoning: true },
      { reasoning: "high", forceReasoningOff: true },
      { reasoning: "high", disableReasoning: true, forceReasoningOff: true },
      { reasoning: "high" },
    ]) {
      const before = structuredClone(options);
      const result = await config.streamSimple(cachedModel, turnContext, options).result();
      assert.equal(result.type, "done");
      assert.deepEqual(result.message.content, [{ type: "text", text: "Kiro answer" }]);
      assert.deepEqual(options, before);
    }
    assert.deepEqual(requests.slice(start), [
      { [path]: { effort: minimum } },
      { [path]: { effort: minimum } },
      { [path]: { effort: minimum } },
      { [path]: { effort: minimum } },
      { [path]: { effort: "high" } },
    ]);
    const count = requests.length;
    const unsupported = await config.streamSimple(cachedModel, turnContext, { reasoning: "minimal" }).result();
    assert.equal(unsupported.type, "error");
    assert.match(unsupported.error.errorMessage, /does not advertise requested effort: minimal/);
    assert.equal(requests.length, count, "unsupported positive effort must not generate");
  }
});

test("OMP off uses the selected profile's native control even for omitted effort or a stale host model", async (t) => {
  await fixture(t, { credential: currentAuth, discovery: "automatic" });
  let schema;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management."))
      return Response.json({ models: [{ modelId: "cached", additionalModelRequestFieldsSchema: schema }] });
    requests.push(JSON.parse(init.body).additionalModelRequestFields);
    return textResponse();
  });
  for (const [native, off] of [
    [{ properties: {
      output_config: { properties: { effort: { enum: ["low", "high"] } } },
      thinking: { properties: { type: { enum: ["adaptive", "disabled"] } } },
    } }, { thinking: { type: "disabled" } }],
    [cachedSchema, { reasoning: { effort: "none" } }],
  ]) {
    schema = native;
    const h = registrationHost();
    await kiroExtension(h.pi);
    const config = h.providers.get("kiro-http");
    const start = requests.length;
    for (const options of [
      { reasoning: "high", disableReasoning: true },
      { reasoning: "high", forceReasoningOff: true },
      {},
    ]) {
      const result = await config.streamSimple(cachedModel, turnContext, options).result();
      assert.equal(result.type, "done");
      assert.deepEqual(result.message.content, [{ type: "text", text: "Kiro answer" }]);
    }
    const stale = await config.streamSimple({ ...cachedModel, reasoning: false }, turnContext, {
      reasoning: "high", disableReasoning: true,
    }).result();
    assert.equal(stale.type, "done");
    assert.deepEqual(requests.slice(start), [off, off, off, off]);
  }
});

test("the selected Kiro profile bounds output, controls display and receives OMP wire tool schemas", async (t) => {
  const f = await fixture(t, { credential: currentAuth });
  const schema = { properties: {
    ...reasoningSchema.properties,
    thinking: { properties: { type: { enum: ["adaptive", "disabled"] }, display: { enum: ["summarized", "omitted"] } } },
    max_tokens: { type: "integer", minimum: 1024, maximum: 8192 },
  } };
  await saveCachedKiroModels([
    { id: "cached", name: "Cached", maxTokens: 4096, contextWindow: 20000, additionalModelRequestFieldsSchema: schema },
    { id: "other", name: "Other", maxTokens: 99000, additionalModelRequestFieldsSchema: schema },
  ], f);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(Buffer.concat([answer("Done"), frame("contextUsageEvent", { contextUsagePercentage: 10 })]), {
      headers: { "x-amzn-requestid": "request-1" },
    });
  });
  const h = registrationHost();
  await kiroExtension(h.pi);
  const config = h.providers.get("kiro-http");
  assert.deepEqual(config.models.map(({ maxTokens }) => maxTokens), [4096, 8192]);
  assert.equal(config.models[0].thinking.mode, "anthropic-adaptive");
  assert.equal(config.models[0].thinking.supportsDisplay, true);
  const parameters = Object.assign(() => assert.fail("should not execute the schema"), {
    toJsonSchema: () => readTool.parameters,
  });
  const context = { ...turnContext, tools: [{ ...readTool, parameters }] };
  const result = await config.streamSimple({ ...cachedModel, contextWindow: 50000, maxTokens: 9000 }, context, {
    reasoning: "high", maxTokens: 7000, hideThinkingSummary: true,
  }).result();
  assert.equal(result.type, "done");
  assert.equal(result.message.responseId, "request-1");
  assert.equal(result.message.usage.contextTokens, 2000);
  assert.equal(result.message.usage.tokensMissing, true);
  assert.deepEqual(requests[0].additionalModelRequestFields, {
    output_config: { effort: "high" }, thinking: { type: "adaptive", display: "omitted" }, max_tokens: 4096,
  });
  const { tools } = requests[0].conversationState.currentMessage.userInputMessage.userInputMessageContext;
  assert.deepEqual(tools[0].toolSpecification.inputSchema.json, readTool.parameters);
  assert.equal(context.tools[0].parameters, parameters);
});

test("manual profile selection registers the new pin; only explicit model refresh fills its cache", async (t) => {
  const f = await fixture(t, { credential: currentAuth });
  await saveCachedKiroModels([
    { id: "cached", name: "Cached", additionalModelRequestFieldsSchema: cachedSchema },
  ], f);
  const nextArn = `${profile.arn}-next`;
  const nextPin = "kiro-default-catalogfixturenext";
  const nextSchema = {
    properties: { output_config: { properties: { effort: { enum: ["high", "none"] } } } },
  };
  const discoveries = [];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.headers["x-amz-target"]?.endsWith(".ListAvailableProfiles"))
      return Response.json({ profiles: [
        { arn: profile.arn, profileName: profile.name },
        { arn: nextArn, profileName: "Next Profile" },
      ] });
    if (init.headers["x-amz-target"]?.endsWith(".ListAvailableModels")) {
      const { profileArn } = JSON.parse(init.body);
      discoveries.push(profileArn);
      return Response.json({ models: [
        { modelId: "cached", additionalModelRequestFieldsSchema: profileArn === nextArn ? nextSchema : cachedSchema },
        { modelId: profileArn === nextArn ? "next-only" : "original-only" },
      ] });
    }
    // Usage stays unknown, which still leaves both profiles eligible.
    if (new URL(url).hostname.startsWith("management.")) return new Response(null, { status: 503 });
    requests.push(JSON.parse(init.body).additionalModelRequestFields);
    return textResponse();
  });
  let draw = 0;
  t.mock.method(Math, "random", () => draw);
  const h = profileCommandHost();
  await kiroExtension(h.pi);
  const originalConfig = h.providers.get("kiro-http");
  const before = await originalConfig.streamSimple(cachedModel, turnContext, { reasoning: "high" }).result();
  assert.equal(before.type, "done");
  await h.commands.get("kiro-profile").handler("Next Profile", h.ctx);
  assert.match(h.messages.at(-1).content, /Kiro profile selected/);
  assert.match(h.messages.at(-1).content, /Selection is persisted for this account/);
  assert.match(h.messages.at(-1).content, /kiro-http uses every listed profile/);
  assert.equal(JSON.parse(await readAuthSnapshot(f)).profile_arn, nextArn);
  assert.equal(h.selected.length, 1);
  assert.equal(h.selected[0].id, "cached");
  assert.deepEqual(discoveries, []);
  assert.deepEqual(new Set(h.providers.keys()), new Set(["kiro-http", pin, nextPin]));
  assert.deepEqual(h.providers.get(nextPin).models, []);
  assert.deepEqual(h.providers.get(pin).models.map(({ id }) => id), ["cached"]);
  const pinnedModel = { ...cachedModel, provider: nextPin };
  const missing = await h.providers.get(nextPin).streamSimple(pinnedModel, turnContext).result();
  assert.equal(missing.type, "error");
  assert.match(missing.error.errorMessage, /no replacement model/);
  assert.deepEqual(discoveries, []);
  await h.commands.get("kiro-models").handler("", h.ctx);
  assert.match(h.messages.at(-1).content, /next-only/);
  assert.deepEqual(discoveries.sort(), [profile.arn, nextArn]);
  assert.deepEqual(h.providers.get("kiro-http").models.map(({ id }) => id), ["cached", "original-only", "next-only"]);
  assert.deepEqual(h.providers.get(nextPin).models.map(({ id }) => id), ["cached", "next-only"]);
  assert.deepEqual(h.providers.get(pin).models.map(({ id }) => id), ["cached", "original-only"]);
  const pinned = await h.providers.get(nextPin).streamSimple(pinnedModel, turnContext, { reasoning: "high" }).result();
  assert.equal(pinned.type, "done");
  // Exercise both pool choices for the same model, independent of the saved selection.
  for (const [random, route] of [[0, pin], [0.99, nextPin]]) {
    draw = random;
    const after = await originalConfig.streamSimple(h.ctx.model, turnContext, { reasoning: "high" }).result();
    assert.equal(after.type, "done");
    assert.equal(after.message.kiroRoute, route);
  }
  assert.deepEqual(requests, [
    { reasoning: { effort: "high" } },
    { output_config: { effort: "high" } },
    { reasoning: { effort: "high" } },
    { output_config: { effort: "high" } },
  ]);
});

test("an external assignment change reaches the next pooled turn with that profile's schema", async (t) => {
  const f = await fixture(t, { credential: currentAuth, discovery: "automatic" });
  const nextSchema = {
    properties: { output_config: { properties: { effort: { enum: ["high", "none"] } } } },
  };
  let discoveries = 0;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management.")) {
      discoveries++;
      return Response.json({ models: [{
        modelId: "cached",
        additionalModelRequestFieldsSchema: discoveries === 1 ? cachedSchema : nextSchema,
      }] });
    }
    requests.push(JSON.parse(init.body));
    return textResponse();
  });
  const h = profileCommandHost();
  await kiroExtension(h.pi);
  const config = h.providers.get("kiro-http");
  assert.equal((await config.streamSimple(cachedModel, turnContext, { reasoning: "high" }).result()).type, "done");
  const external = `${profile.arn}-external`;
  assert.ok(await saveProfileCatalog([{ arn: external, name: "External" }], {
    authFile: f.authFile, credential: currentAuth,
  }));
  const stale = await h.providers.get(pin).streamSimple({ ...cachedModel, provider: pin }, turnContext).result();
  assert.equal(stale.type, "error");
  assert.match(stale.error.errorMessage, /not assigned or listed/);
  const next = await config.streamSimple(cachedModel, turnContext, { reasoning: "high" }).result();
  assert.equal(next.type, "done");
  assert.equal(next.message.kiroRoute, "kiro-default-catalogfixtureexternal");
  assert.deepEqual(requests.map((request) => [request.profileArn, request.additionalModelRequestFields]), [
    [profile.arn, { reasoning: { effort: "high" } }],
    [external, { output_config: { effort: "high" } }],
  ]);
  assert.equal(discoveries, 2);
});

const reasoningSchema = { properties: {
  output_config: { properties: { effort: { enum: ["low", "high"] } } },
  thinking: { properties: { type: { enum: ["adaptive"] }, display: { enum: ["summarized"] } } },
} };
const summarized = { type: "adaptive", display: "summarized" };
const readTool = {
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: { path: { type: "string" } } },
};
const opaque = "b3BhcXVlLXJlYXNvbmluZw==";

// Sends complete frames, then drops the socket or stays open until cancelled.
function partialResponse(frames, { hang = false } = {}) {
  let sent = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(Buffer.concat(frames));
      } else if (hang) return new Promise(() => {});
      else controller.error(Object.assign(new TypeError("terminated"), {
        cause: Object.assign(new Error("socket disconnected"), { code: "UND_ERR_SOCKET" }),
      }));
    },
  }));
}

async function reasoningProvider(t, responses, { maxAttempts = "3", contextWindow } = {}) {
  await fixture(t, { credential: currentAuth, discovery: "automatic" });
  setEnv(t, "OMP_KIRO_HTTP_MAX_ATTEMPTS", maxAttempts);
  setEnv(t, "OMP_KIRO_HTTP_RETRY_BASE_MS", "0");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management."))
      return Response.json({ models: [{ modelId: "cached", additionalModelRequestFieldsSchema: reasoningSchema }] });
    requests.push(JSON.parse(init.body));
    return responses.shift();
  });
  const h = profileCommandHost();
  await kiroExtension(h.pi);
  return {
    requests,
    async cost(entries, args = "") {
      await h.commands.get("kiro-cost").handler(args, { ...h.ctx, sessionManager: { getEntries: () => entries } });
      return h.messages.at(-1);
    },
    stream: (context, options) => h.providers.get("kiro-http").streamSimple({ ...cachedModel, contextWindow }, context, options),
  };
}

// Host-visible lifecycle: event type, content index, then delta or final content.
function lifecycle(events) {
  return events.map(({ type, contentIndex, delta, content }) => {
    if (contentIndex === undefined) return type;
    const value = delta ?? content;
    return typeof value === "string" ? [type, contentIndex, value] : [type, contentIndex];
  });
}

test("native reasoning phases stream around text with stable indices and replay the signed phase after tools", async (t) => {
  const p = await reasoningProvider(t, [
    new Response(Buffer.concat([
      reasoningEvent({ text: "Plan " }),
      reasoningEvent({ text: "steps" }),
      reasoningEvent({ signature: "sig-plan" }),
      answer("Answer"),
      reasoningEvent({ text: "Check" }),
      reasoningEvent({ signature: "sig-check" }),
      frame("toolUseEvent", { toolUseId: "tool-1", name: "read", input: "{\"path\":" }),
      frame("toolUseEvent", { toolUseId: "tool-1", input: "\"a\"}", stop: true }),
    ])),
    new Response(answer("Done")),
  ]);
  const context = { tools: [readTool], messages: [{ role: "user", content: "Read a" }] };
  const stream = p.stream(context, { reasoning: "high" });
  const result = await stream.result();
  assert.equal(result.type, "done");
  // Signature-only events never surface as deltas or text.
  assert.deepEqual(lifecycle(stream.events), [
    "start",
    ["thinking_start", 0], ["thinking_delta", 0, "Plan "], ["thinking_delta", 0, "steps"],
    ["thinking_end", 0, "Plan steps"],
    ["text_start", 1], ["text_delta", 1, "Answer"], ["text_end", 1, "Answer"],
    ["thinking_start", 2], ["thinking_delta", 2, "Check"], ["thinking_end", 2, "Check"],
    ["toolcall_start", 3], ["toolcall_delta", 3, "{\"path\":\"a\"}"], ["toolcall_end", 3],
    "done",
  ]);
  assert.equal(result.message.stopReason, "toolUse");
  assert.deepEqual(result.message.content, [
    { type: "thinking", thinking: "Plan steps", thinkingSignature: "sig-plan" },
    { type: "text", text: "Answer" },
    { type: "thinking", thinking: "Check", thinkingSignature: "sig-check" },
    { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "a" } },
  ]);
  const followUp = await p.stream({ ...context, messages: [
    ...context.messages,
    result.message,
    { role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "a" }], isError: false },
  ] }, { reasoning: "high" }).result();
  assert.equal(followUp.type, "done");
  assert.deepEqual(p.requests.map((request) => request.additionalModelRequestFields), [
    { output_config: { effort: "high" }, thinking: summarized },
    { output_config: { effort: "high" }, thinking: summarized },
  ]);
  // The native scalar carries the last complete signed phase, never a merge.
  assert.deepEqual(p.requests[1].conversationState.history[1], { assistantResponseMessage: {
    content: "Answer",
    toolUses: [{ toolUseId: "tool-1", name: "read", input: { path: "a" } }],
    reasoningContent: { reasoningText: { text: "Check", signature: "sig-check" } },
  } });
});

test("redacted reasoning stays opaque while a later unsigned phase is not replayed", async (t) => {
  const p = await reasoningProvider(t, [
    new Response(Buffer.concat([reasoningEvent({ redactedContent: opaque }), answer("Done")])),
    new Response(Buffer.concat([reasoningEvent({ text: "Visible summary" }), answer("Again")])),
    new Response(answer("Finished")),
  ]);
  const stream = p.stream(turnContext, {});
  const result = await stream.result();
  assert.equal(result.type, "done");
  assert.deepEqual(lifecycle(stream.events), [
    "start", ["text_start", 1], ["text_delta", 1, "Done"], ["text_end", 1, "Done"], "done",
  ]);
  assert.deepEqual(result.message.content, [
    { type: "redactedThinking", data: opaque },
    { type: "text", text: "Done" },
  ]);
  const nextContext = { messages: [
    ...turnContext.messages, result.message, { role: "user", content: "Again" },
  ] };
  const nextStream = p.stream(nextContext, {});
  const next = await nextStream.result();
  assert.equal(next.type, "done");
  assert.deepEqual(lifecycle(nextStream.events), [
    "start",
    ["thinking_start", 0], ["thinking_delta", 0, "Visible summary"], ["thinking_end", 0, "Visible summary"],
    ["text_start", 1], ["text_delta", 1, "Again"], ["text_end", 1, "Again"], "done",
  ]);
  // OMP Auto keeps the mandatory native minimum and asks for readable summaries.
  assert.deepEqual(p.requests[0].additionalModelRequestFields, {
    output_config: { effort: "low" }, thinking: summarized,
  });
  assert.deepEqual(p.requests[1].conversationState.history[1], {
    assistantResponseMessage: { content: "Done", reasoningContent: { redactedContent: opaque } },
  });
  await p.stream({ messages: [
    ...nextContext.messages, next.message, { role: "user", content: "Finish" },
  ] }, {}).result();
  assert.deepEqual(p.requests[2].conversationState.history[3], { assistantResponseMessage: { content: "Again" } });
});

test("socket failure and cancellation close open reasoning and text blocks exactly once", async (t) => {
  const p = await reasoningProvider(t, [
    partialResponse([reasoningEvent({ text: "Half" }), reasoningEvent({ signature: "sig-lost" }), answer("Partial")]),
    partialResponse([reasoningEvent({ text: "Waiting" })], { hang: true }),
  ], { maxAttempts: "1" });
  const failedStream = p.stream(turnContext, { reasoning: "high" });
  const failed = await failedStream.result();
  assert.equal(failed.type, "error");
  assert.equal(failed.error.stopReason, "error");
  assert.match(failed.error.errorMessage, /partial response.*not replayed/);
  assert.deepEqual(lifecycle(failedStream.events), [
    "start",
    ["thinking_start", 0], ["thinking_delta", 0, "Half"], ["thinking_end", 0, "Half"],
    ["text_start", 1], ["text_delta", 1, "Partial"], ["text_end", 1, "Partial"],
    "error",
  ]);
  // A failed attempt keeps its displayed summary but loses replay eligibility.
  assert.deepEqual(failed.error.content, [{ type: "thinking", thinking: "Half" }, { type: "text", text: "Partial" }]);

  const controller = new AbortController();
  const abortedStream = p.stream(turnContext, { reasoning: "high", signal: controller.signal });
  for (let waits = 0; !abortedStream.events.some((event) => event.type === "thinking_delta"); waits++) {
    assert.ok(waits < 5000, "reasoning delta was not streamed");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  controller.abort();
  const aborted = await abortedStream.result();
  assert.equal(aborted.type, "error");
  assert.equal(aborted.error.stopReason, "aborted");
  assert.deepEqual(lifecycle(abortedStream.events), [
    "start", ["thinking_start", 0], ["thinking_delta", 0, "Waiting"], ["thinking_end", 0, "Waiting"], "error",
  ]);
});

test("OMP never auto-continues partial text or reasoning, even without a metering frame", async (t) => {
  const p = await reasoningProvider(t, [
    partialResponse([reasoningEvent({ text: "First" }), reasoningEvent({ signature: "sig-old" }), answer("Hel")]),
    partialResponse([reasoningEvent({ text: "Second" })]),
  ]);
  for (const [index, content] of [
    [{ type: "thinking", thinking: "First" }, { type: "text", text: "Hel" }],
    [{ type: "thinking", thinking: "Second" }],
  ].entries()) {
    const result = await p.stream(turnContext, { reasoning: "high" }).result();
    assert.equal(result.type, "error");
    assert.deepEqual(result.error.content, content);
    assert.match(result.error.errorMessage, /partial response.*not replayed/);
    assert.equal(result.error.errorStatus, undefined);
    assert.equal(p.requests.length, index + 1);
  }
});

test("OMP cannot reclassify exhausted generation attempts as a fresh transient error", async (t) => {
  const p = await reasoningProvider(t, [
    new Response(null, { status: 503 }),
    new Response(null, { status: 503, headers: { "retry-after": "30" } }),
    new Response(answer("unexpected third attempt")),
  ], { maxAttempts: "5" });
  const result = await p.stream(turnContext).result();
  assert.equal(result.type, "error");
  assert.equal(p.requests.length, 2);
  assert.equal(result.error.errorStatus, undefined);
  assert.match(result.error.errorMessage, /attempt limit reached/);
  assert.doesNotMatch(result.error.errorMessage, /503|network|socket|retry-after|overloaded/i);
  assert.deepEqual(result.error.usage.kiroRequests.map(({ httpStatus }) => httpStatus), [503, 503]);
});

test("/kiro-cost includes off-branch composer predictions, not prompts or account quotas", async (t) => {
  const p = await reasoningProvider(t, [
    new Response(null, { status: 503 }),
    new Response(Buffer.concat([
      answer("private answer"),
      frame("metadataEvent", { tokenUsage: { cacheReadInputTokens: 60, uncachedInputTokens: 20 } }),
      frame("metadataEvent", { tokenUsage: { cacheWriteInputTokens: 20, outputTokens: 7 } }),
      frame("meteringEvent", { unit: "credit", usage: 0.5 }),
      frame("meteringEvent", { unit: "credits", usage: 0.25 }),
    ])),
    partialResponse([
      answer("partial"),
      frame("metadataEvent", { tokenUsage: { cacheReadInputTokens: 0, uncachedInputTokens: 300, cacheWriteInputTokens: 0 } }),
      frame("meteringEvent", { unit: "credit", usage: 0.125 }),
    ]),
    new Response(Buffer.concat([answer("zero"), frame("meteringEvent", { unit: "credit", usage: 0 }),
      frame("metadataEvent", { tokenUsage: { uncachedInputTokens: 500 } })])),
  ]);
  const first = await p.stream(turnContext).result();
  const second = await p.stream(turnContext).result();
  const third = await p.stream(turnContext).result();
  const entries = JSON.parse(JSON.stringify([
    { type: "message", message: first.message }, { type: "compaction" },
    { type: "model_usage", api: second.error.api, model: second.error.model,
      purpose: "composer-prediction", activeLeafId: "other", usage: second.error.usage },
    { type: "message", message: third.message },
  ]));
  const report = await p.cost(entries);
  assert.equal(report.excludeFromContext, true);
  assert.ok(report.content.includes("Requests: 4 · retries: 1 · reported credits: 0.875 (1 unreported) · cache 15.0%"));
  assert.match(report.content, /done 200 · 0.75 credits · cache 60.0% · retry 1/);
  assert.match(report.content, /error 503 · — credits · cache — · retry 0/);
  assert.match(report.content, /Background requests: 1/);
  assert.match(report.content, /composer-prediction · error 200 · 0.125 credits · cache 0.0%/);
  assert.match(report.content, /omp config set composer.predictions false/);
  assert.match(report.content, /done 200 · 0 credits · cache —/);
  assert.doesNotMatch(JSON.stringify(first.message.usage.kiroRequests), /private answer|arn:|authorization|catalog-access-secret/i);
  assert.doesNotMatch(report.content, /private answer|arn:|token|authorization/i);
  const latest = await p.cost(entries, "1");
  assert.match(latest.content, /Requests: 4/);
  assert.doesNotMatch(latest.content, /error 503|0.75 credits/);
  assert.match((await p.cost([], "0")).content, /Usage: \/kiro-cost/);
  assert.match((await p.cost([], "101")).content, /Usage: \/kiro-cost/);
  assert.match((await p.cost([])).content, /No Kiro HTTP requests/);
  assert.equal(p.requests.length, 4);
});

test("a truncated parallel tool batch never reaches the OMP dispatcher", async (t) => {
  const p = await reasoningProvider(t, [new Response(Buffer.concat([
    answer("Partial"),
    frame("toolUseEvent", { toolUseId: "complete", name: "read", input: "{}", stop: true }),
    frame("toolUseEvent", { toolUseId: "partial", name: "read", input: "{\"path\":" }),
    frame("metadataEvent", { stopReason: "MAX_TOKENS" }),
  ]))]);
  const stream = p.stream({ ...turnContext, tools: [readTool] });
  const result = await stream.result();
  assert.equal(result.type, "done");
  assert.equal(result.message.stopReason, "length");
  assert.deepEqual(result.message.content, [{ type: "text", text: "Partial" }]);
  assert.equal(result.message.usage.tokensMissing, true);
  assert.ok(!stream.events.some(({ type }) => type.startsWith("toolcall")));
});

test("native refusal reaches OMP as a structured error without releasing a buffered tool", async (t) => {
  const p = await reasoningProvider(t, [new Response(Buffer.concat([
    reasoningEvent({ text: "Review", signature: "not-replayable" }),
    frame("toolUseEvent", { toolUseId: "discarded", name: "read", input: "{}", stop: true }),
    frame("meteringEvent", { usage: 0.5, unit: "credits" }),
    frame("metadataEvent", {
      stopReason: "CONTENT_FILTERED", tokenUsage: { outputTokens: 7 },
      stopDetails: { refusal: { category: "OTHER", explanation: `Rejected ${auth.access_token}` } },
    }),
  ]))]);
  const stream = p.stream({ ...turnContext, tools: [readTool] }, { reasoning: "high" });
  const result = await stream.result();
  assert.equal(result.type, "error");
  assert.deepEqual(result.error.stopDetails, {
    type: "refusal", category: "OTHER", explanation: "Rejected [redacted]",
  });
  assert.deepEqual(result.error.content, [{ type: "thinking", thinking: "Review" }]);
  assert.equal(result.error.usage.output, 7);
  assert.deepEqual(result.error.usage.credits, { cost: 0.5 });
  assert.ok(!stream.events.some(({ type }) => type.startsWith("toolcall") || type === "done"));
  assert.equal(p.requests.length, 1);
});

test("ordinary answer tags and orphan signatures never manufacture thinking output", async (t) => {
  const literal = "<thinking>This is a quoted tag, not native reasoning.</thinking>";
  const p = await reasoningProvider(t, [new Response(Buffer.concat([
    reasoningEvent({ signature: "orphan" }), answer(literal),
  ]))]);
  const stream = p.stream(turnContext, { reasoning: "high" });
  const result = await stream.result();
  assert.equal(result.type, "done");
  assert.deepEqual(result.message.content, [{ type: "text", text: literal }]);
  assert.deepEqual(lifecycle(stream.events), [
    "start", ["text_start", 0], ["text_delta", 0, literal], ["text_end", 0, literal], "done",
  ]);
});

test("a lone API key publishes its image capabilities offline and binds the cache to the key and region", async (t) => {
  noNetwork(t);
  const key = { kind: "api-key", provider: "api-key", access_token: "ksk_fixture-key", region: "eu-central-1" };
  const f = await fixture(t, { credential: key });
  await saveCachedKiroModels([
    { ...models[0], supportedInputTypes: ["TEXT", "IMAGE"] },
    { ...models[1], supportedInputTypes: ["TEXT"] },
  ], f);
  const h = registrationHost();
  await kiroExtension(h.pi);
  assert.deepEqual(new Set(h.providers.keys()), new Set(["kiro-http", "kiro-default-key"]));
  for (const config of h.providers.values())
    assert.deepEqual(config.models.map((model) => model.input), [["text", "image"], ["text"]]);
  for (const changed of [{ ...key, region: "us-east-1" }, { ...key, access_token: "ksk_other-key" }]) {
    await saveKiroAuth(changed, f);
    assert.equal(await readCachedKiroModels(f), undefined);
    await assert.rejects(saveCachedKiroModels([], f), { code: "credential_changed" });
  }
});

test("Kiro HTTP 429 overflow reaches OMP as an overflow error without rate-limit replay cues", async (t) => {
  const p = await reasoningProvider(t, [new Response("Input is too long.", {
    status: 429, headers: { "retry-after": "30" },
  })]);
  const result = await p.stream(turnContext).result();
  assert.equal(result.type, "error");
  assert.equal(result.error.stopReason, "error");
  assert.equal(result.error.errorStatus, undefined);
  assert.match(result.error.errorMessage, /prompt is too long/i);
  assert.doesNotMatch(result.error.errorMessage, /429|retry-after/i);
  assert.equal(p.requests.length, 1);
});

test("a terminal metered disconnect does not hand OMP a replayable network error", async (t) => {
  const body = Buffer.concat([
    frame("meteringEvent", { usage: 0.5, unit: "credits" }),
    answer("unfinished").subarray(0, 20),
  ]);
  const p = await reasoningProvider(t, [new Response(body)]);
  const result = await p.stream(turnContext).result();
  assert.equal(result.type, "error");
  assert.equal(result.error.stopReason, "error");
  assert.equal(result.error.errorStatus, undefined);
  assert.equal(result.error.errorMessage, "Kiro did not finish the billed response. It was not replayed.");
  assert.deepEqual(result.error.usage.credits, { cost: 0.5 });
  assert.equal(p.requests.length, 1);
});

test("metered partial text is terminal to OMP and preserves the committed text and credits", async (t) => {
  const p = await reasoningProvider(t, [
    partialResponse([
      answer("committed text"),
      frame("meteringEvent", { usage: 0.5, unit: "credits" }),
    ]),
  ]);
  const result = await p.stream(turnContext).result();
  assert.equal(result.type, "error");
  assert.equal(result.error.stopReason, "error");
  assert.equal(result.error.errorStatus, undefined);
  assert.equal(result.error.errorMessage, "Kiro did not finish the billed response. It was not replayed.");
  assert.deepEqual(result.error.content, [{ type: "text", text: "committed text" }]);
  assert.deepEqual(result.error.usage.credits, { cost: 0.5 });
  assert.equal(p.requests.length, 1);
});

test("metered failure keeps credits without handing OMP usage-backed overflow evidence", async (t) => {
  const p = await reasoningProvider(t, [
    new Response(Buffer.concat([
      answer("committed text"), frame("meteringEvent", { usage: 0.5, unit: "credits" }),
      frame("metadataEvent", { tokenUsage: { uncachedInputTokens: 2000, cacheReadInputTokens: 15, outputTokens: 5 } }),
      frame("meteringEvent", { usage: 0.25, unit: "credits" }),
      frame("invalidStateEvent", { reason: "CONTENT_LENGTH_EXCEEDS_THRESHOLD" }),
    ])),
  ], { contextWindow: 1000 });
  const result = await p.stream(turnContext).result();
  assert.equal(result.type, "error");
  assert.equal(result.error.errorMessage, "Kiro did not finish the billed response. It was not replayed.");
  assert.deepEqual(result.error.content, [{ type: "text", text: "committed text" }]);
  assert.equal(result.error.usage.input + result.error.usage.cacheRead + result.error.usage.cacheWrite, 0);
  assert.equal(result.error.usage.output, 5);
  assert.deepEqual(result.error.usage.credits, { cost: 0.75 });
  assert.equal(p.requests.length, 1);
});

test("an image HTTP 413 reaches OMP as a payload rejection without fuzzy overflow text", async (t) => {
  const p = await reasoningProvider(t, [
    Response.json({ message: "Image exceeds the limit of 1024 bytes" }, { status: 413 }),
  ]);
  const result = await p.stream(turnContext).result();
  assert.equal(result.type, "error");
  assert.equal(result.error.errorStatus, 413);
  assert.match(result.error.errorMessage, /Reduce attachment or request bytes/);
  assert.doesNotMatch(result.error.errorMessage, /prompt is too long|exceeds the limit of|no body/i);
  assert.equal(p.requests.length, 1);
});

test("a disabled default login does not expose cached models or hide commands", async (t) => {
  noNetwork(t);
  const f = await fixture(t);
  await saveCachedKiroModels(models, f);
  await saveKiroAuth({ ...auth, disabled: "invalid_grant" }, f);
  assert.equal(await readCachedKiroModels(f), undefined);
  const h = profileCommandHost();
  await kiroExtension(h.pi);
  assert.deepEqual([...h.providers.keys()], ["kiro-http"]);
  const config = h.providers.get("kiro-http");
  assert.deepEqual(config.models, []);
  assert.equal(config.fetchDynamicModels, undefined);
  await h.commands.get("kiro-status").handler("", h.ctx);
  assert.match(h.messages[0].content, /signed in; sign in again/);
  const result = await config.streamSimple(cachedModel, turnContext).result();
  assert.equal(result.type, "error");
  assert.match(result.error.errorMessage, /No usable Kiro account profile/);
});
