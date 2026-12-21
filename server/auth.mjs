import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_ACCOUNT, validateKiroAccount } from "./accounts.mjs";
import { openDatabase, openStore, STORE_NAME, storePath } from "./store.mjs";
import { refreshSocial } from "./social-login.mjs";
import { isKiroOidcRegion, refreshOidc } from "./oidc-login.mjs";
import { kiroCatalogAccountId, validateKiroModelRows } from "./model-catalog.mjs";
import { abortableRequest, defaultFetch, fetchWithRetry } from "./network.mjs";
import {
  KIRO_BOOTSTRAP_REGIONS, isKiroRegion, kiroCliServiceHeaders, kiroEndpoint, kiroProfileRegions,
  parseKiroProfileArn,
} from "./wire.mjs";

const refreshing = new Map();
const apiKeySources = new WeakMap();
const ACTIVE = "active";
const PROFILES = "profiles";
const MODEL_CACHE_PREFIX = "models:";
const MAX_MODEL_CACHE_BYTES = 4 * 1024 * 1024;
const REFRESH_LEASE = "refresh_lease";
const LEASE_MS = 30_000;
const LEASE_POLL_MS = 50;
const LEASE_RENEW_MS = 5_000;
const REFRESH_SKEW_MS = 60_000;
const MANAGEMENT_TIMEOUT_MS = 10_000;
const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_credential", "invalid_region", "login_expired", "registration_expired", "missing_refresh_state",
]);

export class KiroAuthError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "KiroAuthError";
    if (code) this.code = code;
  }
}

export function authFilePath(value, env = process.env) {
  value ??= env.OMP_KIRO_AUTH_FILE;
  if (value) {
    if (!isAbsolute(value)) throw new KiroAuthError("OMP_KIRO_AUTH_FILE must be an absolute path.");
    return storePath(value);
  }
  const config = env.XDG_CONFIG_HOME;
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
  const root = config && isAbsolute(config) ? config : join(home, ".config");
  return join(root, "omp-kiro", STORE_NAME);
}

// A broken derived row must not cost the user a valid login. Never infer a
// profile assignment from the old selection, even when it was the only one.
function prepareLegacy(rows) {
  const active = JSON.parse(rows.get(ACTIVE));
  if (active?.kind === "logged-out") {
    rows.clear();
    rows.set(ACTIVE, JSON.stringify(active));
    return;
  }
  const credential = validateCredential(active);
  const catalog = credential.kind !== "api-key" && parseProfileCatalog(rows.get(PROFILES) ?? null);
  if (!catalog) rows.delete(PROFILES);
  const assigned = new Set();
  if (catalog) {
    const regions = kiroProfileRegions(credential);
    for (const { arn, region } of catalog.profiles)
      if (regions.includes(region)) assigned.add(arn);
  }
  if (!assigned.has(credential.profile_arn)) delete credential.profile_arn;
  validateRoute(credential);
  // Catalog writes compare the serialized credential to the current row.
  rows.set(ACTIVE, JSON.stringify(credential));
  for (const [key, raw] of rows) {
    if (!key.startsWith(MODEL_CACHE_PREFIX)) continue;
    const route = key.slice(MODEL_CACHE_PREFIX.length);
    const isKey = credential.kind === "api-key";
    try {
      if ((isKey ? route === "api-key" : assigned.has(route)) &&
          cachedModels(raw, credential, isKey ? undefined : route)) continue;
    } catch { /* Rebuild malformed model metadata on the next discovery. */ }
    rows.delete(key);
  }
}

function accountStore(authFile, write = false) {
  try {
    return openStore(authFile, write, prepareLegacy);
  } catch {
    throw new KiroAuthError("Cannot open Kiro account storage; check the database, permissions and Node >=22.13 or Bun.");
  }
}

function isApiKey(key) {
  return typeof key === "string" && /^ksk_[!-~]+$/.test(key);
}

function apiKeyCredential(key, region) {
  const token = typeof key === "string" ? key.trim() : key;
  if (!isApiKey(token))
    throw new KiroAuthError("Kiro API keys must use the ksk_… format.");
  if (region !== undefined && !isKiroRegion(region))
    throw new KiroAuthError("Use a valid AWS region for the Kiro API key (KIRO_API_REGION).");
  return {
    kind: "api-key", provider: "api-key", access_token: token,
    ...(region === undefined ? {} : { region }),
  };
}

function envCredential(account, useEnv, env) {
  if (account === DEFAULT_ACCOUNT && useEnv && env.KIRO_API_KEY !== undefined && env.KIRO_API_KEY !== "")
    return apiKeyCredential(env.KIRO_API_KEY, env.KIRO_API_REGION);
  return null;
}

