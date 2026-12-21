import { DEFAULT_ACCOUNT, kiroAccountTargets } from "./accounts.mjs";
import { authFilePath, listKiroAccounts, pinnedKiroAuth, readCachedKiroModels, saveCachedKiroModels } from "./auth.mjs";
import { kiroOutputLimit, kiroThinkingConfig } from "./effort.mjs";
import { discoverHttpModels } from "./http.mjs";
import { kiroModelLabel } from "./model-catalog.mjs";
import { isTlsError, isTransientNetworkError } from "./network.mjs";
import { listKiroProfiles } from "./profiles.mjs";

// No response bodies, request headers, URLs or arbitrary exception text.
function failureReason(error) {
  if (Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599) return `HTTP ${error.status}`;
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
  if (isTlsError(error)) return "TLS verification failed";
  if (isTransientNetworkError(error)) return "network error";
  if (error instanceof SyntaxError) return "invalid JSON";
  if (error?.code === "invalid_catalog") return "invalid profile response";
  if (error?.code === "invalid_pagination") return "invalid pagination";
  if (["invalid_credential", "invalid_region", "login_expired", "registration_expired", "missing_refresh_state"].includes(error?.code))
    return "sign in again";
  return "lookup failed";
}

function routeOptions(target, signal, useEnv) {
  return { authFile: target.authFile, account: target.account, profileArn: target.arn ?? undefined, useEnv, signal };
}

export function cachedKiroRouteModels(target, { signal, useEnv = target.account === DEFAULT_ACCOUNT } = {}) {
  return readCachedKiroModels(routeOptions(target, signal, useEnv));
}

