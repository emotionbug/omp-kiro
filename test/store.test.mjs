import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  authFilePath, listKiroAccounts, loadKiroAuth, logoutKiroAuth, pinnedKiroAuth,
  readCachedKiroModels, readKiroAuth, readProfileCatalog, saveKiroAuth,
} from "../server/auth.mjs";
import { kiroAccountTargets } from "../server/accounts.mjs";
import { refreshManagedKiroCatalog } from "../server/catalog-refresh.mjs";
import { kiroCatalogAccountId } from "../server/model-catalog.mjs";

const cli = fileURLToPath(new URL("../auth-cli.mjs", import.meta.url));
const run = promisify(execFile);
const arn = "arn:aws:codewhisperer:us-east-1:123456789012:profile/TEAM";
const login = (name) => ({
  kind: "social", provider: "github", access_token: `fixture-access-${name}`, refresh_token: `fixture-refresh-${name}`,
  expires_at: "2999-01-01T00:00:00Z", profile_arn: arn,
});
const profiles = { version: 1, fetchedAt: "2026-01-01T00:00:00Z", profiles: [{ arn, name: "Team" }] };
const models = [{ id: "auto", name: "Auto" }];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "kiro-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "omp-kiro");
  const authFile = authFilePath(undefined, { XDG_CONFIG_HOME: root });
  const named = join(dir, "accounts");
  await mkdir(named, { recursive: true });
  return { dir, named, authFile };
}

function oldFile(path, rows) {
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE credentials (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO credentials (id, value) VALUES (?, ?)");
    for (const [key, row] of Object.entries(rows))
      insert.run(key, typeof row === "string" ? row : JSON.stringify(row));
  } finally {
    db.close();
  }
}

async function inventory(authFile) {
  const { stdout, stderr } = await run(process.execPath, [cli, "accounts", "--json", "--auth-file", authFile], {
    env: { ...process.env, KIRO_API_KEY: "" }, timeout: 5000,
  });
  assert.doesNotMatch(stdout + stderr, /fixture-access|fixture-refresh/);
  return JSON.parse(stdout);
}

test("first access unifies the old default and named logins, retaining only assigned profile caches", async (t) => {
  const { dir, named, authFile } = await fixture(t);
  const original = join(dir, "auth.sqlite3");
  const work = join(named, "work.sqlite3");
  oldFile(original, { active: login("home"), profiles, [`models:${arn}`]: {
    version: 1, accountId: kiroCatalogAccountId(login("home")), models,
  } });
  oldFile(work, { active: login("work"), profiles, [`models:${arn}`]: "not json" });
  assert.equal(authFile, join(dir, "accounts.sqlite3"));
  const [a, b] = await Promise.all([inventory(original), inventory(authFile)]);
  for (const result of [a, b]) {
    assert.deepEqual(result.accounts.map(({ name, authFile }) => [name, authFile]), [["default", authFile], ["work", authFile]]);
    assert.deepEqual(result.targets.map(({ provider }) => provider), ["kiro-default-team", "kiro-work-team"]);
  }
  assert.deepEqual(await readdir(dir), ["accounts.sqlite3"]);
  if (process.platform !== "win32") assert.equal((await stat(authFile)).mode & 0o777, 0o600);
  assert.deepEqual(await readCachedKiroModels({ authFile, profileArn: arn }), models);
  assert.equal(await readCachedKiroModels({ authFile, account: "work", profileArn: arn }), undefined);
  for (const account of ["default", "work"]) {
    const credential = await pinnedKiroAuth({ authFile, account, profileArn: arn, useEnv: false })();
    assert.deepEqual(credential, login(account === "default" ? "home" : account));
  }
  await logoutKiroAuth({ authFile, account: "work" });
  await mkdir(named);
  oldFile(work, { active: login("resurrected"), profiles });
  assert.deepEqual((await inventory(authFile)).targets.map(({ provider }) => provider), ["kiro-default-team"]);
  assert.deepEqual(await readCachedKiroModels({ authFile, profileArn: arn }), models);
});

test("a custom two-column database upgrades in place and imports sibling account files only once", async (t) => {
  const { dir, named } = await fixture(t);
  const custom = join(dir, "personal.db");
  const key = { kind: "api-key", provider: "api-key", access_token: "ksk_fixture", region: "us-east-1" };
  oldFile(custom, { active: key, profiles, refresh_lease: "damaged" });
  oldFile(join(named, "other.sqlite3"), { active: login("other"), profiles });
  const result = await inventory(custom);
  assert.deepEqual(result.targets.map(({ provider }) => provider), ["kiro-default-key", "kiro-other-team"]);
  assert.deepEqual(await readKiroAuth({ authFile: custom }), key);
  assert.equal(await readProfileCatalog({ authFile: custom }), null);
  assert.deepEqual(await readdir(dir), ["personal.db"]);
});