/** Resolve an API-key region without persisting the key or disclosing probe errors. */
export async function resolveKiroApiKeyCredential(key, {
  region, env = process.env, fetchImpl = defaultFetch, signal,
} = {}) {
  signal?.throwIfAborted();
  const credential = apiKeyCredential(key, region === undefined ? env.KIRO_API_REGION : region);
  if (credential.region) return credential;
  const timeout = AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS);
  const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const hits = await Promise.all(KIRO_BOOTSTRAP_REGIONS.map(async (candidate) => {
    try {
      const found = await fetchWithRetry(fetchImpl, kiroEndpoint({ ...credential, region: candidate }, "management"), {
        method: "POST",
        redirect: "error",
        signal: probeSignal,
        headers: kiroCliServiceHeaders("ListAvailableModels", credential.access_token),
        body: JSON.stringify({ origin: "KIRO_CLI" }),
      }, {
        retry: { maxAttempts: 1 },
        idleTimeoutMs: MANAGEMENT_TIMEOUT_MS,
        retryNetwork: false,
        retryStatus: () => false,
        async consume(response) {
          if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            return false;
          }
          const data = await response.json();
          return data !== null && typeof data === "object" && !Array.isArray(data);
        },
      });
      return found ? candidate : undefined;
    } catch {
      return undefined;
    }
  }));
  signal?.throwIfAborted();
  const matches = hits.filter(Boolean);
  if (matches.length !== 1)
    throw new KiroAuthError("Kiro API key did not resolve to one region; set KIRO_API_REGION to the key's AWS region.");
  return { ...credential, region: matches[0] };
}

function profileArnFor(credential, arn, routable = true) {
  const profile = parseKiroProfileArn(arn);
  const regions = kiroProfileRegions(credential);
  const supported = profile && (routable ? regions.includes(profile.region) :
    isKiroOidcRegion(profile.region) && regions[0].startsWith("us-gov-") === profile.region.startsWith("us-gov-"));
  if (!supported) throw new KiroAuthError("Kiro HTTP does not support this account profile ARN or region.");
  return profile;
}

function validateRoute(credential) {
  if (credential.kind === "oidc" && (
    !isKiroOidcRegion(credential.region) ||
    (credential.provider === "builder-id" && credential.region !== "us-east-1")
  )) throw new KiroAuthError("Unsupported AWS SSO OIDC issuer region; sign in again.");
  if (credential.profile_arn !== undefined) profileArnFor(credential, credential.profile_arn);
  return credential;
}

function disabledCredential() {
  return new KiroAuthError(
    "Kiro login can no longer be refreshed; sign in again with omp-kiro login.",
    "credential_disabled",
  );
}

function changedCredential() {
  return new KiroAuthError(
    "Kiro login changed during authentication or refresh; the newer login/logout was preserved.",
    "credential_changed",
  );
}

function validateCredential(value) {
  if (!value || typeof value !== "object" || value.kind === "logged-out") {
    throw new KiroAuthError("Not logged in. Run omp-kiro login for the HTTP transport.");
  }
  if (value.disabled !== undefined && (typeof value.disabled !== "string" || !value.disabled))
    throw new KiroAuthError("Invalid managed credential record; run omp-kiro login again.");
  if (value.kind === "api-key" && value.provider === "api-key") {
    if (!isApiKey(value.access_token) || !isKiroRegion(value.region) || value.disabled !== undefined ||
        value.profile_arn !== undefined || value.expires_at !== undefined || value.refresh_token !== undefined)
      throw new KiroAuthError("Invalid stored Kiro API key; configure the key and its region again.");
    return value;
  }
  const social = value.kind === "social" && ["google", "github"].includes(value.provider);
  const oidc = value.kind === "oidc" && ["builder-id", "identity-center"].includes(value.provider);
  if (!social && !oidc)
    throw new KiroAuthError("Unsupported managed Kiro login type; run omp-kiro login again.");
  if (
    typeof value.access_token !== "string" ||
    !value.access_token ||
    !Number.isFinite(Date.parse(value.expires_at))
  ) {
    throw new KiroAuthError("Incomplete managed Kiro credentials; run omp-kiro login again.");
  }
  // Check refresh state under the lease so terminal failures disable only the affected grant.
  return value;
}

function readRow(id, { authFile, account, signal }, relatedId, includeProfiles = false) {
  signal?.throwIfAborted();
  validateKiroAccount(account);
  const db = accountStore(authFile);
  if (!db) return null;
  try {
    if (relatedId === undefined)
      return db.prepare("SELECT value FROM credentials WHERE account = ? AND id = ?").get(account, id)?.value ?? null;
    return db.prepare(`SELECT (SELECT value FROM credentials WHERE account = ? AND id = ?) AS value,
        (SELECT value FROM credentials WHERE account = ? AND id = ?) AS related
        ${includeProfiles ? ", (SELECT value FROM credentials WHERE account = ? AND id = ?) AS profiles" : ""}`)
      .get(account, id, account, relatedId, ...(includeProfiles ? [account, PROFILES] : []));
  } finally {
    db.close();
  }
}

