import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readAuthSnapshot, readProfileCatalog, saveKiroAuth } from "../server/auth.mjs";
import { executeKiroQuery, registerKiroCommands } from "../server/commands.mjs";

function host(options = {}) {
  const commands = new Map();
  const events = new Map();
  const messages = [];
  const selected = [];
  const pi = {
    registerCommand(name, value) {
      commands.set(name, value);
    },
    on(name, handler) {
      events.set(name, handler);
    },
    sendMessage(message, delivery) {
      messages.push({ message, delivery });
    },
    sendUserMessage() {
      throw new Error("Commands must not start model generation");
    },
    async setModel(model) {
      selected.push(model);
      return true;
    },
    ...options,
  };
  const ctx = {
    isIdle: () => true,
    hasUI: false,
    sessionManager: { getSessionId: () => "own-session" },
    modelRegistry: {
      async refreshProvider() {},
      find: (provider, id) => ({ provider, id, api: "kiro-test" }),
    },
  };
  return { pi, ctx, commands, events, messages, selected };
}

test("query commands reject action-only names and invalid arguments", async () => {
  await assert.rejects(executeKiroQuery("kiro-model", "id"), { code: "unknown_command" });
  await assert.rejects(executeKiroQuery("clear"), { code: "unknown_command" });
  await assert.rejects(executeKiroQuery("kiro-status", "logout"), { code: "invalid_arguments" });
});

test("HTTP status reads the explicit managed store without exposing credentials or auto-login", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-commands-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "accounts.sqlite3");
  const signedOut = await executeKiroQuery("kiro-status", "", { transport: "http", authFile });
  assert.match(signedOut.text, /signed out/);
  assert.match(signedOut.text, /omp-kiro login/);
  await saveKiroAuth(
    {
      kind: "social",
      provider: "google",
      access_token: "SECRET-ACCESS",
      refresh_token: "SECRET-REFRESH",
      expires_at: "2000-01-01T00:00:00Z",
    },
    { authFile },
  );
  const expired = await executeKiroQuery("kiro-status", "", { transport: "http", authFile });
  assert.match(expired.text, /expired/);
  assert.match(expired.text, /Refresh credential: available/);
  assert.doesNotMatch(expired.text, /SECRET|profile|@/);
});

test("HTTP model catalog uses configured auth provider and filters IDs and names", async (t) => {
  const authProvider = async () => ({ access_token: "catalog-secret", profile_arn: loginProfile });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, options });
    return Response.json({
      models: [
        { modelId: "one", modelName: "First Model", rateUnit: "Credit", rateMultiplier: 1.5 },
        { modelId: "two", modelName: "Other" },
      ],
    });
  });
  const result = await executeKiroQuery("/kiro-models", "FIRST", {
    transport: "http",
    authProvider,
  });
  assert.equal(result.text, "one — First Model · 1.5× credit rate");
  assert.equal(requests.length, 1);
  assert.match(String(requests[0].url), /management\.us-east-1\.kiro\.dev/);
  assert.match(requests[0].options.headers["x-amz-target"], /ListAvailableModels/);
  assert.doesNotMatch(result.text, /catalog-secret/);
});

test("pooled and manual model listings can filter by zero credit rate without pricing unknown models", async () => {
  const models = async () => [
    { id: "auto", name: "Auto" },
    { id: "sample", name: "Sample", premiumMultiplier: 0 },
  ];
  for (const services of [{ pool: { models } }, { refreshManualModels: models }]) {
    const h = host();
    registerKiroCommands(h.pi, { services });
    const list = h.commands.get("kiro-models");
    await list.handler("0x", h.ctx);
    assert.equal(h.messages.at(-1).message.content, "Kiro models\n\nsample — Sample · 0× credit rate");
    await list.handler("AUTO", h.ctx);
    assert.equal(h.messages.at(-1).message.content, "Kiro models\n\nauto — Auto");
  }
});

test("ACP invalid metadata still closes the connection", async () => {
  let closed = false;
  await assert.rejects(
    executeKiroQuery("kiro-models", "", {
      transport: "acp",
      services: {
        async openKiro() {
          return {
            session: {},
            async close() {
              closed = true;
            },
          };
        },
      },
    }),
    { code: "invalid_catalog" },
  );
  assert.equal(closed, true);
});