test("corrupt accounts and in-flight refreshes are isolated; a later process retries only missing accounts", async (t) => {
  const { dir, named, authFile } = await fixture(t);
  const old = join(dir, "auth.sqlite");
  const damaged = join(named, "damaged.sqlite3");
  const leased = join(named, "leased.sqlite3");
  const ignored = join(named, "cli.sqlite3");
  oldFile(old, { active: login("home"), profiles: "bad metadata" });
  oldFile(join(named, "ok.sqlite3"), { active: login("ok"), profiles });
  oldFile(leased, { active: login("leased"), profiles, refresh_lease: { owner: "other", expiresAt: Date.now() + 60000 } });
  oldFile(ignored, { active: login("ignored"), profiles });
  await writeFile(damaged, "not a database");
  const warnings = [];
  t.mock.method(console, "warn", (text) => warnings.push(text));
  const accounts = await listKiroAccounts({ authFile });
  assert.deepEqual(accounts.map(({ name }) => name), ["default", "ok"]);
  assert.deepEqual(kiroAccountTargets(accounts).targets.map(({ provider }) => provider), ["kiro-ok-team"]);
  assert.equal((await readKiroAuth({ authFile })).profile_arn, undefined);
  assert.equal(await readProfileCatalog({ authFile }), null);
  assert.equal(existsSync(old), false);
  assert.deepEqual((await readdir(named)).sort(), ["cli.sqlite3", "damaged.sqlite3", "leased.sqlite3"]);
  assert.match(warnings.join(" "), /damaged/);
  assert.doesNotMatch(warnings.join(" "), /fixture-access|fixture-refresh/);
  await logoutKiroAuth({ authFile, account: "ok" });
  oldFile(join(named, "ok.sqlite3"), { active: login("stale"), profiles });
  const db = new DatabaseSync(leased);
  db.exec("DELETE FROM credentials WHERE id='refresh_lease'");
  db.close();
  const result = await inventory(authFile);
  assert.deepEqual(result.targets.map(({ provider }) => provider), ["kiro-leased-team"]);
  assert.equal(existsSync(leased), false);
  assert.equal(existsSync(damaged), true);
  assert.equal(existsSync(ignored), true);
});

test("neither an unrelated auth.sqlite nor a malformed login prevents migration of a named account", async (t) => {
  const { dir, named, authFile } = await fixture(t);
  const unrelated = join(dir, "auth.sqlite");
  const db = new DatabaseSync(unrelated);
  db.exec("CREATE TABLE settings (name TEXT, value TEXT)");
  db.close();
  oldFile(join(dir, "auth.sqlite3"), { active: "null" });
  oldFile(join(named, "unreadable.sqlite3"), { active: "{broken" });
  oldFile(join(named, "good.sqlite3"), { active: login("good"), profiles });
  const { accounts, targets } = await inventory(authFile);
  assert.deepEqual(accounts.map(({ name }) => name), ["good"]);
  assert.deepEqual(targets.map(({ provider }) => provider), ["kiro-good-team"]);
  assert.deepEqual((await readdir(dir)).sort(), ["accounts", "accounts.sqlite3", "auth.sqlite", "auth.sqlite3"]);
  assert.deepEqual(await readdir(named), ["unreadable.sqlite3"]);
});

test("a failed account insert rolls back that login only and never deletes its source", async (t) => {
  const { named, authFile } = await fixture(t);
  await saveKiroAuth(login("home"), { authFile });
  const db = new DatabaseSync(authFile);
  db.exec(`PRAGMA user_version = 0;
    CREATE TRIGGER refuse_profile BEFORE INSERT ON credentials WHEN NEW.account = 'broken' AND NEW.id = 'profiles'
    BEGIN SELECT RAISE(ABORT, 'insert failed'); END;`);
  db.close();
  oldFile(join(named, "broken.sqlite3"), { active: login("broken"), profiles });
  oldFile(join(named, "other.sqlite3"), { active: login("other"), profiles });
  const result = await inventory(authFile);
  assert.deepEqual(result.accounts.map(({ name }) => name), ["default", "other"]);
  assert.deepEqual(await readdir(named), ["broken.sqlite3"]);
});