export async function readAuthSnapshot({ authFile = authFilePath(), account = DEFAULT_ACCOUNT, signal } = {}) {
  return readRow(ACTIVE, { authFile, account, signal });
}

function parseCredential(raw, { allowSignedOut = false, allowDisabled = false } = {}) {
  let credential;
  try {
    credential = raw === null ? null : JSON.parse(raw);
  } catch {
    throw new KiroAuthError("Invalid managed credential record; run omp-kiro login again.");
  }
  if (allowSignedOut && (credential === null || credential.kind === "logged-out")) return null;
  credential = validateCredential(credential);
  if (credential.disabled && !allowDisabled) throw disabledCredential();
  return credential;
}

// Usage-source fetches must never rotate or persist a credential.
export async function readKiroAuth({
  authFile = authFilePath(), account = DEFAULT_ACCOUNT, useEnv = authFile === authFilePath(), env = process.env, signal,
} = {}) {
  signal?.throwIfAborted();
  return envCredential(account, useEnv, env) ?? validateRoute(parseCredential(await readAuthSnapshot({ authFile, account, signal })));
}

function writeActive(db, account, value, expectedRaw) {
  const result = expectedRaw === null
    ? db.prepare("INSERT OR IGNORE INTO credentials (account, id, value) VALUES (?, ?, ?)").run(account, ACTIVE, value)
    : expectedRaw !== undefined
      ? db.prepare("UPDATE credentials SET value = ? WHERE account = ? AND id = ? AND value = ?")
        .run(value, account, ACTIVE, expectedRaw)
      : db.prepare(
        "INSERT INTO credentials (account, id, value) VALUES (?, ?, ?) ON CONFLICT(account, id) DO UPDATE SET value = excluded.value",
      ).run(account, ACTIVE, value);
  if (Number(result.changes) !== 1) throw changedCredential();
}

