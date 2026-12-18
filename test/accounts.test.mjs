import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { z } from "zod";
import {
  listKiroAccounts,
  logoutKiroAuth,
  pinnedKiroAuth,
  readAuthSnapshot,
  readProfileCatalog,
  saveKiroAuth,
  saveCachedKiroModels,
  saveProfileCatalog,
} from "../server/auth.mjs";
import {
  kiroTargetProvider,
  kiroAccountTargets,
  validateKiroAccount,
} from "../server/accounts.mjs";
import { listKiroProfiles } from "../server/profiles.mjs";
import { crc32 } from "../server/eventstream.mjs";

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
const run = promisify(execFile);
const cli = fileURLToPath(new URL("../auth-cli.mjs", import.meta.url));

const arn = (region, id) => `arn:aws:codewhisperer:${region}:123456789012:profile/${id}`;
const DEFAULT_ARN = arn("us-east-1", "DEFAULT0001");
const PERSONAL_ARN = arn("us-east-1", "PERSONAL01");
const TEAM_ARN = arn("eu-central-1", "Team-02");
const TOKYO_ARN = arn("ap-northeast-1", "TOKYO00003");
const defaultLogin = {
  kind: "social",
  provider: "google",
  profile_arn: DEFAULT_ARN,
  access_token: "default-access",
  refresh_token: "default-refresh",
  expires_at: "2999-01-01T00:00:00Z",
};
const workLogin = {
  kind: "social",
  provider: "github",
  access_token: "work-access",
  refresh_token: "work-refresh",
  expires_at: "2999-01-01T00:00:00Z",
};

async function stores(t) {
  const root = await mkdtemp(join(tmpdir(), "kiro-accounts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authFile = join(root, "accounts.sqlite3");
  await saveKiroAuth(defaultLogin, { authFile, replacesLogin: true, profiles: [{ arn: DEFAULT_ARN, name: "Home" }] });
  await saveKiroAuth(workLogin, { authFile, account: "work" });
  await saveProfileCatalog([
    { arn: PERSONAL_ARN, name: "Personal" },
    { arn: TEAM_ARN, name: "Team: EU/1" },
    { arn: TOKYO_ARN, name: "Unsupported region" },
  ], { authFile, account: "work", credential: workLogin });
  return { authFile };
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

function host() {
  const h = { providers: new Map(), removed: [], tools: new Map(), commands: new Map(), messages: [] };
  h.pi = {
    zod: z,
    on() {},
    registerTool: (tool) => h.tools.set(tool.name, tool),
    registerCommand: (name, command) => h.commands.set(name, command),
    registerProvider: (id, config) => h.providers.set(id, config),
    unregisterProvider: (id) => {
      h.removed.push(id);
      h.providers.delete(id);
    },
    sendMessage: (message) => h.messages.push(message),
    setModel: async (model) => {
      h.selected = model;
      return true;
    },
  };
  return h;
}

function frame(content) {
  const headers = Buffer.concat([
    [":message-type", "event"], [":event-type", "assistantResponseEvent"],
  ].map(([name, value]) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(Buffer.byteLength(value));
    return Buffer.concat([Buffer.from([name.length]), Buffer.from(name), Buffer.from([7]), size, Buffer.from(value)]);
  }));
  const body = Buffer.from(JSON.stringify({ content }));
  const bytes = Buffer.alloc(16 + headers.length + body.length);
  bytes.writeUInt32BE(bytes.length, 0);
  bytes.writeUInt32BE(headers.length, 4);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, 8)), 8);
  headers.copy(bytes, 12);
  body.copy(bytes, 12 + headers.length);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
  return bytes;
}

test("only listed profiles get stable providers, even for one default profile", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kiro-accounts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authFile = join(root, "accounts.sqlite3");
  await saveKiroAuth(defaultLogin, { authFile });
  assert.deepEqual(kiroAccountTargets(await listKiroAccounts({ authFile })).targets, []);
  await assert.rejects(pinnedKiroAuth({ authFile, profileArn: DEFAULT_ARN })(), { code: "profile_unavailable" });
  await saveProfileCatalog([{ arn: DEFAULT_ARN, name: "Home" }], { authFile, credential: defaultLogin });
  const { targets: alone } = kiroAccountTargets(await listKiroAccounts({ authFile }));
  assert.deepEqual(alone.map(({ provider }) => provider), ["kiro-default-default0001"]);
  await saveKiroAuth(workLogin, { authFile, account: "work" });
  assert.equal(await saveProfileCatalog([{ arn: PERSONAL_ARN, name: "x" }], {
    authFile, account: "work", credential: { ...workLogin, access_token: "another-login" },
  }), false, "a catalog listed by another login is not saved");
  await saveProfileCatalog([
    { arn: TEAM_ARN, name: "Team: EU/1" },
    { arn: PERSONAL_ARN, name: "Personal" },
    { arn: TOKYO_ARN, name: "Unsupported region" },
  ], { authFile, account: "work", credential: workLogin });
  const accounts = await listKiroAccounts({ authFile });
  assert.deepEqual(accounts.map(({ name }) => name), ["default", "work"]);
  const { targets } = kiroAccountTargets(accounts);
  assert.deepEqual(targets.map(({ provider, label, arn }) => ({ provider, label, arn })), [
    { provider: "kiro-default-default0001", label: "default · Home", arn: DEFAULT_ARN },
    { provider: "kiro-work-team02", label: "work · Team EU 1", arn: TEAM_ARN },
    { provider: "kiro-work-personal01", label: "work · Personal", arn: PERSONAL_ARN },
  ]);
  assert.equal(kiroTargetProvider("work", PERSONAL_ARN), "kiro-work-personal01");
  for (const name of ["Work", "http", "cli", "-work", "work-", "a".repeat(33)])
    assert.throws(() => validateKiroAccount(name), /Account names/);
});