test("online recovery publishes fully listed regions without stale ARNs or a default", async (t) => {
  const { named, authFile } = await fixture(t);
  for (const name of ["partial", "healthy", "offline", "unavailable"])
    oldFile(join(named, `${name}.sqlite3`), { active: login(name) });
  t.mock.method(console, "warn", () => {});
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const account = request.headers.authorization.split("-").at(-1);
    if (request.headers["x-amz-target"].endsWith("ListAvailableProfiles")) {
      if (account === "offline" || (account === "partial" && url.includes("eu-central-1")))
        return new Response(null, { status: 403 });
      return Response.json({ profiles: [{ arn, profileName: "Team" }] });
    }
    calls.push([account, JSON.parse(request.body).profileArn]);
    if (account === "unavailable") return new Response(null, { status: 503 });
    return Response.json({ models: [{ modelId: "auto", modelName: "Auto" }] });
  });
  const result = await refreshManagedKiroCatalog({ authFile });
  assert.deepEqual(result.providers.map(({ provider }) => provider), ["kiro-http", "kiro-healthy-team", "kiro-partial-team"]);
  assert.deepEqual(calls.sort(), [["healthy", arn], ["partial", arn], ["unavailable", arn]]);
  const partial = { authFile, account: "partial" };
  const catalog = await readProfileCatalog(partial);
  assert.equal(catalog.complete, false);
  assert.deepEqual(catalog.profiles.map((p) => p.arn), [arn]);
  assert.equal((await readKiroAuth(partial)).profile_arn, undefined);
  assert.equal(await readProfileCatalog({ authFile, account: "offline" }), null);
  await assert.rejects(refreshManagedKiroCatalog({ ...partial, profile: "Team" }), /exact assigned ARN/);
  const scoped = await refreshManagedKiroCatalog({ ...partial, profile: arn });
  assert.deepEqual(scoped.providers.map(({ provider }) => provider), ["kiro-partial-team"]);
  assert.equal((await readKiroAuth({ authFile, account: "healthy" })).profile_arn, undefined);
  assert.deepEqual((await listKiroAccounts({ authFile })).map(({ name }) => name), ["healthy", "offline", "partial", "unavailable"]);
});

test("a failed region cannot supply routes through a different region or leak diagnostics", async (t) => {
  const { authFile } = await fixture(t);
  await saveKiroAuth(login("east"), { authFile });
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(line));
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    requests.push(request.headers["x-amz-target"].split(".").at(-1));
    if (url.includes("us-east-1"))
      throw new TypeError("PRIVATE_MESSAGE", { cause: { code: "CERT_HAS_EXPIRED" } });
    return Response.json({ profiles: [{ arn, profileName: "Team" }] });
  });
  await assert.rejects(refreshManagedKiroCatalog({ authFile }), /profile lookup did not complete/);
  assert.deepEqual(requests, ["ListAvailableProfiles", "ListAvailableProfiles"]);
  assert.deepEqual(warnings, ["Kiro: default profiles in us-east-1: TLS verification failed."]);
  assert.deepEqual((await readProfileCatalog({ authFile })).profiles, []);
});

test("a failed page is discarded, a total outage cannot reuse partial results, and the next refresh recovers", async (t) => {
  const { authFile } = await fixture(t);
  const eu = "arn:aws:codewhisperer:eu-central-1:123456789012:profile/EU";
  await saveKiroAuth({ ...login("work"), profile_arn: undefined }, { authFile });
  let outage = "last-page";
  const models = [];
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(line));
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const body = JSON.parse(request.body);
    if (body.profileArn) {
      models.push(body.profileArn);
      return Response.json({ models: [{ modelId: "auto" }] });
    }
    if (outage === "all" || (body.nextToken && outage === "last-page"))
      return new Response("PRIVATE_DENIAL_DETAIL", { status: 403 });
    if (url.includes("us-east-1")) return Response.json({ profiles: [{ arn }] });
    return Response.json(body.nextToken ? { profiles: [] } : { profiles: [{ arn: eu }], nextToken: "next" });
  });
  await refreshManagedKiroCatalog({ authFile });
  assert.deepEqual(models, [arn]);
  assert.deepEqual(warnings, ["Kiro: default profiles in eu-central-1: HTTP 403."]);
  outage = "all";
  await assert.rejects(refreshManagedKiroCatalog({ authFile }), /profile lookup did not complete/);
  assert.deepEqual(models, [arn]);
  outage = null;
  const result = await refreshManagedKiroCatalog({ authFile });
  assert.deepEqual(result.providers.map(({ provider }) => provider), ["kiro-http", "kiro-default-eu", "kiro-default-team"]);
  assert.equal((await readProfileCatalog({ authFile })).complete, true);
  assert.equal((await readKiroAuth({ authFile })).profile_arn, undefined);
});

test("concurrent refreshes are isolated by account even with the same profile ARN", async (t) => {
  const { authFile } = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const stale = (account) => ({ ...login(account), expires_at: "2000-01-01T00:00:00Z" });
  for (const account of ["work", "home"]) await saveKiroAuth(stale(account), { authFile, account });
  const refresh = (account) => loadKiroAuth({ authFile, account, fetchImpl: async (_url, request) => {
    assert.equal(JSON.parse(request.body).refreshToken, stale(account).refresh_token);
    if (account === "work") { entered.resolve(); await release.promise; }
    return Response.json({ accessToken: `new-${account}`, refreshToken: `new-refresh-${account}`, expiresIn: 3600 });
  } });
  const work = refresh("work");
  await entered.promise;
  try {
    assert.equal((await refresh("home")).access_token, "new-home");
    await logoutKiroAuth({ authFile, account: "home" });
  } finally {
    release.resolve();
  }
  assert.equal((await work).access_token, "new-work");
  assert.equal((await readKiroAuth({ authFile, account: "work" })).refresh_token, "new-refresh-work");
  await assert.rejects(readKiroAuth({ authFile, account: "home" }), /Not logged in/);
});