function replaceLogin(db, account, value, expectedRaw, profileCatalog) {
  db.exec("BEGIN IMMEDIATE");
  try {
    writeActive(db, account, value, expectedRaw);
    // Clear only this login's profile list, model rows and lease.
    db.prepare("DELETE FROM credentials WHERE account = ? AND id <> ?").run(account, ACTIVE);
    if (profileCatalog !== undefined)
      db.prepare("INSERT INTO credentials (account, id, value) VALUES (?, ?, ?)").run(account, PROFILES, profileCatalog);
    db.exec("COMMIT");
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export async function saveKiroAuth(
  credential,
  { authFile = authFilePath(), account = DEFAULT_ACCOUNT, expectedRaw, signal, replacesLogin = false, profiles, profilesComplete = true } = {},
) {
  signal?.throwIfAborted();
  validateKiroAccount(account);
  validateRoute(validateCredential(credential));
  const value = JSON.stringify(credential);
  const db = accountStore(authFile, true);
  try {
    if (replacesLogin) replaceLogin(db, account, value, expectedRaw,
      profiles === undefined ? undefined : profileCatalogValue(profiles, profilesComplete));
    else writeActive(db, account, value, expectedRaw);
    return credential;
  } finally {
    db.close();
  }
}

function modelCacheKey(profileArn, fromEnv) {
  return MODEL_CACHE_PREFIX + (fromEnv ? "env" : profileArn ?? "api-key");
}

function modelCacheAccountId(credential, profileArn) {
  return kiroCatalogAccountId(profileArn ? { ...credential, profile_arn: profileArn } : credential);
}

function ownsModelRoute(credential, profileArn, rawProfiles) {
  if (!profileArn) return credential.kind === "api-key";
  if (credential.kind === "api-key") return false;
  profileArnFor(credential, profileArn);
  return parseProfileCatalog(rawProfiles)?.profiles.some(({ arn }) => arn === profileArn) ?? false;
}

function cachedModels(raw, credential, profileArn) {
  if (!raw || Buffer.byteLength(raw) > MAX_MODEL_CACHE_BYTES) return undefined;
  const cached = JSON.parse(raw);
  if (cached?.version !== 1 || cached.accountId !== modelCacheAccountId(credential, profileArn))
    return undefined;
  return validateKiroModelRows(cached.models);
}

/** Read only the model metadata for this currently usable route. Never refresh auth. */
export async function readCachedKiroModels({ authFile, account = DEFAULT_ACCOUNT, profileArn, useEnv, signal }) {
  const fromEnv = envCredential(account, useEnv, process.env);
  const key = modelCacheKey(profileArn, fromEnv);
  const row = readRow(ACTIVE, { authFile, account, signal }, key, Boolean(profileArn));
  if (!row?.related) return undefined;
  try {
    const credential = fromEnv ?? validateRoute(parseCredential(row.value));
    if (!ownsModelRoute(credential, profileArn, row.profiles)) return undefined;
    return cachedModels(row.related, credential, profileArn);
  } catch {
    // Invalid or stale metadata is a cache miss, never a replacement model.
    return undefined;
  }
}

/** Persist discovery only for the active login that actually served it. */
export async function saveCachedKiroModels(models, { authFile, account = DEFAULT_ACCOUNT, profileArn, useEnv, credential, signal }) {
  validateKiroModelRows(models);
  const fromEnv = envCredential(account, useEnv, process.env);
  const row = fromEnv ? null : readRow(ACTIVE, { authFile, account, signal }, PROFILES);
  const expectedRaw = row?.value ?? null;
  const active = fromEnv ?? validateRoute(parseCredential(expectedRaw));
  if (active.kind !== credential.kind || active.provider !== credential.provider ||
      active.access_token !== credential.access_token || active.refresh_token !== credential.refresh_token ||
      (active.region !== credential.region && !(fromEnv && active.region === undefined)) ||
      active.client_id !== credential.client_id ||
      (credential.profile_arn ?? null) !== (profileArn ?? null) || !ownsModelRoute(active, profileArn, row?.related))
    throw changedCredential();
  const key = modelCacheKey(profileArn, fromEnv);
  const value = JSON.stringify({ version: 1, accountId: modelCacheAccountId(active, profileArn), models });
  if (Buffer.byteLength(value) > MAX_MODEL_CACHE_BYTES)
    throw new KiroAuthError("The Kiro model catalog exceeds the managed cache size limit.");
  signal?.throwIfAborted();
  const db = accountStore(authFile, true);
  try {
    const result = db.prepare(`INSERT INTO credentials (account, id, value)
      SELECT ?, ?, ? WHERE ? OR (
        EXISTS (SELECT 1 FROM credentials WHERE account = ? AND id = ? AND value = ?) AND
        (SELECT value FROM credentials WHERE account = ? AND id = ?) IS ?
      ) ON CONFLICT(account, id) DO UPDATE SET value = excluded.value`)
      .run(account, key, value, fromEnv ? 1 : 0, account, ACTIVE, expectedRaw, account, PROFILES, row?.related ?? null);
    if (Number(result.changes) !== 1) throw changedCredential();
  } finally {
    db.close();
  }
}

export async function logoutKiroAuth({ authFile = authFilePath(), account = DEFAULT_ACCOUNT, signal } = {}) {
  signal?.throwIfAborted();
  validateKiroAccount(account);
  const db = accountStore(authFile, true);
  try {
    // A tombstone prevents an earlier login/refresh from resurrecting credentials.
    const value = JSON.stringify({ kind: "logged-out", revision: randomUUID() });
    replaceLogin(db, account, value);
  } finally {
    db.close();
  }
}

export async function getKiroAuthStatus({
  authFile = authFilePath(), account = DEFAULT_ACCOUNT, useEnv = authFile === authFilePath(), env = process.env, now = Date.now, signal,
} = {}) {
  signal?.throwIfAborted();
  const credential = envCredential(account, useEnv, env) ?? parseCredential(await readAuthSnapshot({ authFile, account, signal }), {
    allowSignedOut: true, allowDisabled: true,
  });
  return credentialStatus(credential, authFile, now);
}

/** Read every login and its verified profile routes in one SQLite snapshot. */
export async function listKiroAccounts({
  authFile = authFilePath(), now = Date.now, env = process.env, useEnv = authFile === authFilePath(), signal,
} = {}) {
  signal?.throwIfAborted();
  const db = accountStore(authFile);
  let rows;
  try {
    rows = db ? db.prepare(`SELECT a.account AS name, a.value, p.value AS profiles
      FROM credentials a LEFT JOIN credentials p ON p.account = a.account AND p.id = ?
      WHERE a.id = ? ORDER BY a.account <> ?, a.account`).all(PROFILES, ACTIVE, DEFAULT_ACCOUNT) : [];
  } finally {
    db?.close();
  }
  if (useEnv && env.KIRO_API_KEY && rows[0]?.name !== DEFAULT_ACCOUNT) rows.unshift({ name: DEFAULT_ACCOUNT });
  return rows.map(({ name, value, profiles }) => {
    try {
      const credential = envCredential(name, useEnv, env) ?? parseCredential(value, {
        allowSignedOut: true, allowDisabled: true,
      });
      const status = credentialStatus(credential, authFile, now);
      if (!credential || status.disabled || credential.kind === "api-key")
        return { name, authFile, status, selectedArn: null, catalog: null };
      validateRoute(credential);
      if (credential.provider === "identity-center") status.region = credential.region;
      const catalog = parseProfileCatalog(profiles);
      const selectedArn = catalog?.profiles.some(({ arn }) => credential.profile_arn === arn) ? credential.profile_arn : null;
      return { name, authFile, status, selectedArn, catalog };
    } catch (error) {
      return { name, authFile, error: error instanceof KiroAuthError ? error.message : "The account could not be read." };
    }
  });
}

function credentialStatus(credential, authFile, now) {
  if (!credential) return { loggedIn: false, authFile };
  return {
    loggedIn: true,
    authFile,
    kind: credential.kind,
    provider: credential.provider,
    ...(credential.kind === "api-key" ? {} : { expiresAt: credential.expires_at }),
    expired: credential.kind !== "api-key" && Date.parse(credential.expires_at) <= now(),
    refreshable: !credential.disabled && credential.kind !== "api-key" &&
      typeof credential.refresh_token === "string" && Boolean(credential.refresh_token),
    ...(credential.disabled ? { disabled: credential.disabled } : {}),
  };
}

/** Non-secret profile catalog that profile listing saved for this store's login. */
export async function readProfileCatalog({ authFile = authFilePath(), account = DEFAULT_ACCOUNT, signal } = {}) {
  return parseProfileCatalog(readRow(PROFILES, { authFile, account, signal }));
}

function parseProfileCatalog(raw) {
  if (raw === null) return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    (value?.version !== 1 && value?.version !== 2) || typeof value.fetchedAt !== "string" || !Array.isArray(value.profiles) ||
    !value.profiles.every((profile) =>
      typeof profile?.name === "string" && parseKiroProfileArn(profile.arn))
  )
    return null;
  return {
    fetchedAt: value.fetchedAt,
    complete: value.version === 1,
    profiles: value.profiles.map((profile) => profileRecord(profile.arn, profile.name)),
  };
}

function profileCatalogValue(profiles, complete) {
  // Keep full catalogs readable by existing clients. A regional snapshot must
  // be a cache miss to those clients, not proof that every region was listed.
  return JSON.stringify({
    version: complete ? 1 : 2,
    fetchedAt: new Date().toISOString(),
    profiles: profiles.map(({ arn, name }) => ({ arn, name })),
  });
}

/** Save a listed catalog only while the login that listed it is still the store's active login. */
export async function saveProfileCatalog(profiles, { authFile = authFilePath(), account = DEFAULT_ACCOUNT, credential, signal, complete = true } = {}) {
  signal?.throwIfAborted();
  validateKiroAccount(account);
  const value = profileCatalogValue(profiles, complete);
  // A partial result may repair a missing or partial catalog, but must not
  // downgrade a complete one, even if a concurrent refresh just published it.
  const previous = complete ? null : readRow(PROFILES, { authFile, account, signal });
  if (previous && parseProfileCatalog(previous)?.complete) return false;
  const db = accountStore(authFile, true);
  try {
    const result = db.prepare(`INSERT INTO credentials (account, id, value)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM credentials WHERE account = ? AND id = ? AND value = ?)
      ON CONFLICT(account, id) DO UPDATE SET value = excluded.value
      WHERE ? OR credentials.value = ?
    `).run(account, PROFILES, value, account, ACTIVE, JSON.stringify(credential), complete ? 1 : 0, previous);
    return Number(result.changes) === 1;
  } finally {
    db.close();
  }
}

function profileRecord(arn, name, { region, accountId } = parseKiroProfileArn(arn)) {
  return { arn, name, region, accountId };
}

export async function queryKiroProfiles(credential, {
  signal, fetchImpl = defaultFetch, retry, lookupDeadline, onRegionFailure,
} = {}) {
  signal?.throwIfAborted();
  if (credential.disabled) throw disabledCredential();
  if (credential.kind === "api-key")
    throw new KiroAuthError("Kiro API keys do not use profiles.");
  validateRoute(credential);
  const regions = kiroProfileRegions(credential);
  const catalogs = await Promise.allSettled(regions.map(async (region) => {
    const profiles = [];
    const seenTokens = new Set();
    let nextToken;
    do {
      const timeout = lookupDeadline ?? AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS);
      const data = await fetchWithRetry(fetchImpl, `https://management.${region}.kiro.dev/`, {
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: kiroCliServiceHeaders("ListAvailableProfiles", credential.access_token),
        body: JSON.stringify(nextToken ? { nextToken } : {}),
      }, {
        retry,
        async consume(response) {
          if (!response.ok) {
            await response.body?.cancel();
            throw Object.assign(new KiroAuthError(`Kiro profile lookup failed (HTTP ${response.status}).`), { status: response.status });
          }
          return response.json();
        },
      });
      if (!Array.isArray(data?.profiles))
        throw new KiroAuthError("Kiro returned an invalid profile catalog.", "invalid_catalog");
      for (const profile of data.profiles) {
        const parsed = profileArnFor(credential, profile?.arn, false);
        profiles.push(profileRecord(profile.arn,
          typeof profile.profileName === "string" ? profile.profileName : profile.arn, parsed));
      }
      nextToken = data.nextToken;
      if (nextToken) {
        if (typeof nextToken !== "string" || seenTokens.has(nextToken))
          throw new KiroAuthError("Kiro returned an invalid profile pagination token.", "invalid_pagination");
        seenTokens.add(nextToken);
      }
    } while (nextToken);
    return profiles;
  }));
  signal?.throwIfAborted();
  const profiles = new Map();
  const failure = catalogs.find(({ status }) => status === "rejected");
  for (const [index, catalog] of catalogs.entries()) {
    if (catalog.status === "rejected") {
      onRegionFailure?.(regions[index], catalog.reason);
      continue;
    }
    for (const profile of catalog.value) {
      // During an outage, an assignment must come from its own region and
      // that region must have returned every page.
      if (failure && profile.region !== regions[index]) continue;
      if (!profiles.has(profile.arn)) profiles.set(profile.arn, profile);
    }
  }
  if (failure && catalogs.every(({ status }) => status === "rejected")) throw failure.reason;
  return { profiles: [...profiles.values()], complete: !failure };
}