test("listing saves the catalog; logout and a replacing login clear it", async (t) => {
  const { authFile } = await stores(t);
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.headers.authorization, "Bearer work-access");
    return Response.json({ profiles: [{ arn: PERSONAL_ARN, profileName: "Renamed" }] });
  });
  await listKiroProfiles({ authFile, account: "work" });
  assert.deepEqual((await readProfileCatalog({ authFile, account: "work" })).profiles, [
    { arn: PERSONAL_ARN, name: "Renamed", region: "us-east-1", accountId: "123456789012" },
  ]);
  await saveKiroAuth({ ...workLogin, access_token: "next-login" }, { authFile, account: "work", replacesLogin: true });
  assert.equal(await readProfileCatalog({ authFile, account: "work" }), null);
  await saveProfileCatalog([{ arn: PERSONAL_ARN, name: "Personal" }], {
    authFile, account: "work", credential: { ...workLogin, access_token: "next-login" },
  });
  await logoutKiroAuth({ authFile, account: "work" });
  assert.equal(await readProfileCatalog({ authFile, account: "work" }), null);
});

test("pinned auth refreshes and persists tokens without changing the saved profile", async (t) => {
  const { authFile } = await stores(t);
  await saveKiroAuth({ ...defaultLogin, expires_at: "2000-01-01T00:00:00Z" }, { authFile });
  await saveProfileCatalog([{ arn: DEFAULT_ARN, name: "Home" }, { arn: PERSONAL_ARN, name: "Personal" }], {
    authFile, credential: { ...defaultLogin, expires_at: "2000-01-01T00:00:00Z" },
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken");
    return Response.json({ accessToken: "rotated-access", refreshToken: "rotated-refresh", expiresIn: 3600 });
  });
  const provider = pinnedKiroAuth({ authFile, profileArn: PERSONAL_ARN });
  const pinned = await provider();
  assert.equal(pinned.profile_arn, PERSONAL_ARN);
  assert.equal(pinned.access_token, "rotated-access");
  const saved = JSON.parse(await readAuthSnapshot({ authFile }));
  assert.equal(saved.profile_arn, DEFAULT_ARN);
  assert.equal(saved.refresh_token, "rotated-refresh");
  await assert.rejects(
    provider({ expectedCredential: { ...pinned, provider: "github" } }),
    /changed during recovery/,
  );
});

test("pinned providers register offline and route generation, models, search and selection to their account", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  const requests = [];
  let online = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(online, "registration must not contact Kiro");
    const target = new URL(url);
    requests.push({
      host: target.hostname,
      path: target.pathname,
      token: init.headers.authorization,
      profile: target.searchParams.get("profileArn") ?? init.headers["x-amzn-kiro-profile-arn"] ??
        JSON.parse(init.body ?? "{}").profileArn,
    });
    if (target.hostname.startsWith("management."))
      return Response.json({ models: [{ modelId: "auto", modelName: "Auto" }] });
    if (target.pathname === "/mcp") {
      const { id } = JSON.parse(init.body);
      return Response.json({ jsonrpc: "2.0", id, result: { structuredContent: { results: [] } } });
    }
    return new Response(frame("work answer"));
  });
  const h = host();
  await kiroExtension(h.pi);
  assert.deepEqual([...h.providers.keys()], [
    "kiro-http", "kiro-default-default0001", "kiro-work-team02", "kiro-work-personal01",
  ]);
  online = true;

  const personal = h.providers.get("kiro-work-personal01");
  assert.deepEqual((await personal.fetchDynamicModels()).map(({ id, name }) => ({ id, name })), [
    { id: "auto", name: "Kiro · work · Personal · Auto" },
  ]);
  const model = { id: "auto", provider: "kiro-work-personal01", api: "kiro-cli-http", reasoning: false };
  const result = await personal.streamSimple(model, { messages: [{ role: "user", content: "hi" }] }).result();
  assert.equal(result.type, "done");
  assert.deepEqual(result.message.content, [{ type: "text", text: "work answer" }]);

  const ctx = {
    model,
    isIdle: () => true,
    modelRegistry: {
      refreshProvider: async () => {},
      find: (provider, id) => ({ id, provider, api: "kiro-cli-http" }),
    },
  };
  await h.commands.get("kiro-models").handler("", ctx);
  assert.match(h.messages.at(-1).content, /Account profile: work · Personal \(kiro-work-personal01\)/);
  await h.tools.get("web_search").execute("call", { query: "kiro" }, undefined, undefined, ctx);
  await h.commands.get("kiro-model").handler("kiro-work-team02/auto", ctx);
  assert.deepEqual(h.selected, { id: "auto", provider: "kiro-work-team02", api: "kiro-cli-http" });
  assert.match(h.messages.at(-1).content, /kiro-work-team02\/auto is now the session model/);

  assert.ok(requests.length >= 4);
  for (const request of requests) {
    assert.equal(request.token, "Bearer work-access", `${request.host}${request.path}`);
    assert.equal(request.profile, PERSONAL_ARN, `${request.host}${request.path}`);
  }
  assert.equal(JSON.parse(await readAuthSnapshot({ authFile })).profile_arn, DEFAULT_ARN);
});

