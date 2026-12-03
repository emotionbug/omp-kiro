import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { kiroAccountAuthFile } from "../server/accounts.mjs";
import { readCachedKiroModels, readKiroAuth, saveKiroAuth } from "../server/auth.mjs";
const run = promisify(execFile);
const entry = fileURLToPath(new URL("../auth-cli.mjs", import.meta.url));

test("standalone status and logout use the selected store without a Kiro executable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-auth-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "auth.sqlite3");
  const credential = {
    kind: "social",
    provider: "google",
    access_token: "never-print-this-access",
    refresh_token: "never-print-this-refresh",
    expires_at: "2099-01-01T00:00:00Z",
  };
  await saveKiroAuth(credential, { authFile });
  const options = { env: { ...process.env, PATH: "/no-kiro-cli" }, timeout: 10000 };
  const before = await run(
    process.execPath,
    [entry, "auth", "status", "--auth-file", authFile, "--json"],
    options,
  );
  assert.deepEqual(JSON.parse(before.stdout), {
    loggedIn: true,
    authFile,
    kind: "social",
    provider: "google",
    expiresAt: credential.expires_at,
    expired: false,
    refreshable: true,
  });
  assert.ok(!before.stdout.includes(credential.access_token));
  assert.ok(!before.stdout.includes(credential.refresh_token));
  await run(process.execPath, [entry, "auth", "logout", "--auth-file", authFile], options);
  const after = await run(
    process.execPath,
    [entry, "auth", "status", "--auth-file", authFile, "--json"],
    options,
  );
  assert.deepEqual(JSON.parse(after.stdout), { loggedIn: false, authFile });
});

test("a new machine reports signed-out status without creating credential data", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-auth-empty-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "new-machine", "auth.sqlite3");
  const result = await run(
    process.execPath,
    [entry, "auth", "status", "--auth-file", authFile, "--json"],
    { timeout: 10000 },
  );
  assert.deepEqual(JSON.parse(result.stdout), { loggedIn: false, authFile });
});

test(
  "installed symlink entry executes authentication status",
  { skip: process.platform === "win32" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "omp-kiro-auth-bin-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const bin = join(directory, "omp-kiro");
    const authFile = join(directory, "empty.sqlite3");
    await symlink(entry, bin);
    const result = await run(
      process.execPath,
      [bin, "auth", "status", "--auth-file", authFile, "--json"],
      { timeout: 10000 },
    );
    assert.deepEqual(JSON.parse(result.stdout), { loggedIn: false, authFile });
  },
);

test("standalone API-key login reads stdin and never prints the key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-api-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "auth.sqlite3");
  const env = { ...process.env, KIRO_API_KEY: "", KIRO_API_REGION: "eu-central-1" };
  const preload = "data:text/javascript,globalThis.fetch=()=>{throw new Error('unexpected request')}";
  const key = "ksk_fixture-not-a-real-key";
  const args = ["--import", preload, entry, "login", "--provider", "api-key",
    "--account", "work", "--auth-file", authFile, "--region", "us-east-1"];
  const child = run(process.execPath, args, { env, timeout: 10000 });
  child.child.stdin.end(`${key}\n`);
  const { stdout, stderr } = await child;
  const output = stdout + stderr;
  assert.ok(!output.includes(key));
  assert.match(output, /kiro-work-key\/auto/);
  const workFile = join(directory, "accounts", "work.sqlite3");
  assert.deepEqual(await readKiroAuth({ authFile: workFile }), {
    kind: "api-key", provider: "api-key", access_token: key, region: "us-east-1",
  });
  const options = { env, timeout: 10000 };
  const status = await run(process.execPath, [entry, "auth", "status", "--account", "work",
    "--auth-file", authFile, "--json"], options);
  assert.equal(JSON.parse(status.stdout).kind, "api-key");
  assert.equal(JSON.parse(status.stdout).expiresAt, undefined);
  assert.ok(!status.stdout.includes(key));
  await assert.rejects(run(process.execPath, [...args, `--key=${key}`], options), (error) => {
    assert.match(error.stderr, /Invalid authentication options/);
    assert.ok(!error.stderr.includes(key));
    return true;
  });
});