function assertExpectedCredential(credential, expected) {
  if (!expected) return;
  if (credential.kind === "api-key" && expected.kind === "api-key") {
    if (credential.access_token === expected.access_token &&
        (!credential.region || !expected.region || credential.region === expected.region)) return;
  } else {
    const sameProfile = credential.profile_arn && credential.profile_arn === expected.profile_arn;
    const sameTokens = credential.access_token === expected.access_token &&
      credential.refresh_token === expected.refresh_token;
    if ((sameProfile || sameTokens) && authIdentity(credential) === authIdentity(expected)) return;
  }
  throw changedDuringRecovery();
}

function changedDuringRecovery() {
  return new KiroAuthError("Kiro login or region changed during recovery; start a new turn.");
}

function needsRefresh(credential, now) {
  return credential.kind !== "api-key" && Date.parse(credential.expires_at) <= now() + REFRESH_SKEW_MS;
}

function sqliteBusy(error) {
  return (error?.errcode & 0xff) === 5 || /^SQLITE_BUSY(?:_|$)/.test(error?.code ?? "") ||
    error?.errno === 5;
}

async function refreshUnderLease(initial, {
  authFile, account, signal, fetchImpl, now, retry, expectedCredential,
}) {
  const owner = randomUUID();
  const db = accountStore(authFile, true);
  let held, renewal;
  try {
    db.exec(`PRAGMA busy_timeout = ${LEASE_POLL_MS}; PRAGMA secure_delete = ON`);
    const expiresAt = `CASE WHEN json_valid(credentials.value)
      THEN COALESCE(CAST(json_extract(credentials.value, '$.expiresAt') AS INTEGER), 0)
      ELSE 0 END`;
    const read = db.prepare(`
      SELECT value, (SELECT ${expiresAt} FROM credentials WHERE account = ? AND id = ?) AS leaseExpiresAt
      FROM credentials WHERE account = ? AND id = ?
    `);
    // Check the active bytes for INSERT and UPDATE alike. This single write
    // elects one process even when several first see an absent or stale lease.
    const acquire = db.prepare(`
      INSERT INTO credentials (account, id, value)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM credentials WHERE account = ? AND id = ? AND value = ?)
      ON CONFLICT(account, id) DO UPDATE SET value = excluded.value
      WHERE (${expiresAt}) <= ?
    `);
    let raw, credential;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const row = read.get(account, REFRESH_LEASE, account, ACTIVE);
        raw = row?.value ?? null;
        credential = validateRoute(parseCredential(raw));
        assertExpectedCredential(credential, expectedCredential);
        // Use a peer's newly rotated token even if it was minted with a
        // lifetime shorter than our usual proactive refresh window.
        if (!needsRefresh(credential, now) || (raw !== initial.raw &&
            (credential.access_token !== initial.credential.access_token ||
              credential.refresh_token !== initial.credential.refresh_token) &&
            Date.parse(credential.expires_at) > now())) return { credential, raw };
        const currentTime = Date.now();
        // Renewals extend the owner's deadline. Once abandoned, this same
        // deadline allows a waiter to take over instead of timing out.
        if (!(row.leaseExpiresAt > currentTime)) {
          const lease = JSON.stringify({ owner, expiresAt: currentTime + LEASE_MS });
          if (Number(acquire.run(account, REFRESH_LEASE, lease, account, ACTIVE, raw, currentTime).changes) === 1) {
            held = lease;
            break;
          }
        }
      } catch (error) {
        if (!sqliteBusy(error)) throw error;
      }
      try {
        await delay(LEASE_POLL_MS, undefined, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
    }

    signal?.throwIfAborted();
    const lostLease = new AbortController();
    const refreshSignal = signal ? AbortSignal.any([signal, lostLease.signal]) : lostLease.signal;
    const updateIfOwned = db.prepare(`
      UPDATE credentials SET value = ? WHERE account = ? AND id = ? AND value = ?
        AND EXISTS (SELECT 1 FROM credentials WHERE account = ? AND id = ? AND value = ?)
    `);
    // The 30s lease expires after a crash. While its owner is alive, renew it
    // through safe transport backoff without changing existing retry budgets.
    renewal = setInterval(() => {
      const next = JSON.stringify({ owner, expiresAt: Date.now() + LEASE_MS });
      try {
        if (Number(updateIfOwned.run(next, account, REFRESH_LEASE, held, account, ACTIVE, raw).changes) === 1) held = next;
        else lostLease.abort(changedCredential());
      } catch (error) {
        if (!sqliteBusy(error)) lostLease.abort(error);
      }
    }, LEASE_RENEW_MS);
    renewal.unref();
    let updated;
    try {
      if (typeof credential.refresh_token !== "string" || !credential.refresh_token)
        throw new KiroAuthError("Kiro login has no refresh credential.", "missing_refresh_state");
      const update = credential.kind === "social" ? refreshSocial : refreshOidc;
      const refreshed = await update({ credential, signal: refreshSignal, fetchImpl, now, retry });
      if (credential.profile_arn && refreshed.profile_arn && credential.profile_arn !== refreshed.profile_arn)
        throw new KiroAuthError("Kiro account profile changed during refresh; sign in again explicitly.");
      updated = { ...credential, ...refreshed };
      if (!credential.profile_arn) delete updated.profile_arn;
      validateRoute(updated);
    } catch (error) {
      signal?.throwIfAborted();
      lostLease.signal.throwIfAborted();
      if (!TERMINAL_REFRESH_ERRORS.has(error?.code)) throw error;
      updated = { ...credential, disabled: error.code };
    }

    // Persist a rotated token (or terminal marker) before releasing ownership
    // or doing profile discovery. Fence the CAS against both the old row and
    // the exact lease, so late owners cannot overwrite a newer login or grant.
    db.exec("PRAGMA busy_timeout = 5000");
    const value = JSON.stringify(updated);
    const result = updateIfOwned.run(value, account, ACTIVE, raw, account, REFRESH_LEASE, held);
    if (Number(result.changes) !== 1) throw changedCredential();
    if (updated.disabled) throw disabledCredential();
    return { credential: updated, raw: value };
  } finally {
    clearInterval(renewal);
    try {
      if (held) db.prepare("DELETE FROM credentials WHERE account = ? AND id = ? AND value = ?")
        .run(account, REFRESH_LEASE, held);
    } catch {
      // Cleanup cannot invalidate a committed refresh or replace its error.
      // The ownership fence and expiry bound any lease left behind.
    } finally {
      db.close();
    }
  }
}