test("unqualified model IDs stay on the current pinned provider, even when the ID contains a slash", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  const h = host();
  await kiroExtension(h.pi);
  const refreshed = [];
  const ctx = {
    model: { id: "auto", provider: "kiro-work-personal01", api: "kiro-cli-http" },
    isIdle: () => true,
    modelRegistry: {
      refreshProvider: async (provider) => { refreshed.push(provider); },
      find: (provider, id) => ({ provider, id, api: "kiro-cli-http" }),
    },
  };
  const command = h.commands.get("kiro-model");
  await command.handler("vendor/model", ctx);
  assert.deepEqual(h.selected, { id: "vendor/model", provider: "kiro-work-personal01", api: "kiro-cli-http" });
  await command.handler("kiro-http/vendor/model", ctx);
  assert.deepEqual(h.selected, { id: "vendor/model", provider: "kiro-http", api: "kiro-cli-http" });
  assert.deepEqual(refreshed, ["kiro-work-personal01", "kiro-http"]);
});

test("explicit account reconciliation refreshes added and renamed providers in the host model registry", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  const h = host();
  await kiroExtension(h.pi);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.match(String(url), /^https:\/\/management\./);
    assert.match(init.headers["x-amz-target"], /\.ListAvailableModels$/);
    return Response.json({ models: [{ modelId: "auto", modelName: "Auto" }] });
  });
  const other = arn("us-east-1", "OTHER");
  await saveProfileCatalog([
    { arn: TEAM_ARN, name: "Renamed" },
    { arn: PERSONAL_ARN, name: "Personal" },
    { arn: other, name: "Other" },
  ], { authFile, account: "work", credential: workLogin });
  const visible = new Map();
  const refreshed = [];
  const ctx = {
    modelRegistry: {
      async refreshProvider(provider) {
        refreshed.push(provider);
        visible.set(provider, await h.providers.get(provider).fetchDynamicModels());
      },
      getAvailable() { return [...visible.values()].flat(); },
    },
  };
  const command = h.commands.get("kiro-accounts");
  await command.handler("", ctx);
  assert.deepEqual(refreshed, ["kiro-work-team02", "kiro-work-other"]);
  assert.deepEqual(ctx.modelRegistry.getAvailable().map(({ name }) => name), [
    "Kiro · work · Renamed · Auto", "Kiro · work · Other · Auto",
  ]);
  await command.handler("", ctx);
  assert.equal(refreshed.length, 2, "unchanged registrations do not refresh again");
});

test("automatic discovery repairs an unlisted login without choosing its only profile", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kiro-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authFile = join(root, "accounts.sqlite3");
  await saveKiroAuth(workLogin, { authFile });
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_DISCOVERY", "automatic");
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  const h = host();
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    if (request.headers["x-amz-target"].endsWith(".ListAvailableProfiles"))
      return Response.json({ profiles: [{ arn: PERSONAL_ARN, profileName: "Personal" }] });
    assert.equal(JSON.parse(request.body).profileArn, PERSONAL_ARN);
    return Response.json({ models: [{ modelId: "auto", modelName: "Auto" }] });
  });
  await kiroExtension(h.pi);
  assert.deepEqual([...h.providers.keys()], ["kiro-http", "kiro-default-personal01"]);
  const [model] = await h.providers.get("kiro-default-personal01").fetchDynamicModels();
  assert.equal(model.name, "Kiro · default · Personal · Auto");
  assert.equal(JSON.parse(await readAuthSnapshot({ authFile })).profile_arn, undefined);
  await saveProfileCatalog([], { authFile, credential: workLogin });
  await assert.rejects(h.providers.get("kiro-default-personal01").fetchDynamicModels(), { code: "profile_unavailable" });
});