test("usage renders reported zero and unknown values distinctly, with explicit account source", async () => {
  const signal = new AbortController().signal;
  const services = {
    async fetchKiroUsage(options) {
      assert.equal(options.authFile, "/explicit/store.sqlite3");
      assert.equal(options.signal, signal);
      return {
        status: "available",
        planLabel: "Free",
        windows: [
          {
            id: "monthly",
            label: "Monthly",
            usedPct: 100,
            remainingPct: 0,
            resetsAt: "2099-01-01T00:00:00Z",
          },
          { id: "unknown", label: "Unknown" },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
        details: [{ id: "overage", label: "Overage", value: "disabled" }],
      };
    },
  };
  const result = await executeKiroQuery("kiro-usage", "", {
    transport: "acp",
    authFile: "/explicit/store.sqlite3",
    signal,
    services,
  });
  assert.match(result.text, /may differ from Kiro CLI login/);
  assert.match(result.text, /Monthly: 100% used; 0% remaining; resets/);
  assert.match(result.text, /Unknown: quota not reported/);
  assert.match(result.text, /Credits \(credits\): 0 remaining/);
  assert.match(result.text, /Overage: disabled/);
});

test("upstream failures are actionable and never echo arbitrary service text", async () => {
  const services = {
    async fetchKiroUsage() {
      throw Object.assign(new Error("Bearer SECRET user@example.com arn:profile"), { status: 401 });
    },
  };
  await assert.rejects(
    executeKiroQuery("kiro-usage", "", { transport: "http", services }),
    (error) => {
      assert.equal(error.code, "auth_required");
      assert.match(error.message, /omp-kiro login/);
      assert.doesNotMatch(error.message, /SECRET|example|arn:/);
      return true;
    },
  );
});

test("cancellation prevents work and propagates through an active ACP metadata handshake", async () => {
  const cancelled = AbortSignal.abort();
  await assert.rejects(executeKiroQuery("kiro", "", { signal: cancelled }), { name: "AbortError" });
  const controller = new AbortController();
  let closed = false;
  const services = {
    async openKiro() {
      controller.abort();
      return {
        session: {},
        async close() {
          closed = true;
        },
      };
    },
  };
  await assert.rejects(
    executeKiroQuery("kiro-models", "", { transport: "acp", services, signal: controller.signal }),
    { name: "AbortError" },
  );
  assert.equal(closed, true);
});

test("host session shutdown cancels in-flight metadata requests", async () => {
  const h = host();
  let started;
  let activeSignal;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const services = {
    async fetchKiroUsage({ signal }) {
      activeSignal = signal;
      started();
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    },
  };
  registerKiroCommands(h.pi, { transport: "http", services });
  const request = h.commands.get("kiro-usage").handler("", h.ctx);
  await ready;
  h.events.get("session_shutdown")();
  await request;
  assert.equal(activeSignal.aborted, true);
  assert.equal(activeSignal.reason.name, "AbortError");
});

test("usage typed authentication and lifecycle errors retain actionable semantics", async () => {
  for (const code of ["AUTH_REQUIRED", "AUTH_INVALID", "AUTH_EXPIRED"]) {
    await assert.rejects(
      executeKiroQuery("kiro-usage", "", {
        transport: "http",
        services: {
          async fetchKiroUsage() {
            throw Object.assign(new Error("Do not echo this service response"), { code });
          },
        },
      }),
      (error) => {
        assert.equal(error.code, "auth_required");
        assert.match(error.message, /omp-kiro login/);
        assert.doesNotMatch(error.message, /service response/);
        return true;
      },
    );
  }
  await assert.rejects(
    executeKiroQuery("kiro-usage", "", {
      transport: "http",
      services: {
        async fetchKiroUsage() {
          throw Object.assign(new Error(), { code: "TIMEOUT" });
        },
      },
    }),
    { code: "request_timeout" },
  );
  await assert.rejects(
    executeKiroQuery("kiro-usage", "", {
      transport: "http",
      services: {
        async fetchKiroUsage() {
          throw Object.assign(new Error(), { code: "CANCELLED" });
        },
      },
    }),
    { name: "AbortError" },
  );
});

test("HTTP catalog loads the explicitly selected store without changing environment", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-command-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "chosen.sqlite3");
  await saveKiroAuth(
    {
      kind: "social",
      provider: "github",
      access_token: "chosen-store-secret",
      expires_at: "2099-01-01T00:00:00Z",
      profile_arn: loginProfile,
    },
    { authFile, replacesLogin: true, profiles: [{ arn: loginProfile, name: "Chosen" }] },
  );
  const before = process.env.OMP_KIRO_AUTH_FILE;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.headers.authorization, "Bearer chosen-store-secret");
    assert.equal(JSON.parse(options.body).profileArn, loginProfile);
    return Response.json({ models: [{ modelId: "chosen-id", modelName: "Chosen model" }] });
  });
  const result = await executeKiroQuery("kiro-models", "", { transport: "http", authFile });
  assert.equal(result.text, "chosen-id — Chosen model");
  assert.equal(process.env.OMP_KIRO_AUTH_FILE, before);
  assert.doesNotMatch(result.text, /chosen-store-secret/);
});