/** Metadata operations may load a login without selecting any service profile. */
export function loadKiroAuth(options) {
  return loadCredential(options);
}

/** Direct operations require an explicit, still-assigned selection. */
export function loadKiroServiceAuth(options) {
  return loadCredential(options, { useSelection: true });
}

function serviceCredential(credential, route, profiles) {
  if (!route) return credential;
  if (credential.kind === "api-key") {
    if (route.profileArn !== undefined) throw changedDuringRecovery();
    return credential;
  }
  const profileArn = route.useSelection ? credential.profile_arn : route.profileArn;
  if (!route.useSelection && !profileArn) throw changedDuringRecovery();
  if (!ownsModelRoute(credential, profileArn, profiles))
    throw new KiroAuthError("Kiro profile is not assigned or listed. Refresh profiles and select a model.", "profile_unavailable");
  return profileArn === credential.profile_arn ? credential : { ...credential, profile_arn: profileArn };
}

async function loadCredential(options = {}, route) {
  const {
    signal, fetchImpl = defaultFetch, authFile = authFilePath(), account = DEFAULT_ACCOUNT,
    useEnv = authFile === authFilePath(), env = process.env, now = Date.now, retry, expectedCredential,
  } = options;
  signal?.throwIfAborted();
  const fromEnv = envCredential(account, useEnv, env);
  const row = fromEnv ? null : readRow(ACTIVE, { authFile, account, signal }, route ? PROFILES : undefined);
  const raw = route ? row?.value ?? null : row;
  const credential = fromEnv ?? validateRoute(parseCredential(raw));
  const selected = serviceCredential(credential, route, row?.related);
  assertExpectedCredential(selected, expectedCredential);
  if (credential.kind === "api-key") {
    const source = apiKeySources.get(expectedCredential);
    if (source && (source.raw !== raw || source.region !== credential.region))
      throw changedDuringRecovery();
    const region = credential.region ?? expectedCredential?.region;
    const resolved = region
      ? credential.region ? credential : { ...credential, region }
      : await resolveKiroApiKeyCredential(credential.access_token, { env, signal, fetchImpl });
    assertExpectedCredential(resolved, expectedCredential);
    apiKeySources.set(resolved, { raw, region: credential.region });
    return resolved;
  }
  if (!needsRefresh(credential, now)) return selected;
  const key = `${account}:${storePath(authFile)}`;
  const inFlight = refreshing.get(key);
  if (inFlight) {
    if (signal) await abortableRequest(() => inFlight, signal);
    else await inFlight;
    return loadCredential(options, route);
  }
  const pending = refreshUnderLease({ raw, credential }, {
    authFile, account, signal, fetchImpl, now, retry, expectedCredential: expectedCredential && credential,
  });
  refreshing.set(key, pending);
  try {
    const updated = await pending;
    if (!route) return updated.credential;
    const latest = readRow(ACTIVE, { authFile, account, signal }, PROFILES);
    if (latest?.value !== updated.raw) throw changedCredential();
    const result = serviceCredential(updated.credential, route, latest.related);
    if (authIdentity(result) !== authIdentity(selected)) throw changedDuringRecovery();
    return result;
  } finally {
    if (refreshing.get(key) === pending) refreshing.delete(key);
  }
}