test("pinned HTTP history joins native text and replays signed reasoning only to its own provider", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname.startsWith("management."))
      return Response.json({ models: [{ modelId: "auto", modelName: "Auto" }] });
    sent.push(JSON.parse(init.body).conversationState.history[1].assistantResponseMessage);
    return new Response(frame("answer"));
  });
  const h = host();
  await kiroExtension(h.pi);
  const context = { messages: [
    { role: "user", content: "first" },
    { role: "assistant", model: "auto", provider: "kiro-work-personal01", api: "kiro-cli-http", stopReason: "stop", content: [
      { type: "text", text: "split" },
      { type: "thinking", thinking: "sealed", thinkingSignature: "fixture-signature" },
      { type: "text", text: "text" },
    ] },
    { role: "user", content: "second" },
  ] };
  for (const provider of ["kiro-work-personal01", "kiro-work-team02"]) {
    const stream = h.providers.get(provider).streamSimple({ provider, id: "auto", api: "kiro-cli-http" }, context);
    assert.equal((await stream.result()).type, "done");
  }
  assert.deepEqual(sent, [
    { content: "splittext", reasoningContent: { reasoningText: { text: "sealed", signature: "fixture-signature" } } },
    { content: "split\ntext" },
  ]);
});

test("signing an account out removes its providers, and its old models fail without falling back", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("No request is expected");
  });
  const h = host();
  await kiroExtension(h.pi);
  const stale = h.providers.get("kiro-work-personal01");
  await logoutKiroAuth({ authFile, account: "work" });
  await h.commands.get("kiro-accounts").handler("", { isIdle: () => true });
  assert.match(h.messages.at(-1).content, /work — .*\nStatus: signed out/);
  assert.deepEqual(h.removed, ["kiro-work-team02", "kiro-work-personal01"]);
  assert.deepEqual([...h.providers.keys()], ["kiro-http", "kiro-default-default0001"]);
  const result = await stale.streamSimple(
    { id: "auto", provider: "kiro-work-personal01", api: "kiro-cli-http" },
    { messages: [{ role: "user", content: "hi" }] },
  ).result();
  assert.equal(result.type, "error");
  assert.match(result.error.errorMessage, /no longer usable.*Sign in again.*no replacement/);
  await h.commands.get("kiro-status").handler("", {
    model: { id: "auto", provider: "kiro-work-personal01", api: "kiro-cli-http" }, isIdle: () => true,
  });
  assert.match(h.messages.at(-1).content, /Sign in again/);
});

test("the accounts command lists every store without printing credentials", async (t) => {
  const { authFile } = await stores(t);
  const options = { env: { ...process.env, PATH: "/no-kiro-cli" }, timeout: 10000 };
  const { stdout } = await run(process.execPath, [cli, "accounts", "--auth-file", authFile, "--json"], options);
  const listed = JSON.parse(stdout);
  assert.deepEqual(listed.accounts.map(({ name, selectedArn }) => ({ name, selectedArn })), [
    { name: "default", selectedArn: DEFAULT_ARN },
    { name: "work", selectedArn: null },
  ]);
  assert.deepEqual(listed.targets.map(({ provider, pinned }) => ({ provider, pinned })), [
    { provider: "kiro-default-default0001", pinned: true },
    { provider: "kiro-work-team02", pinned: true },
    { provider: "kiro-work-personal01", pinned: true },
  ]);
  const text = await run(process.execPath, [cli, "accounts", "--auth-file", authFile], options);
  for (const output of [stdout, text.stdout])
    for (const secret of ["default-access", "default-refresh", "work-access", "work-refresh"])
      assert.ok(!output.includes(secret));
  assert.match(text.stdout, /kiro-work-personal01\/… — Personal/);
  const status = await run(process.execPath, [cli, "auth", "status", "--auth-file", authFile, "--account", "work", "--json"], options);
  assert.equal(JSON.parse(status.stdout).provider, "github");
  await assert.rejects(
    run(process.execPath, [cli, "auth", "status", "--auth-file", authFile, "--account", "http"], options),
    /Account names/,
  );
});

test("all distinct ARNs sharing a provider ID are excluded and reported by both accounts commands", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  const other = arn("us-east-1", "team_02");
  const provider = "kiro-work-team02";
  const profiles = [{ arn: TEAM_ARN, name: "First team" }, { arn: other, name: "Second team" }];
  await saveProfileCatalog([...profiles, profiles[0], { arn: PERSONAL_ARN, name: "Personal" }], {
    authFile, account: "work", credential: workLogin,
  });
  const h = host();
  await kiroExtension(h.pi);
  assert.deepEqual([...h.providers.keys()], ["kiro-http", "kiro-default-default0001", "kiro-work-personal01"]);
  await h.commands.get("kiro-accounts").handler("", {});
  const args = [cli, "accounts", "--auth-file", authFile];
  const { stdout: text } = await run(process.execPath, args);
  for (const output of [h.messages.at(-1).content, text]) {
    assert.match(output, /kiro-work-team02 — provider ID collision/);
    for (const { arn, name } of profiles) assert.ok(output.includes(`${name} — ${arn}`));
    assert.doesNotMatch(output, /kiro-work-team02\/…/);
  }
  const { stdout } = await run(process.execPath, [...args, "--json"]);
  const listed = JSON.parse(stdout);
  assert.deepEqual(listed.collisions, [{ provider, account: "work", profiles }]);
  assert.ok(!listed.targets.some((target) => target.provider === provider));
});