test("login outside a terminal requires an account name and writes nothing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "omp-kiro-login-account-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "auth.sqlite3");
  const preload = "data:text/javascript,globalThis.fetch=()=>{throw new Error('unexpected request')}";
  const env = { ...process.env, KIRO_API_KEY: "" };
  for (const command of [["login", "--provider", "api-key"], ["auth", "import-cli"]]) {
    const child = run(process.execPath, ["--import", preload, entry, ...command, "--auth-file", authFile], { env, timeout: 10000 });
    child.child.stdin.end("ksk_fixture-not-a-real-key\n");
    await assert.rejects(child, (error) => {
      assert.match(error.stderr, /named account: pass --account <name>/);
      return true;
    });
  }
  const status = await run(process.execPath, [entry, "auth", "status", "--auth-file", authFile, "--json"], { env, timeout: 10000 });
  assert.equal(JSON.parse(status.stdout).loggedIn, false);
});

test("standalone live refresh writes per-profile cache and offers scoped and OMP-shaped JSON", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omp-kiro-cli-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authFile = join(dir, "auth.sqlite3");
  const workFile = kiroAccountAuthFile("work", { authFile });
  const arn = "arn:aws:codewhisperer:eu-central-1:123456789012:profile/CLI-Work";
  const key = "stored-refresh-never-echo";
  const env = { ...process.env, OMP_KIRO_AUTH_FILE: authFile, OMP_KIRO_DISCOVERY: "manual", KIRO_API_KEY: "" };
  const noNetwork = "data:text/javascript,globalThis.fetch=()=>{throw new Error('unexpected request')}";
  const refresh = (preload, ...args) => run(process.execPath, ["--import", preload, entry, "models", ...args],
    { env, timeout: 4000 });
  assert.deepEqual(JSON.parse((await refresh(noNetwork, "--omp-json")).stdout), []);
  await saveKiroAuth({
    kind: "social", provider: "github", profile_arn: arn, access_token: "stored-access-never-echo",
    refresh_token: key, expires_at: "2999-01-01T00:00:00Z",
  }, { authFile: workFile, replacesLogin: true, profiles: [{ arn, name: "Work team" }] });
  const preload = "data:text/javascript," + encodeURIComponent(`
    globalThis.fetch = async (url, request) => {
      if (new URL(url).hostname !== "management.eu-central-1.kiro.dev" ||
          JSON.parse(request.body).profileArn !== "${arn}") throw new Error("wrong route");
      return Response.json({ models: [{ modelId: "service/model", modelName: "Actual model" }] });
    };
  `);
  const grouped = await refresh(preload, "--account", "work", "--profile", "Work team", "--json");
  assert.doesNotMatch(grouped.stdout + grouped.stderr, /never-echo/);
  const { account, providers } = JSON.parse(grouped.stdout);
  assert.equal(account, "work");
  assert.deepEqual(providers.map(({ provider, models }) => [provider, models[0].id]),
    [["kiro-work-cliwork", "service/model"]]);
  const cached = await readCachedKiroModels({ authFile: workFile, profileArn: arn });
  assert.deepEqual(cached, [{ id: "service/model", name: "Actual model" }]);
  const native = JSON.parse((await refresh(preload, "--omp-json")).stdout);
  assert.deepEqual(native.map(({ provider, id, api }) => [provider, id, api]),
    [["kiro-http", "service/model", "kiro-cli-http"], ["kiro-work-cliwork", "service/model", "kiro-cli-http"]]);
  const failure = "data:text/javascript,globalThis.fetch=()=>new Response('secret-do-not-log',{status:403})";
  await assert.rejects(refresh(failure, "--omp-json"), (error) => {
    assert.equal(error.stdout, "");
    assert.doesNotMatch(error.stderr, /secret-do-not-log/);
    return true;
  });
});
