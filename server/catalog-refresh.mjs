import { DEFAULT_ACCOUNT, kiroAccountTargets } from "./accounts.mjs";
import { authFilePath, listKiroAccounts, pinnedKiroAuth, readCachedKiroModels, saveCachedKiroModels } from "./auth.mjs";
import { kiroOutputLimit, kiroThinkingConfig } from "./effort.mjs";
import { discoverHttpModels } from "./http.mjs";
import { kiroModelLabel } from "./model-catalog.mjs";
import { listKiroProfiles } from "./profiles.mjs";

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
    entry.status?.loggedIn && !entry.status.disabled && entry.status.kind !== "api-key" && !entry.catalog);
  if (!missing.length) return accounts;
  const lookup = lookupSignal(signal);
  const results = await Promise.allSettled(missing.map(({ name }) =>
    listKiroProfiles({ authFile, account: name, signal: lookup, retry: { maxAttempts: 1 } })));
  signal?.throwIfAborted();
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected" || !result.value.complete)
      console.warn(`Kiro: incomplete profile list for ${missing[index].name}; retry with omp-kiro auth profiles --account ${missing[index].name}.`);
  }
  return listKiroAccounts({ authFile, signal });
}

/** Standalone explicit refresh, with no dependency on an OMP model or running session. */
export async function refreshManagedKiroCatalog({ authFile = authFilePath(), account, profile, signal } = {}) {
  account ??= profile === undefined ? undefined : DEFAULT_ACCOUNT;
  const accounts = await syncKiroProfiles({ authFile, account, signal });
  const selected = account === undefined ? accounts : accounts.filter((entry) => entry.name === account);
  if (account !== undefined && !selected.some(({ status }) => status?.loggedIn && !status.disabled))
    throw new Error("The selected Kiro account is not signed in. Run omp-kiro login.");
  const { targets } = kiroAccountTargets(selected);
  let scope = targets;
  if (!scope.length && selected.some(({ status, catalog }) =>
    status?.loggedIn && !status.disabled && status.kind !== "api-key" && !catalog))
    throw new Error("The Kiro profile lookup did not complete. Check the connection and saved accounts.");
  if (profile !== undefined) {
    const byArn = targets.find(({ arn }) => arn === profile);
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
      console.warn(`Kiro: model discovery failed for ${provider}; retry with omp-kiro models.`);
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