test("environment and stored API keys route their pinned providers, and both are listed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kiro-key-accounts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authFile = join(root, "accounts.sqlite3");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "KIRO_API_KEY", "ksk_fixture-default-key");
  setEnv(t, "KIRO_API_REGION", "us-east-1");
  await saveKiroAuth(defaultLogin, { authFile });
  const { targets: alone } = kiroAccountTargets(await listKiroAccounts());
  assert.deepEqual(alone.map(({ provider }) => provider), ["kiro-default-key"]);
  const single = host();
  await kiroExtension(single.pi);
  assert.deepEqual([...single.providers.keys()], ["kiro-http", "kiro-default-key"]);
  await saveKiroAuth({
    kind: "api-key", provider: "api-key", access_token: "ksk_fixture-work-key", region: "eu-central-1",
  }, { authFile, account: "work" });
  const h = host();
  const operations = [];
  let account = "work";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(url);
    const operation = init.headers["x-amz-target"]?.split(".").at(-1) ?? "web";
    operations.push(operation);
    assert.equal(target.hostname.split(".")[1], account === "work" ? "eu-central-1" : "us-east-1");
    assert.equal(init.headers.authorization, `Bearer ksk_fixture-${account}-key`);
    assert.equal(init.headers.tokentype, "API_KEY");
    assert.equal(init.headers["x-amzn-codewhisperer-optout"], "true");
    assert.equal(init.headers["x-amzn-kiro-profile-arn"], undefined);
    const body = JSON.parse(init.body);
    assert.equal(body.profileArn, undefined);
    if (operation === "ListAvailableModels")
      return Response.json({ models: [{ modelId: "auto", supportedInputTypes: ["TEXT", "IMAGE"] }] });
    if (operation === "GenerateAssistantResponse") return new Response(frame("key answer"));
    if (operation === "GetUsageLimits") return Response.json({
      nextDateReset: Date.parse("2099-02-01T00:00:00Z") / 1000,
      usageBreakdownList: [{ resourceType: "CREDIT", unit: "INVOCATIONS", currentUsage: 1, usageLimit: 10 }],
    });
    assert.equal(target.pathname, "/mcp");
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { results: [] } } });
  });
  await kiroExtension(h.pi);
  assert.deepEqual(operations, []);
  assert.deepEqual([...h.providers.keys()], ["kiro-http", "kiro-default-key", "kiro-work-key"]);
  const keyProvider = h.providers.get("kiro-work-key");
  const [auto] = await keyProvider.fetchDynamicModels();
  assert.deepEqual(auto.input, ["text", "image"]);
  const model = { ...auto, provider: "kiro-work-key", api: "kiro-cli-http" };
  const result = await keyProvider.streamSimple(model, { messages: [{ role: "user", content: "hi" }] }).result();
  assert.equal(result.type, "done");
  assert.deepEqual(result.message.content, [{ type: "text", text: "key answer" }]);
  const ctx = { model, isIdle: () => true };
  await h.commands.get("kiro-status").handler("", ctx);
  assert.match(h.messages.at(-1).content, /api-key/);
  assert.doesNotMatch(h.messages.at(-1).content, /Expires/);
  await h.commands.get("kiro-usage").handler("", ctx);
  assert.match(h.messages.at(-1).content, /Monthly credits/);
  await h.commands.get("kiro-profiles").handler("", ctx);
  assert.match(h.messages.at(-1).content, /API keys have no profiles/);
  await h.commands.get("kiro-profile").handler("", ctx);
  assert.match(h.messages.at(-1).content, /API keys have no profiles/);
  await h.tools.get("web_search").execute("call", { query: "kiro" }, undefined, undefined, ctx);
  assert.deepEqual(operations, ["ListAvailableModels", "GenerateAssistantResponse", "GetUsageLimits", "web"]);
  account = "default";
  const config = h.providers.get("kiro-default-key");
  const [defaultAuto] = await config.fetchDynamicModels();
  const defaultModel = { ...defaultAuto, provider: "kiro-default-key", api: "kiro-cli-http" };
  operations.length = 0;
  const defaultResult = await config.streamSimple(defaultModel, { messages: [{ role: "user", content: "hi" }] }).result();
  assert.equal(defaultResult.type, "done");
  await h.commands.get("kiro-usage").handler("", { model: defaultModel });
  assert.match(h.messages.at(-1).content, /Monthly credits/);
  await h.tools.get("web_search").execute("call", { query: "kiro" }, undefined, undefined, { model: defaultModel });
  assert.deepEqual(operations, ["GenerateAssistantResponse", "GetUsageLimits", "web"]);
  await h.commands.get("kiro-accounts").handler("", {});
  assert.match(h.messages.at(-1).content, /kiro-default-key\/… — API key[\s\S]*kiro-work-key\/… — API key/);
  assert.deepEqual(JSON.parse(await readAuthSnapshot({ authFile })), defaultLogin);
});