const verification = {
  deviceCode: "device-token-never-show",
  userCode: "USE-THIS",
  verificationUri: "https://app.kiro.dev/account/device",
  verificationUriComplete: "https://app.kiro.dev/account/device?user_code=USE-THIS&secret=never-echo",
  expiresInMilliseconds: 30_000,
  intervalInMilliseconds: 1,
};
const loginProfile = "arn:aws:codewhisperer:us-east-1:123456789012:profile/assigned";

async function loginCommand(t, { provider = "Google", onConsent, onCode, onWaiting, onLogin } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-login-command-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "accounts.sqlite3");
  const work = { authFile, account: "work" };
  const h = host();
  const uiLog = [];
  h.ctx.hasUI = true;
  h.ctx.model = undefined;
  h.ctx.ui = {
    async select(title, options, { signal }) {
      if (title.startsWith("Choose the local")) return "New named account…";
      if (title.startsWith("Choose the Kiro")) return provider;
      if (title.startsWith("Waiting")) {
        if (onWaiting) return onWaiting(signal);
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      assert.fail(`Unexpected selection: ${title} (${options.length} options)`);
    },
    async input(title) {
      if (title.startsWith("New Kiro account")) return "work";
      if (title.includes("portal URL")) return "https://example.awsapps.com/start";
      if (title.includes("issuer region")) return "us-east-1";
      assert.fail(`Unexpected input: ${title}`);
    },
    async confirm(title, message, { signal }) {
      uiLog.push({ title, message });
      if (title === "Authorize Kiro sign-in?") return onConsent ? onConsent() : true;
      assert.equal(title, "Kiro device verification");
      return onCode ? onCode(signal) : true;
    },
    notify(message) { uiLog.push({ message }); },
  };
  registerKiroCommands(h.pi, { authFile, services: { onLogin } });
  return { ...h, authFile, work, uiLog, run: (args = "") => h.commands.get("kiro-login").handler(args, h.ctx) };
}

test("model-free HTTP sign-in uses only native device dialogs and atomically commits the named store", async (t) => {
  let consented = false;
  let refreshed;
  const h = await loginCommand(t, { provider: "GitHub", onConsent() {
    consented = true;
    return true;
  }, async onLogin(account, registry, signal) {
    assert.equal(account, "work");
    assert.equal(registry, h.ctx.modelRegistry);
    assert.equal(signal.aborted, false);
    assert.equal(JSON.parse(await readAuthSnapshot(h.work)).access_token, "access-token-never-show");
    assert.equal((await readProfileCatalog(h.work)).profiles[0].arn, loginProfile);
    refreshed = true;
  } });
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(consented, true, "no network before the explicit confirmation");
    const endpoint = new URL(url);
    paths.push(endpoint.pathname);
    if (endpoint.pathname === "/oauth/device/authorization") {
      assert.equal(JSON.parse(init.body).loginProvider, "Github");
      return Response.json(verification);
    }
    if (endpoint.pathname === "/oauth/device/poll")
      return Response.json({ accessToken: "access-token-never-show", refreshToken: "refresh-token-never-show", expiresIn: 3600 });
    assert.match(endpoint.hostname, /^management\./);
    return Response.json({ profiles: [{ arn: loginProfile, profileName: "Assigned" }] });
  });
  await h.run();
  assert.equal(refreshed, true);
  assert.deepEqual(paths, ["/oauth/device/authorization", "/oauth/device/poll", "/", "/"]);
  assert.equal(await readAuthSnapshot({ authFile: h.authFile }), null);
  assert.deepEqual(h.messages, [], "device codes/results do not enter conversation messages");
  assert.deepEqual(h.selected, [], "login does not change the session model");
  assert.match(h.uiLog[1].message, /https:\/\/app\.kiro\.dev\/account\/device.*USE-THIS/);
  assert.doesNotMatch(JSON.stringify(h.uiLog), /never-show|never-echo/);
  assert.match(h.uiLog.at(-1).message, /sign-in saved for work/);
  const acp = host();
  registerKiroCommands(acp.pi, { transport: "acp" });
  assert.equal(acp.commands.has("kiro-login"), false);
});