// Bound each route lookup independently of the HTTP backoff.
function lookupSignal(signal) {
  const timeout = AbortSignal.timeout(10_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function discoverKiroRouteModels(authProvider, signal) {
  return discoverHttpModels({ authProvider, signal: lookupSignal(signal), retry: { maxAttempts: 1 } });
}

/** Fetch real rows for exactly this route and publish them only after the store accepts them. */
async function refreshKiroRouteModels(target, { signal, useEnv }) {
  const options = routeOptions(target, signal, useEnv);
  const loadAuth = pinnedKiroAuth(options);
  let credential;
  const rows = await discoverKiroRouteModels(async (request) => (credential = await loadAuth(request)), signal);
  await saveCachedKiroModels(rows, { ...options, credential });
  return rows;
}

export function pooledKiroModelRows(catalogs) {
  const models = new Map();
  for (const rows of catalogs)
    for (const row of rows)
      if (!models.has(row.id)) models.set(row.id, row);
  return [...models.values()];
}

export function providerModels(models, transport, label) {
  return models.map((model) => {
    const { id, name, contextWindow, maxTokens, additionalModelRequestFieldsSchema, supportedInputTypes } = model;
    const thinking = transport === "http" ? kiroThinkingConfig(additionalModelRequestFieldsSchema) : undefined;
    const premiumMultiplier = transport === "http" ? model.premiumMultiplier : undefined;
    return {
      id,
      name: `Kiro · ${label ? `${label} · ` : ""}${kiroModelLabel(name, premiumMultiplier)}`,
      ...(premiumMultiplier !== undefined ? { premiumMultiplier } : {}),
      reasoning: Boolean(thinking),
      ...(thinking ? { thinking } : {}),
      input: transport === "http" && supportedInputTypes?.includes("IMAGE") ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      // ACP omits numeric limits; HTTP uses advertised limits when supplied.
      contextWindow: contextWindow ?? 128000,
      maxTokens: kiroOutputLimit(additionalModelRequestFieldsSchema, maxTokens) ?? 16000,
    };
  });
}

/** Repair missing catalogs only on online discovery, without blocking healthy accounts on a failed listing. */
export async function syncKiroProfiles({ authFile = authFilePath(), account, signal } = {}) {
  const accounts = await listKiroAccounts({ authFile, signal });
  const missing = accounts.filter((entry) => (account === undefined || entry.name === account) &&
    entry.status?.loggedIn && !entry.status.disabled && entry.status.kind !== "api-key" && !entry.catalog?.complete);
  if (!missing.length) return accounts;
  // The request deadline may expire after one region has already succeeded.
  // Only actual caller cancellation should also prevent saving that result.
  const failed = new Set();
  await Promise.all(missing.map(async ({ name }) => {
    let reported = false;
    try {
      await listKiroProfiles({
        authFile, account: name, signal, retry: { maxAttempts: 1 },
        forModels: true, lookupDeadline: lookupSignal(signal),
        onRegionFailure(region, error) {
          reported = true;
          console.warn(`Kiro: ${name} profiles in ${region}: ${failureReason(error)}.`);
        },
      });
    } catch (error) {
      signal?.throwIfAborted();
      failed.add(name);
      if (!reported) console.warn(`Kiro: ${name} profile discovery: ${failureReason(error)}.`);
    }
  }));
  signal?.throwIfAborted();
  const latest = await listKiroAccounts({ authFile, signal });
  // An older regional snapshot is still useful offline, not evidence of a successful refresh.
  for (const entry of latest) {
    if (failed.has(entry.name) && !entry.catalog?.complete) {
      entry.catalog = null;
      entry.selectedArn = null;
    }
  }
  return latest;
}

/** Standalone explicit refresh, with no dependency on an OMP model or running session. */
export async function refreshManagedKiroCatalog({ authFile = authFilePath(), account, profile, signal, profilesJustListed = false } = {}) {
  account ??= profile === undefined ? undefined : DEFAULT_ACCOUNT;
  const accounts = profilesJustListed
    ? await listKiroAccounts({ authFile, signal })
    : await syncKiroProfiles({ authFile, account, signal });
  const selected = account === undefined ? accounts : accounts.filter((entry) => entry.name === account);
  if (account !== undefined && !selected.some(({ status }) => status?.loggedIn && !status.disabled))
    throw new Error("The selected Kiro account is not signed in. Run omp-kiro login.");
  const { targets } = kiroAccountTargets(selected);
  let scope = targets;
  if (!scope.length && selected.some(({ status, catalog }) =>
    status?.loggedIn && !status.disabled && status.kind !== "api-key" && !catalog?.complete))
    throw new Error("The Kiro profile lookup did not complete. Check the connection and saved accounts.");
  if (profile !== undefined) {
    const byArn = targets.find(({ arn }) => arn === profile);
    if (!byArn && selected[0].catalog?.complete === false)
      throw new Error("The profile list is incomplete. Specify an exact assigned ARN instead of a name.");
    scope = byArn ? [byArn] : targets.filter(({ name }) => name === profile);
    if (scope.length !== 1)
      throw new Error("The requested Kiro profile must match one assigned profile by exact name or ARN.");
  }
  const useEnv = authFile === authFilePath();
  const results = await Promise.allSettled(scope.map((target) =>
    refreshKiroRouteModels(target, { signal, useEnv: useEnv && target.account === DEFAULT_ACCOUNT })));
  signal?.throwIfAborted();
  const providers = [];
  const catalogs = [];
  for (const [index, result] of results.entries()) {
    const { provider, label } = scope[index];
    if (result.status === "rejected") {
      console.warn(`Kiro: model discovery failed for ${provider}: ${failureReason(result.reason)}.`);
      continue;
    }
    catalogs.push(result.value);
    providers.push({ provider, models: providerModels(result.value, "http", label) });
  }
  if (!providers.length && scope.length)
    throw new Error("Kiro model discovery did not complete. Check the connection and saved accounts, then try again.");
  if (account === undefined)
    providers.unshift({ provider: "kiro-http", models: providerModels(pooledKiroModelRows(catalogs), "http") });
  return { account: account ?? null, providers };
}
