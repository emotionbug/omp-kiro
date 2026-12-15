import { DEFAULT_ACCOUNT, kiroAccountTargets, listKiroAccounts, pinnedKiroTargets } from "./accounts.mjs";
import { authFilePath, pinnedKiroAuth, readCachedKiroModels, saveCachedKiroModels } from "./auth.mjs";
import { kiroOutputLimit, kiroThinkingConfig } from "./effort.mjs";
import { discoverHttpModels } from "./http.mjs";
import { listKiroProfiles } from "./profiles.mjs";

function routeOptions(target, signal, useEnv) {
  return { authFile: target.authFile, profileArn: target.arn ?? undefined, useEnv, signal };
}

export function cachedKiroRouteModels(target, { signal, useEnv = target.account === DEFAULT_ACCOUNT } = {}) {
  return readCachedKiroModels(routeOptions(target, signal, useEnv));
}

/** Fetch real rows for exactly this route and publish them only after the store accepts them. */
async function refreshKiroRouteModels(target, { signal, useEnv }) {
  const options = routeOptions(target, signal, useEnv);
  const loadAuth = pinnedKiroAuth(options);
  let credential;
  const rows = await discoverHttpModels({
    signal,
    authProvider: async (request) => (credential = await loadAuth(request)),
  });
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
  return models.map(({ id, name, contextWindow, maxTokens, additionalModelRequestFieldsSchema, supportedInputTypes }) => {
    const thinking = transport === "http" ? kiroThinkingConfig(additionalModelRequestFieldsSchema) : undefined;
    return {
      id,
      name: `Kiro · ${label ? `${label} · ` : ""}${name}`,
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

/** Project the same pool and pin IDs as the OMP extension. */
function kiroModelProviders(targets, rowsByProvider, scope, scoped) {
  const pins = new Set(pinnedKiroTargets(targets).map(({ provider }) => provider));
  const providers = scope.filter(({ provider }) => pins.has(provider)).map(({ provider, label }) => ({
    provider, models: providerModels(rowsByProvider.get(provider), "http", label),
  }));
  if (!scoped || !providers.length) {
    const pooled = pooledKiroModelRows(scope.map(({ provider }) => rowsByProvider.get(provider)));
    providers.unshift({ provider: "kiro-http", models: providerModels(pooled, "http") });
  }
  return providers;
}

/** Explicit recovery for logins whose profile catalog has not been saved yet. */
async function prepareKiroCatalogTargets({ authFile = authFilePath(), account, profile, signal }) {
  const useEnv = authFile === authFilePath();
  const accounts = await listKiroAccounts({ authFile });
  const selected = accounts.filter((entry) => account === undefined || account === entry.name);
  if (account !== undefined && !selected.some(({ status }) => status?.loggedIn && !status.disabled))
    throw new Error("The selected Kiro account is not signed in. Run omp-kiro login.");
  // A login/import with no profile may be usable after its assignment becomes visible.
  const needsProfiles = selected.filter(({ status, catalog, selectedArn }) => status?.loggedIn &&
    !status.disabled && status.kind !== "api-key" && !catalog && (!selectedArn || profile !== undefined));
  try {
    await Promise.all(needsProfiles.map((entry) => listKiroProfiles({
      authFile: entry.authFile, useEnv: useEnv && entry.name === DEFAULT_ACCOUNT, signal,
    })));
  } catch {
    signal?.throwIfAborted();
    throw new Error("The Kiro profile lookup did not complete. Check the connection and saved accounts.");
  }
  signal?.throwIfAborted();
  const current = needsProfiles.length ? await listKiroAccounts({ authFile }) : accounts;
  const { targets } = kiroAccountTargets(current);
  let scope = targets.filter((target) => account === undefined || target.account === account);
  if (profile !== undefined) {
    const byArn = scope.find(({ arn }) => arn === profile);
    scope = byArn ? [byArn] : scope.filter(({ name }) => name === profile);
    if (scope.length !== 1)
      throw new Error("The requested Kiro profile must match one assigned profile by exact name or ARN.");
  }
  return { targets, scope, useEnv };
}

/** Standalone explicit refresh, with no dependency on an OMP model or running session. */
export async function refreshManagedKiroCatalog({ authFile, account, profile, signal } = {}) {
  account ??= profile === undefined ? undefined : DEFAULT_ACCOUNT;
  const { targets, scope, useEnv } = await prepareKiroCatalogTargets({ authFile, account, profile, signal });
  const settled = await Promise.allSettled(scope.map(async (target) => [
    target.provider,
    await refreshKiroRouteModels(target, { signal, useEnv: useEnv && target.account === DEFAULT_ACCOUNT }),
  ]));
  signal?.throwIfAborted();
  if (settled.some(({ status }) => status === "rejected"))
    throw new Error("Kiro model discovery did not complete. Check the connection and saved accounts, then try again.");
  const rowsByProvider = new Map(settled.map(({ value }) => value));
  return { account: account ?? null, providers: kiroModelProviders(targets, rowsByProvider, scope, account !== undefined) };
}