const usageLimits = (used) => Response.json({
  nextDateReset: Date.parse("2099-02-01T00:00:00Z") / 1000,
  usageBreakdownList: [{ resourceType: "CREDIT", unit: "INVOCATIONS", currentUsage: used, usageLimit: 10 }],
});

test("kiro-http gives a session a profile with credits, fails over on a quota refusal and shares cached usage", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  // The first available profile in account/ARN order wins every random draw.
  t.mock.method(Math, "random", () => 0);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const operation = init.headers["x-amz-target"]?.split(".").at(-1);
    const body = JSON.parse(init.body);
    const profile = body.profileArn ?? init.headers["x-amzn-kiro-profile-arn"];
    calls.push([operation, profile]);
    if (operation === "ListAvailableModels") return Response.json({ models: [{ modelId: "auto", modelName: "Auto" }] });
    if (operation === "GetUsageLimits") return usageLimits(profile === DEFAULT_ARN ? 10 : 5);
    assert.equal(operation, "GenerateAssistantResponse");
    if (profile === TEAM_ARN)
      return Response.json({ __type: "ServiceQuotaExceededException", message: "Monthly quota exhausted" }, { status: 402 });
    return new Response(frame(`answer from ${profile === PERSONAL_ARN ? "personal" : "default"}`));
  });
  const count = (name) => calls.filter(([operation]) => operation === name).length;
  const h = host();
  await kiroExtension(h.pi);
  const pool = h.providers.get("kiro-http");
  assert.deepEqual((await pool.fetchDynamicModels()).map(({ id, name }) => ({ id, name })), [{ id: "auto", name: "Kiro · Auto" }]);
  const model = { id: "auto", provider: "kiro-http", api: "kiro-cli-http" };
  const first = await pool.streamSimple(model, { messages: [{ role: "user", content: "hi" }] }, { sessionId: "one" }).result();
  assert.equal(first.type, "done");
  assert.deepEqual(first.message.content, [{ type: "text", text: "answer from personal" }]);
  assert.equal(first.message.kiroRoute, "kiro-work-personal01");
  assert.deepEqual(first.message.usage.kiroRequests.map(({ provider, httpStatus }) => [provider, httpStatus]),
    [["kiro-work-team02", 402], ["kiro-work-personal01", 200]]);
  // The default profile had no credits; the team profile refused before billing.
  assert.deepEqual(calls.filter(([operation]) => operation === "GenerateAssistantResponse").map(([, arn]) => arn),
    [TEAM_ARN, PERSONAL_ARN]);
  assert.equal(count("GetUsageLimits"), 3);

  const followUp = await pool.streamSimple(model, { messages: [
    { role: "user", content: "hi" }, first.message, { role: "user", content: "again" },
  ] }, { sessionId: "one" }).result();
  assert.equal(followUp.message.kiroRoute, "kiro-work-personal01");
  assert.equal(count("GetUsageLimits"), 3, "a session keeps its profile without asking for usage");

  // Another process shares the usage file, including the recorded refusal.
  const other = host();
  await kiroExtension(other.pi);
  const fresh = await other.providers.get("kiro-http").streamSimple(
    model, { messages: [{ role: "user", content: "new" }] }, { sessionId: "two" },
  ).result();
  assert.equal(fresh.message.kiroRoute, "kiro-work-personal01");
  assert.equal(count("GetUsageLimits"), 3);
  await other.commands.get("kiro-usage").handler("", { model });
  const usage = other.messages.at(-1).content;
  assert.match(usage, /default · Home \(kiro-default-default0001\): 0 of 10 credits remaining/);
  assert.match(usage, /work · Team EU 1 \(kiro-work-team02\): no credits remaining \(Kiro refused a request\)/);
  assert.match(usage, /work · Personal \(kiro-work-personal01\): 5 of 10 credits remaining/);
  assert.equal(count("GetUsageLimits"), 3);
  await other.commands.get("kiro-status").handler("", { model, sessionManager: { getSessionId: () => "two" } });
  assert.match(other.messages.at(-1).content, /This session's account profile: kiro-work-personal01/);
});