function authIdentity(auth) {
  if (auth.kind === "api-key") return JSON.stringify([auth.kind, auth.region, auth.access_token]);
  return JSON.stringify([
    auth.kind, auth.provider, auth.region ?? (auth.kind === "social" ? "us-east-1" : undefined),
    auth.profile_arn, auth.client_id,
  ]);
}

/** Refresh before a replay-safe HTTP attempt without silently changing identity. */
export async function refreshExpiredKiroAuth(credential, {
  signal, fetchImpl, authFile, account, retry, authProvider = loadKiroServiceAuth, now = Date.now,
} = {}) {
  if (credential.disabled) throw disabledCredential();
  if (credential.kind !== "api-key" &&
      !(Date.parse(credential.expires_at) <= now() + REFRESH_SKEW_MS)) return credential;
  const refreshed = await authProvider({
    signal, fetchImpl, authFile, account, retry, now, expectedCredential: credential,
  });
  if (refreshed.disabled) throw disabledCredential();
  if (authIdentity(credential) !== authIdentity(refreshed))
    throw changedDuringRecovery();
  return refreshed;
}

/**
 * Auth for a fixed profile, or for an API-key selection when no ARN is given.
 * OAuth rotation may persist new tokens, but not the pinned profile selection.
 */
export function pinnedKiroAuth({ authFile, account = DEFAULT_ACCOUNT, profileArn, useEnv }) {
  const route = { profileArn };
  return (options) => loadCredential({ ...options, authFile, account, useEnv }, route);
}

export async function importCliAuth({
  databasePath = join(homedir(), ".local", "share", "kiro-cli", "data.sqlite3"),
  authFile = authFilePath(),
  account = DEFAULT_ACCOUNT,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const expectedRaw = await readAuthSnapshot({ authFile, account, signal });
  const db = openDatabase(databasePath, true);
  let raw;
  try {
    raw = db.prepare("SELECT value FROM auth_kv WHERE key = ?").get("kirocli:social:token")?.value;
  } finally {
    db.close();
  }
  if (!raw)
    throw new KiroAuthError(
      "No social login found in the selected CLI database; use omp-kiro login instead.",
    );
  let source;
  try {
    source = JSON.parse(raw);
  } catch {
    throw new KiroAuthError("Invalid CLI social login record; use omp-kiro login instead.");
  }
  const credential = validateCredential({ ...source, kind: "social" });
  delete credential.profile_arn;
  return saveKiroAuth(credential, { authFile, account, expectedRaw, signal, replacesLogin: true });
}