test("declined consent, unexpected arguments and cancellation do not write credentials", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json(verification);
  });
  const refusal = await loginCommand(t, { onConsent: () => false });
  await refusal.run("misplaced-secret-should-not-echo");
  assert.doesNotMatch(JSON.stringify(refusal.uiLog), /misplaced-secret/);
  await refusal.run();
  assert.equal(calls, 0);
  assert.equal(await readAuthSnapshot(refusal.work), null);
  const cancelled = await loginCommand(t, { onWaiting: () => "Cancel sign-in" });
  await cancelled.run();
  assert.equal(calls, 1);
  assert.equal(await readAuthSnapshot(cancelled.work), null);
  assert.match(cancelled.uiLog.at(-1).message, /cancelled/);
});

test("session shutdown aborts an open verification dialog, even if a host does not resolve it", async (t) => {
  const shown = Promise.withResolvers();
  const h = await loginCommand(t, { onCode(signal) {
    shown.resolve(signal);
    return new Promise(() => {});
  } });
  t.mock.method(globalThis, "fetch", async () => Response.json(verification));
  const login = h.run();
  const signal = await shown.promise;
  h.events.get("session_shutdown")();
  await login;
  assert.equal(signal.aborted, true);
  assert.equal(await readAuthSnapshot(h.work), null);
});

test("Identity Center uses the AWS device flow, and a concurrent replacement wins the credential commit", async (t) => {
  const h = await loginCommand(t, { provider: "AWS IAM Identity Center", async onCode() {
    await saveKiroAuth({
      kind: "social", provider: "google", access_token: "other-login", expires_at: "2999-01-01T00:00:00Z",
    }, { ...h.work, replacesLogin: true });
    return true;
  } });
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const endpoint = new URL(url);
    paths.push(endpoint.pathname);
    if (endpoint.pathname === "/client/register") {
      assert.equal(endpoint.host, "oidc.us-east-1.amazonaws.com");
      return Response.json({ clientId: "fixture-client", clientSecret: "device-token-never-show" });
    }
    if (endpoint.pathname === "/device_authorization") {
      assert.equal(JSON.parse(init.body).startUrl, "https://example.awsapps.com/start");
      return Response.json({
        userCode: "USE-THIS", deviceCode: "device-token-never-show",
        verificationUri: "https://example.awsapps.com/start/#/device",
        expiresIn: 30, interval: 1,
      });
    }
    if (endpoint.pathname === "/token")
      return Response.json({ accessToken: "access-token-never-show", refreshToken: "refresh-token-never-show", expiresIn: 3600 });
    return Response.json({ profiles: [{ arn: loginProfile, profileName: "Assigned" }] });
  });
  await h.run();
  assert.deepEqual(paths, ["/client/register", "/device_authorization", "/token", "/", "/"]);
  assert.match(h.uiLog[1].message, /start\/#\/device/);
  assert.match(h.uiLog.at(-1).message, /newer login or logout was preserved/i);
  assert.equal(JSON.parse(await readAuthSnapshot(h.work)).access_token, "other-login");
  assert.equal(await readProfileCatalog(h.work), null);
});

test("an expired device dialog is closed and cannot commit or start polling", async (t) => {
  const h = await loginCommand(t, { onCode: () => new Promise(() => {}) });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ ...verification, expiresInMilliseconds: 15 });
  });
  await h.run();
  assert.equal(calls, 1);
  assert.equal(await readAuthSnapshot(h.work), null);
  assert.match(h.uiLog.at(-1).message, /timed out/);
});