test("quota failover and outage recovery cannot each claim a separate generation budget", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "OMP_KIRO_HTTP_RETRY_BASE_MS", "0");
  setEnv(t, "OMP_KIRO_HTTP_MAX_ATTEMPTS", "5");
  setEnv(t, "KIRO_API_KEY", undefined);
  const sends = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const operation = init.headers["x-amz-target"].split(".").at(-1);
    if (operation === "ListAvailableModels") return Response.json({ models: [{ modelId: "auto" }] });
    if (operation === "GetUsageLimits") return usageLimits(5);
    assert.equal(operation, "GenerateAssistantResponse");
    sends.push(JSON.parse(init.body).profileArn);
    if (sends.length === 1) return Response.json({ message: "Monthly quota exhausted" }, { status: 402 });
    return new Response(null, { status: 503 });
  });
  const h = host();
  await kiroExtension(h.pi);
  const result = await h.providers.get("kiro-http").streamSimple(
    { id: "auto", provider: "kiro-http", api: "kiro-cli-http" }, { messages: [{ role: "user", content: "hi" }] },
  ).result();
  assert.equal(result.type, "error");
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0], sends[1]);
  assert.equal(result.error.errorStatus, undefined);
});

test("kiro-http reports the refusal itself when no other profile can take the turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kiro-pool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authFile = join(root, "accounts.sqlite3");
  await saveKiroAuth(workLogin, {
    authFile, account: "work", replacesLogin: true, profiles: [{ arn: PERSONAL_ARN, name: "Personal" }],
  });
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  const operations = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const operation = init.headers["x-amz-target"].split(".").at(-1);
    operations.push(operation);
    if (operation === "ListAvailableModels") return Response.json({ models: [{ modelId: "auto" }] });
    return Response.json({ __type: "ThrottlingException", message: "Limit reached", reason: "MONTHLY_REQUEST_COUNT" }, { status: 429 });
  });
  const h = host();
  await kiroExtension(h.pi);
  const result = await h.providers.get("kiro-http").streamSimple(
    { id: "auto", provider: "kiro-http", api: "kiro-cli-http" }, { messages: [{ role: "user", content: "hi" }] },
  ).result();
  assert.equal(result.type, "error");
  assert.match(result.error.errorMessage, /Kiro HTTP 429 \(ThrottlingException\): Limit reached/);
  // A lone profile needs no usage request; its refusal is never retried.
  assert.deepEqual(operations, ["ListAvailableModels", "GenerateAssistantResponse"]);
});

test("only matching-partition GovCloud profiles become account targets; dead grants stay signed in", async (t) => {
  const { authFile } = await stores(t);
  const govArn = "arn:aws-us-gov:codewhisperer:us-gov-east-1:123456789012:profile/Gov-Team";
  const gov = { ...workLogin, kind: "oidc", provider: "identity-center", region: "us-gov-west-1",
    client_id: "gov-client", client_secret: "gov-secret", profile_arn: govArn };
  await saveKiroAuth(gov, { authFile, account: "work", replacesLogin: true });
  await saveProfileCatalog([{ arn: govArn, name: "Gov team" }, { arn: TEAM_ARN, name: "Foreign" }], {
    authFile, account: "work", credential: gov,
  });
  await saveKiroAuth({ ...defaultLogin, disabled: "invalid_grant" }, { authFile });
  const inventory = await listKiroAccounts({ authFile });
  assert.equal(inventory[0].status.loggedIn, true);
  assert.equal(inventory[0].status.disabled, "invalid_grant");
  const { targets } = kiroAccountTargets(inventory);
  assert.deepEqual(targets.map(({ provider, arn }) => ({ provider, arn })), [
    { provider: "kiro-work-govteam", arn: govArn },
  ]);
});

test("manual discovery publishes live pinned and pooled rows and hydrates only current account cache offline", async (t) => {
  const { authFile } = await stores(t);
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_DISCOVERY", "manual");
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "KIRO_API_KEY", undefined);
  const catalog = new Map([
    [DEFAULT_ARN, { modelId: "default/model", modelName: "Default model" }],
    [PERSONAL_ARN, { modelId: "personal/model", modelName: "Personal model" }],
    [TEAM_ARN, { modelId: "work/live", modelName: "Work live", supportedInputTypes: ["TEXT", "IMAGE"] }],
  ]);
  const calls = [];
  let online = false;
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    assert.equal(online, true, "startup and registry reads must be offline");
    const { profileArn } = JSON.parse(request.body);
    calls.push(profileArn);
    assert.ok(catalog.has(profileArn));
    return Response.json({ models: [catalog.get(profileArn)] });
  });
  const h = host();
  await kiroExtension(h.pi);
  assert.equal(h.providers.size, 4);
  for (const config of h.providers.values()) {
    assert.deepEqual(config.models, []);
    assert.equal(config.fetchDynamicModels, undefined);
  }
  assert.equal(calls.length, 0);

  online = true;
  await h.commands.get("kiro-models").handler("", { hasUI: false });
  assert.deepEqual([...calls].sort(), [...catalog.keys()].sort());
  assert.equal(h.providers.get("kiro-http").models.length, 3);
  assert.deepEqual(h.providers.get("kiro-work-team02").models[0].input, ["text", "image"]);
  assert.match(h.messages.at(-1).content, /work\/live/);

  calls.length = 0;
  await h.commands.get("kiro-models").handler("", {
    hasUI: false, model: { api: "kiro-cli-http", provider: "kiro-work-team02", id: "work/live" },
  });
  assert.deepEqual(calls, [TEAM_ARN]);
  assert.doesNotMatch(h.messages.at(-1).content, /personal\/model|default\/model/);

  online = false;
  const cold = host();
  await kiroExtension(cold.pi);
  assert.equal(cold.providers.get("kiro-work-team02").models[0].id, "work/live");
  assert.equal(cold.providers.get("kiro-http").models.length, 3);
  assert.equal(cold.providers.get("kiro-work-team02").fetchDynamicModels, undefined);

  await saveProfileCatalog([{ arn: TEAM_ARN, name: "Team" }], { authFile, account: "work", credential: workLogin });
  const afterRemoval = host();
  await kiroExtension(afterRemoval.pi);
  assert.equal(afterRemoval.providers.has("kiro-work-personal01"), false);
  assert.deepEqual(afterRemoval.providers.get("kiro-http").models.map(({ id }) => id), ["default/model", "work/live"]);

  // A new login with the exact same assigned ARN must not inherit old rows.
  await saveKiroAuth({ ...workLogin, access_token: "replacement" }, {
    authFile, account: "work", replacesLogin: true, profiles: [{ arn: TEAM_ARN, name: "Team" }],
  });
  const replaced = host();
  await kiroExtension(replaced.pi);
  assert.deepEqual(replaced.providers.get("kiro-work-team02").models, []);
  assert.deepEqual(replaced.providers.get("kiro-http").models.map(({ id }) => id), ["default/model"]);

  await logoutKiroAuth({ authFile });
  const signedOut = host();
  await kiroExtension(signedOut.pi);
  assert.deepEqual(signedOut.providers.get("kiro-http").models, []);
  assert.equal(signedOut.providers.has("kiro-default-default0001"), false);
  assert.deepEqual(calls, [TEAM_ARN]);
});

test("a running picker can resolve a newly cached named route without querying Kiro or changing accounts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kiro-open-picker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authFile = join(root, "accounts.sqlite3");
  setEnv(t, "OMP_KIRO_TRANSPORT", "http");
  setEnv(t, "OMP_KIRO_DISCOVERY", "manual");
  setEnv(t, "OMP_KIRO_MODEL_CATALOG_FILE", undefined);
  setEnv(t, "OMP_KIRO_AUTH_FILE", authFile);
  setEnv(t, "KIRO_API_KEY", undefined);
  const command = "paseo-catalog-" + "a".repeat(32);
  setEnv(t, "PASEO_OMP_CATALOG_COMMAND", command);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected online discovery"); });
  const model = { id: "gpt-shared", name: "Shared model" };
  await saveKiroAuth(defaultLogin, { authFile, replacesLogin: true, profiles: [{ arn: DEFAULT_ARN, name: "Home" }] });
  await saveCachedKiroModels([model], { authFile, profileArn: DEFAULT_ARN, credential: defaultLogin });
  const h = host();
  const hooks = new Map();
  const notifications = [];
  h.pi.on = (name, handler) => hooks.set(name, handler);
  const ctx = {
    mode: "rpc", hasUI: true, isIdle: () => true,
    ui: { notify: text => notifications.push(text) },
    modelRegistry: { find: (provider, id) => {
      const row = h.providers.get(provider)?.models.find(row => row.id === id);
      return row && { ...row, provider };
    } },
  };
  await kiroExtension(h.pi);
  hooks.get("session_start")({}, ctx);
  const pin = "kiro-work-team02";
  assert.equal(h.providers.has(pin), false);
  assert.deepEqual(h.providers.get("kiro-http").models.map(row => row.id), [model.id]);

  // Simulate Settings saving a second account with the same bare model ID.
  const credential = { ...workLogin, profile_arn: TEAM_ARN };
  await saveKiroAuth(credential, {
    authFile, account: "work", replacesLogin: true, profiles: [{ arn: TEAM_ARN, name: "Team" }],
  });
  await saveCachedKiroModels([model], { authFile, account: "work", profileArn: TEAM_ARN, credential });
  const refresh = async (provider, modelId) => {
    const args = Buffer.from(JSON.stringify({ requestId: "fixture", provider, modelId })).toString("base64url");
    await h.commands.get(command).handler(args, ctx);
    return notifications.pop();
  };
  const reply = refreshed => "PASEO_COMMAND_RESULT " + JSON.stringify({ requestId: "fixture", result: { refreshed } });
  assert.equal(await refresh("unrelated", model.id), reply(false));
  assert.equal(h.providers.has(pin), false);
  assert.equal(await refresh(pin, model.id), reply(true));
  assert.equal(await refresh(pin, "absent"), reply(false));
  assert.deepEqual(h.providers.get(pin).models.map(({ id, name }) => ({ id, name })), [
    { id: model.id, name: `Kiro · work · Team · ${model.name}` },
  ]);
  assert.deepEqual(h.providers.get("kiro-http").models.map(row => row.id), [model.id]);
  assert.equal(h.messages.length, 0);
  assert.equal(fetch.mock.callCount(), 0);
});
