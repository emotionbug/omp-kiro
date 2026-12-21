import { getKiroAuthStatus, listKiroAccounts, loadKiroServiceAuth } from "./auth.mjs";
import { DEFAULT_ACCOUNT, kiroAccountTargets } from "./accounts.mjs";
import { closeSession, openKiro } from "./bridge.mjs";
import { discoverHttpModels } from "./http.mjs";
import { runKiroLoginCommand } from "./login.mjs";
import { kiroModelLabel } from "./model-catalog.mjs";
import { fetchKiroUsage } from "./usage.mjs";
import { fetchKiroProfileUsage, listKiroProfiles, selectKiroProfile } from "./profiles.mjs";
import { USAGE_CACHE_TTL_MS } from "./usage-cache.mjs";

const POOL_SUMMARY = "kiro-http gives each session a random signed-in account profile that offers the model and has remaining credits, and keeps it until Kiro refuses it for credits or sign-in.";

export class KiroCommandError extends Error {
  constructor(message, { code = "command_failed", status } = {}) {
    super(message);
    this.name = "KiroCommandError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function checkTransport(transport) {
  if (transport !== "http" && transport !== "acp")
    throw new KiroCommandError("Kiro transport must be http or acp.", {
      code: "invalid_transport",
    });
}

export function getKiroCommands({ transport = "http" } = {}) {
  checkTransport(transport);
  return [
    { name: "kiro", description: "Show Kiro commands and transport information", kind: "query" },
    {
      name: "kiro-status",
      description: "Check Kiro authentication and transport readiness",
      kind: "query",
    },
    {
      name: "kiro-models",
      description: "List the current Kiro model catalog",
      argumentHint: "[filter]",
      kind: "query",
    },
    {
      name: "kiro-usage",
      description: "Show managed Kiro account quota and credits",
      kind: "query",
    },
    ...(transport === "http"
      ? [
          {
            name: "kiro-cost",
            description: "Show session credits, cache hits and retries, including background calls",
            argumentHint: "[count]",
            kind: "action",
          },
          {
            name: "kiro-login",
            description: "Sign in to a Kiro account with private device verification dialogs",
            kind: "action",
          },
          {
            name: "kiro-profiles",
            description: "List Kiro profiles and their reported plans and quotas",
            kind: "query",
          },
          {
            name: "kiro-profile",
            description: "Change the saved Kiro profile of the current account",
            argumentHint: "[exact-name-or-arn]",
            kind: "action",
          },
          {
            name: "kiro-accounts",
            description: "List signed-in Kiro accounts, their profiles and pinned model providers",
            kind: "query",
          },
        ]
      : []),
    {
      name: "kiro-model",
      description: "Select a Kiro model for this session",
      argumentHint: "<id|provider/id>",
      kind: "action",
    },
    ...(transport === "acp"
      ? [
          {
            name: "kiro-reset",
            description: "Close this session's ACP connection; keep OMP history",
            kind: "action",
          },
        ]
      : []),
  ];
}

function singleLine(value) {
  return String(value).replace(/\p{Cc}/gu, " ");
}

function costText(session, args) {
  const count = String(args ?? "").trim() || "10";
  if (!/^(?:[1-9]\d?|100)$/.test(count))
    throw new KiroCommandError("Usage: /kiro-cost [count] (1–100)", { code: "invalid_arguments" });
  const limit = Number(count);
  // A side call that finishes after the leaf moves is in the session journal,
  // not on the active branch. It still incurred real costs.
  const entries = session.getEntries();
  const rows = [];
  let requests = 0, retries = 0, credits = 0, unknown = 0;
  let hits = 0, prompt = 0, background = 0, predictions = 0;
  const hitRate = (read, total) => total > 0 ? `${(100 * read / total).toFixed(1)}%` : "—";
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const side = entry.type === "model_usage";
    if (!side && (entry.type !== "message" || entry.message.role !== "assistant")) continue;
    const message = side ? entry : entry.message;
    const attempts = message.usage?.kiroRequests;
    if (message.api !== "kiro-cli-http" || !Array.isArray(attempts)) continue;
    if (side) background += attempts.length;
    if (side && entry.purpose === "composer-prediction") predictions += attempts.length;
    for (let j = attempts.length - 1; j >= 0; j--) {
      const request = attempts[j];
      requests++;
      if (j > 0) retries++;
      const known = Number.isFinite(request.credits);
      if (known) credits += request.credits;
      else unknown++;
      // Do not treat missing cache counters as measured misses.
      const total = request.input + request.cacheRead + request.cacheWrite;
      if (Number.isFinite(total) && total > 0) {
        hits += request.cacheRead;
        prompt += total;
      }
      if (rows.length < limit) {
        const model = `${singleLine(request.provider)}/${singleLine(message.model)}`;
        const purpose = side ? singleLine(entry.purpose) : "chat";
        const status = `${request.status}${request.httpStatus ? ` ${request.httpStatus}` : ""}`;
        rows.push(`${model} · ${purpose} · ${status} · ${known ? request.credits : "—"} credits · cache ${hitRate(request.cacheRead, total)} · retry ${j}`);
      }
    }
  }
  if (!requests) return "No Kiro HTTP requests recorded in this session.";
  return [
    `Requests: ${requests} · retries: ${retries} · reported credits: ${unknown === requests ? "—" : Number(credits.toPrecision(12))}` +
      (unknown ? ` (${unknown} unreported)` : "") + ` · cache ${hitRate(hits, prompt)}`,
    ...(background ? [`Background requests: ${background}`] : []),
    ...(predictions ? [`Composer predictions: ${predictions}. To disable: omp config set composer.predictions false`] : []),
    `Last ${rows.length}, newest first (— = not reported):`,
    ...rows,
  ].join("\n");
}

function usageText(usage) {
  if (usage?.status !== "available")
    throw new KiroCommandError(
      "Kiro account usage is unavailable; check /kiro-status and try again.",
    );
  const lines = [];
  if (usage.planLabel) lines.push(`Plan: ${singleLine(usage.planLabel)}`);
  for (const window of usage.windows ?? []) {
    const values = [];
    if (Number.isFinite(window.usedPct)) values.push(`${window.usedPct}% used`);
    if (Number.isFinite(window.remainingPct)) values.push(`${window.remainingPct}% remaining`);
    if (window.resetsAt) values.push(`resets ${singleLine(window.resetsAt)}`);
    lines.push(`${singleLine(window.label)}: ${values.join("; ") || "quota not reported"}`);
  }
  for (const balance of usage.balances ?? []) {
    const values = [];
    if (Number.isFinite(balance.used)) values.push(`${balance.used} used`);
    if (Number.isFinite(balance.remaining)) values.push(`${balance.remaining} remaining`);
    if (Number.isFinite(balance.limit)) values.push(`${balance.limit} limit`);
    if (balance.resetsAt) values.push(`resets ${singleLine(balance.resetsAt)}`);
    lines.push(
      `${singleLine(balance.label)} (${singleLine(balance.unit)}): ${values.join("; ") || "balance not reported"}`,
    );
  }
  for (const detail of usage.details ?? [])
    lines.push(`${singleLine(detail.label)}: ${singleLine(detail.value)}`);
  return (
    lines.join("\n") ||
    "The account returned no quota values. Unknown quotas are not treated as zero."
  );
}

function profileListText({ selectedArn, profiles, complete, apiKey }, { usage = false } = {}) {
  if (apiKey) return "Kiro API keys have no profiles.";
  const lines = [
    `Selected profile: ${selectedArn ? singleLine(selectedArn) : "none (listing does not select one)"}`,
    "Profiles represent service/account context. API values do not establish whether credit pools are independent or shared; do not sum profile quotas.",
    "Selection persists for all sessions sharing this managed auth store.",
  ];
  if (complete === false)
    lines.push("Profile lookup was incomplete; some profiles may be missing. The saved catalog was not replaced.");
  for (const profile of profiles) {
    lines.push(
      "",
      `${profile.arn === selectedArn ? "* " : ""}${singleLine(profile.name)} — ${singleLine(profile.arn)}`,
      `Region: ${singleLine(profile.region)}; account: ${singleLine(profile.accountId)}`,
    );
    if (usage) {
      if (profile.usage?.status === "available") lines.push(usageText(profile.usage));
      else lines.push(`Usage: unknown, not zero.${profile.error ? ` ${singleLine(profile.error)}` : ""}`);
    }
  }
  if (!profiles.length && complete !== false) lines.push("No profiles were reported for this login.");
  lines.push(
    "",
    "Switch while idle with /kiro-profile <exact-name-or-arn>. No generation is requested.",
  );
  return lines.join("\n");
}

function accountsText(accounts) {
  const { targets, collisions } = kiroAccountTargets(accounts);
  const lines = ["Each account is a separate login; every listed route has its own model provider."];
  for (const account of accounts) {
    lines.push("", `${account.name} — ${singleLine(account.authFile)}`);
    if (account.error) {
      lines.push(`Status: unreadable. ${singleLine(account.error)}`);
      continue;
    }
    const { status } = account;
    if (!status.loggedIn) {
      lines.push("Status: signed out");
      continue;
    }
    lines.push(`Status: ${status.disabled ? "signed in; sign in again" : status.expired
      ? status.refreshable ? "expired; refreshes on next use" : "expired; sign in again"
      : "signed in"} (${singleLine(status.provider)}, ${singleLine(status.kind)})`);
    if (status.disabled) continue;
    const routes = targets.filter((target) => target.account === account.name);
    const conflicts = collisions.filter((collision) => collision.account === account.name);
    if (status.kind === "api-key") lines.push("Profiles: not used by API keys.");
    else if (!account.catalog)
      lines.push(`Profiles: not listed yet; run omp-kiro auth profiles --account ${account.name}.`);
    else if (account.catalog.complete === false)
      lines.push(`Profiles: partial regional list; retry with omp-kiro models --account ${account.name}.`);
    else if (!routes.length && !conflicts.length) lines.push("Profiles: none usable over Kiro HTTP.");
    for (const target of routes)
      lines.push(
        `${target.provider}/… — ${singleLine(target.name)}${target.arn && target.arn === account.selectedArn ? " (saved selection)" : ""}`,
      );
    for (const { provider, profiles } of conflicts) {
      lines.push(`${provider} — provider ID collision; no pinned provider for these profiles:`);
      for (const { arn, name } of profiles)
        lines.push(`  ${singleLine(name ?? arn)} — ${singleLine(arn)}`);
    }
  }
  lines.push(
    "",
    `kiro-http/… uses every listed profile above: ${POOL_SUMMARY.slice("kiro-http ".length)} Pinned providers use one profile. Add an account with omp-kiro login --account <name>.`,
  );
  return lines.join("\n");
}

/** One unique, single-line label per profile, mapped back to that profile (and its ARN). */
function profileChoices({ selectedArn, profiles }) {
  const base = profiles.map((profile) =>
    [profile.name, profile.region, profile.accountId]
      .map((part) => singleLine(part ?? "").trim())
      .filter(Boolean)
      .join(" · "),
  );
  const choices = new Map();
  profiles.forEach((profile, index) => {
    const label = base.indexOf(base[index]) === base.lastIndexOf(base[index])
      ? base[index]
      : `${base[index]} · ${singleLine(profile.arn)}`;
    choices.set(`${label}${profile.arn === selectedArn ? " (current)" : ""}`, profile);
  });
  return choices;
}

function requireIdle(ctx) {
  if (!ctx.isIdle())
    throw new KiroCommandError(
      "Wait for the current turn to finish before changing the Kiro connection, model, or profile.",
      { code: "session_busy" },
    );
}

function modelListText(models, args) {
  const filter = args.toLowerCase().replaceAll("×", "x");
  const lines = [];
  for (const { id, name, premiumMultiplier } of models) {
    const label = kiroModelLabel(name, premiumMultiplier);
    if (!filter || `${id} ${label}`.toLowerCase().replaceAll("×", "x").includes(filter))
      lines.push(`${singleLine(id)} — ${singleLine(label)}`);
  }
  return lines.length
    ? lines.join("\n")
    : "No Kiro models match this filter. Use /kiro-models without a filter to see the full catalog.";
}

const credits = (value) => String(Math.round(value * 100) / 100);

function poolUsageText(rows) {
  const lines = rows.map(({ target, state, remaining, limit, checkedAt }) => {
    const value = state === "unusable" ? "not usable; sign in again"
      : state === "unknown" ? "usage unknown, not zero"
        : Number.isFinite(remaining) ? `${credits(remaining)} of ${credits(limit)} credits remaining`
          : "no credits remaining (Kiro refused a request)";
    return `${singleLine(target.label)} (${target.provider}): ${value}; checked ${new Date(checkedAt).toISOString()}`;
  });
  lines.push(
    "",
    `${POOL_SUMMARY} Usage is cached for ${USAGE_CACHE_TTL_MS / 60_000} minutes and shared by OMP processes that use this auth directory. On-demand usage is never chosen automatically.`,
  );
  return lines.join("\n");
}

/** Status, models and usage of kiro-http's account profile pool. */
async function poolQuery(name, args, { pool, sessionId, signal }) {
  args = String(args).trim();
  if (name !== "kiro-models" && args)
    throw new KiroCommandError(`/${name} does not accept arguments.`, { code: "invalid_arguments" });
  try {
    if (name === "kiro-models") {
      const models = await pool.models(signal);
      signal?.throwIfAborted();
      return { title: "Kiro models", text: modelListText(models, args) };
    }
    if (name === "kiro-status") {
      const accounts = await pool.accounts();
      const route = pool.sessionRoute(sessionId);
      return {
        title: "Kiro status",
        text: [
          "Transport: direct HTTP (no Kiro CLI required)",
          POOL_SUMMARY,
          route ? `This session's account profile: ${route}` : "This session has no account profile yet.",
          "",
          accountsText(accounts),
          "",
          "This is local credential status, not a network or generation check.",
        ].join("\n"),
      };
    }
    const rows = await pool.usage(signal);
    signal?.throwIfAborted();
    return { title: "Kiro usage", text: poolUsageText(rows) };
  } catch (error) {
    throw safeFailure(error, "http", signal);
  }
}

function safeFailure(error, transport, signal) {
  if (signal?.aborted) return signal.reason;
  if (error instanceof KiroCommandError) return error;
  if (error?.name === "KiroPoolError") return new KiroCommandError(error.message, { code: error.code });
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return error;
  const profileFailures = {
    invalid_profile: "Provide an exact Kiro profile ARN or unique profile name. Use /kiro-profiles to list profiles.",
    partial_profiles: "The profile lookup was incomplete. Retry /kiro-profiles before selecting a profile.",
    profile_unavailable: "Kiro profile unavailable. Refresh /kiro-profiles and choose a listed model.",
    unknown_profile: "The requested Kiro profile is not available to this login. Use /kiro-profiles to list profiles.",
    ambiguous_profile: "The Kiro profile name is ambiguous; select an exact profile ARN.",
    api_key_no_profiles: "Kiro API keys have no profiles.",
    credential_disabled: "This Kiro account is signed in but can't be used. Sign in again with /kiro-login or omp-kiro login.",
    AUTH_DISABLED: "This Kiro account is signed in but can't be used. Sign in again with /kiro-login or omp-kiro login.",
    unsupported_profile_region: "The requested Kiro profile uses an unsupported region.",
    credential_changed: "The managed credentials changed while selecting the profile. The newer login was preserved; list profiles and try again.",
  };
  if (Object.hasOwn(profileFailures, error?.code))
    return new KiroCommandError(profileFailures[error.code], { code: error.code });
  const status = Number.isInteger(error?.status) ? error.status : undefined;
  if (
    error?.name === "KiroAuthError" ||
    ["AUTH_REQUIRED", "AUTH_INVALID", "AUTH_EXPIRED"].includes(error?.code) ||
    status === 401 ||
    status === 403
  )
    return new KiroCommandError(
      "Kiro authentication is missing, expired, or rejected. Use /kiro-login or run omp-kiro login for the selected auth store, then try again.",
      { code: "auth_required", status },
    );
  if (error?.code === "CANCELLED") return new DOMException("Kiro command cancelled.", "AbortError");
  if (error?.code === "TIMEOUT")
    return new KiroCommandError(
      "Kiro metadata request timed out. Check your connection and try again.",
      { code: "request_timeout" },
    );
  if (status === 429 || error?.code === "RATE_LIMITED")
    return new KiroCommandError(
      "Kiro rejected this request due to a usage limit. Check /kiro-usage and retry after the limit resets.",
      { code: "usage_limit", status },
    );
  if (transport === "acp")
    return new KiroCommandError(
      "Kiro CLI metadata could not be read. Check that kiro-cli (or OMP_KIRO_COMMAND) is installed and signed in with kiro-cli login.",
      { code: "acp_unavailable", status },
    );
  return new KiroCommandError(
    `Kiro account metadata could not be read${status ? ` (HTTP ${status})` : ""}. Check /kiro-status and your network connection, then try again.`,
    { code: "metadata_unavailable", status },
  );
}

async function acpCatalog({ signal, services }) {
  const connection = await (services.openKiro ?? openKiro)({ signal });
  try {
    signal?.throwIfAborted();
    const models = connection.session.models?.availableModels;
    if (
      !Array.isArray(models) ||
      models.some(
        (model) =>
          typeof model.modelId !== "string" || !model.modelId || typeof model.name !== "string",
      )
    )
      throw new KiroCommandError(
        "Kiro CLI returned an invalid model catalog. Update Kiro CLI and try again.",
        { code: "invalid_catalog" },
      );
    return models.map(({ modelId, name }) => ({ id: modelId, name }));
  } finally {
    await connection.close();
  }
}

/** Account queries only: never submits a prompt or changes the host's session. */
export async function executeKiroQuery(
  name,
  args = "",
  { transport = "http", authFile, account, useEnv, signal, authProvider, services = {} } = {},
) {
  checkTransport(transport);
  signal?.throwIfAborted();
  name = String(name).replace(/^\//, "");
  args = String(args).trim();
  const command = getKiroCommands({ transport }).find(
    (item) => item.name === name && item.kind === "query",
  );
  if (!command)
    throw new KiroCommandError("Unknown Kiro query. Use /kiro to list supported commands.", {
      code: "unknown_command",
    });
  if (name !== "kiro-models" && args)
    throw new KiroCommandError(`/${name} does not accept arguments.`, {
      code: "invalid_arguments",
    });
  if (name === "kiro")
    return {
      title: "Kiro commands",
      text: [
        `Transport: ${transport === "http" ? "direct HTTP (no Kiro CLI required)" : "persistent Kiro CLI ACP"}`,
        ...getKiroCommands({ transport }).map(
          (item) =>
            `/${item.name}${item.argumentHint ? ` ${item.argumentHint}` : ""} — ${item.description}`,
        ),
        "These commands do not start model generation. The host owns conversation history, tools, approvals, and compaction.",
        ...(transport === "acp"
          ? ["Usage reads the separate managed HTTP account; it does not identify the CLI account."]
          : []),
      ].join("\n"),
    };
  try {
    if (name === "kiro-status") {
      if (transport === "acp") {
        const models = await acpCatalog({ signal, services });
        return {
          title: "Kiro status",
          text: `Transport: Kiro CLI ACP\nCLI metadata handshake: ready (${models.length} models)\nNo generation was requested. Usage uses the separate managed HTTP account.`,
        };
      }
      const status = await (services.getKiroAuthStatus ?? getKiroAuthStatus)({ authFile, account, useEnv, signal });
      signal?.throwIfAborted();
      return {
        title: "Kiro status",
        text: [
          "Transport: direct HTTP (no Kiro CLI required)",
          `Authentication: ${!status.loggedIn ? "signed out" : status.disabled ? "signed in; sign in again" : status.expired ? "expired" : "signed in"}`,
          ...(status.loggedIn
            ? [
                `Login type: ${singleLine(status.kind)}${status.provider ? ` (${singleLine(status.provider)})` : ""}`,
                ...(status.expiresAt ? [`Expires: ${singleLine(status.expiresAt)}`] : []),
                ...(status.kind !== "api-key" ? [`Refresh credential: ${status.refreshable ? "available" : "not available"}`] : []),
              ]
            : []),
          ...(!status.loggedIn || status.expired || status.disabled
            ? [
                "Run omp-kiro login (or import-cli) for the selected auth store. Status never refreshes or signs in automatically.",
              ]
            : []),
          "This is local credential status, not a network or generation check.",
        ].join("\n"),
      };
    }
    if (name === "kiro-models") {
      const models =
        transport === "acp"
          ? await acpCatalog({ signal, services })
          : await (services.discoverHttpModels ?? discoverHttpModels)({
              signal,
              authProvider: authProvider ?? ((options) => loadKiroServiceAuth({ ...options, authFile, account, useEnv })),
            });
      signal?.throwIfAborted();
      return {
        title: "Kiro models",
        text: modelListText(models, args),
      };
    }
    if (name === "kiro-profiles") {
      const profiles = await (services.fetchKiroProfileUsage ?? fetchKiroProfileUsage)({
        authFile, account,
        useEnv,
        signal,
      });
      signal?.throwIfAborted();
      return { title: "Kiro profiles", text: profileListText(profiles, { usage: true }) };
    }
    if (name === "kiro-accounts") {
      const accounts = await (services.listKiroAccounts ?? listKiroAccounts)({ authFile, useEnv });
      signal?.throwIfAborted();
      return { title: "Kiro accounts", text: accountsText(accounts) };
    }
    const usage = await (services.fetchKiroUsage ?? fetchKiroUsage)({
      authFile, account,
      useEnv,
      signal,
      ...(authProvider ? { authProvider } : {}),
    });
    signal?.throwIfAborted();
    return {
      title: "Kiro usage",
      text: `${transport === "acp" ? "Source: managed HTTP account (may differ from Kiro CLI login)\n" : ""}${usageText(usage)}`,
    };
  } catch (error) {
    throw safeFailure(error, name === "kiro-usage" ? "http" : transport, signal);
  }
}

/** Register real host actions separately from the reusable read-only queries. */
export function registerKiroCommands(pi, { transport = "http", authFile, services = {} } = {}) {
  const commands = getKiroCommands({ transport });
  const pending = new Set();
  let loginPending = false;
  for (const event of ["session_shutdown", "session_before_switch"])
    pi.on(event, () => {
      for (const controller of pending) controller.abort();
    });
  for (const command of commands)
    pi.registerCommand(command.name, {
      description: `${command.description}${command.argumentHint ? ` (${command.argumentHint})` : ""}`,
      async handler(args, ctx) {
        const controller = new AbortController();
        pending.add(controller);
        const signal = AbortSignal.any([
          controller.signal,
          ...(ctx.signal ? [ctx.signal] : []),
        ]);
        if (command.name === "kiro-login") {
          if (loginPending) {
            pending.delete(controller);
            ctx.ui?.notify?.("Kiro sign-in is already open.", "warning");
            return;
          }
          loginPending = true;
          try {
            await runKiroLoginCommand(args, ctx, { authFile, signal, onLogin: services.onLogin });
          } finally {
            pending.delete(controller);
            loginPending = false;
          }
          return;
        }
        let result;
        let profileChanged;
        const pinned = services.pinnedTarget?.(ctx.model?.provider);
        const profileOptions = pinned
          ? { authFile: pinned.target.authFile, account: pinned.target.account, useEnv: pinned.target.account === DEFAULT_ACCOUNT, signal }
          : { authFile, signal };
        // Shared by `/kiro-profile <selector>` and the no-argument picker.
        const selectProfile = async (selector) => {
          profileChanged = await (services.selectKiroProfile ?? selectKiroProfile)(selector, profileOptions);
          signal.throwIfAborted();
          await ctx.modelRegistry.refreshProvider("kiro-http");
          signal.throwIfAborted();
          let modelText = "Use /kiro-models and /kiro-model <id> to choose a model.";
          if (ctx.model?.provider === "kiro-http") {
            const model = ctx.modelRegistry.find("kiro-http", ctx.model.id);
            if (model) {
              if (!(await pi.setModel(model)))
                throw new KiroCommandError(
                  "OMP could not refresh the current Kiro session model. Use /kiro-model <id> before continuing.",
                  { code: "model_unavailable" },
                );
              modelText = `The current model, kiro-http/${singleLine(model.id)}, was refreshed.`;
            } else {
              modelText = "The previous session model is unavailable for this profile. Use /kiro-models and /kiro-model <id> before continuing; no unrelated model was selected.";
            }
          }
          return {
            title: "Kiro profile selected",
            text: [
              `${singleLine(profileChanged.name)} — ${singleLine(profileChanged.arn)}`,
              "Selection is persisted for this account. No generation was requested.",
              "kiro-http uses every listed profile, whichever one is selected.",
              modelText,
            ].join("\n"),
          };
        };
        try {
          signal.throwIfAborted();
          if (!pinned && ctx.model?.api === "kiro-cli-http" && ctx.model.provider !== "kiro-http" &&
              ["kiro-status", "kiro-models", "kiro-usage", "kiro-profile", "kiro-profiles"].includes(command.name))
            throw new KiroCommandError("This Kiro account profile is no longer usable. Sign in again or choose another Kiro model.", {
              code: "account_unavailable",
            });
          if (command.name === "kiro-models" && !pinned) await services.syncProfiles?.(ctx.modelRegistry, signal);
          if (command.name === "kiro-cost") {
            result = { title: "Kiro request costs", text: costText(ctx.sessionManager, args) };
          } else if (command.name === "kiro-models" && services.refreshManualModels) {
            const models = await services.refreshManualModels(pinned?.target.provider, signal);
            result = { title: "Kiro models", text: models.length ? modelListText(models, String(args ?? "").trim()) :
              "No Kiro models were available. Sign in with /kiro-login, or check /kiro-accounts for usable profiles." };
          } else if (command.kind === "query") {
            const accountQuery = ["kiro-status", "kiro-models", "kiro-usage"].includes(command.name);
            const target = (accountQuery || command.name === "kiro-profiles") && pinned;
            result = accountQuery && !pinned && services.pool
              ? await poolQuery(command.name, args, {
                pool: services.pool, sessionId: ctx.sessionManager?.getSessionId?.(), signal,
              })
              : await executeKiroQuery(command.name, args, {
                transport,
                authFile: target ? target.target.authFile : authFile,
                ...(target ? { account: target.target.account, authProvider: target.authProvider, useEnv: target.target.account === DEFAULT_ACCOUNT } : {}),
                signal,
                services,
              });
            if (target)
              result.text += `\nAccount profile: ${singleLine(target.target.label)} (${target.target.provider})`;
            if (command.name === "kiro-status" && ctx.model)
              result.text += `\nSession model: ${singleLine(ctx.model.provider)}/${singleLine(ctx.model.id)}`;
          } else if (command.name === "kiro-profile" && !String(args).trim()) {
            const interactive = ctx.hasUI === true && typeof ctx.ui?.select === "function";
            // Picking changes shared state: refuse before any dialog is shown.
            if (interactive) requireIdle(ctx);
            const profiles = await (services.listKiroProfiles ?? listKiroProfiles)(profileOptions);
            signal.throwIfAborted();
            if (!interactive || !profiles.profiles.length) {
              result = { title: "Kiro profile selection", text: profileListText(profiles) };
            } else {
              const choices = profileChoices(profiles);
              const label = await ctx.ui.select(
                "Select a Kiro profile for this account",
                [...choices.keys()],
                { signal },
              );
              signal.throwIfAborted();
              const profile = choices.get(label);
              if (label === undefined)
                result = {
                  title: "Kiro profile unchanged",
                  text: "Selection cancelled. The Kiro profile is unchanged.",
                };
              else if (!profile)
                throw new KiroCommandError(
                  "The chosen option does not match a listed Kiro profile. The profile is unchanged.",
                  { code: "invalid_profile" },
                );
              else if (profile.arn === profiles.selectedArn)
                result = {
                  title: "Kiro profile unchanged",
                  text: `${singleLine(profile.name)} — ${singleLine(profile.arn)} is already selected. Nothing was changed.`,
                };
              else {
                // The dialog may have stayed open while a turn started.
                requireIdle(ctx);
                result = await selectProfile(profile.arn);
              }
            }
          } else {
            requireIdle(ctx);
            if (command.name === "kiro-reset") {
              if (String(args).trim())
                throw new KiroCommandError("/kiro-reset does not accept arguments.", {
                  code: "invalid_arguments",
                });
              await (services.closeSession ?? closeSession)(ctx.sessionManager.getSessionId());
              result = {
                title: "Kiro connection reset",
                text: "The ACP connection is closed. OMP history is unchanged; the next turn reconnects with that history.",
              };
            } else if (command.name === "kiro-profile") {
              result = await selectProfile(String(args).trim());
            } else {
              const value = String(args).trim();
              if (!value || /\s/.test(value))
                throw new KiroCommandError("Usage: /kiro-model <id|provider/id>. List IDs with /kiro-models.", {
                  code: "invalid_arguments",
                });
              const unpinned = transport === "http" ? "kiro-http" : "kiro-cli";
              // Model IDs may contain "/": only a known Kiro provider prefix qualifies one.
              const prefix = value.slice(0, Math.max(value.indexOf("/"), 0));
              const qualified = prefix === unpinned || Boolean(prefix && services.pinnedTarget?.(prefix));
              const currentPinned = pinned?.target.provider ?? (
                transport === "http" && ctx.model?.api === "kiro-cli-http" && ctx.model.provider !== unpinned
                  ? ctx.model.provider : undefined
              );
              if (!qualified && currentPinned && !pinned)
                throw new KiroCommandError("This Kiro account profile is no longer usable. Run /kiro-accounts or explicitly select a provider with /kiro-model <provider/id>.", {
                  code: "account_unavailable",
                });
              const provider = qualified ? prefix : currentPinned ?? unpinned;
              const id = qualified ? value.slice(prefix.length + 1) : value;
              await ctx.modelRegistry.refreshProvider(provider);
              signal.throwIfAborted();
              const model = ctx.modelRegistry.find(provider, id);
              if (!model)
                throw new KiroCommandError(
                  "That Kiro model is not in the current host catalog. List IDs with /kiro-models.",
                  { code: "unknown_model" },
                );
              if (!(await pi.setModel(model)))
                throw new KiroCommandError(
                  "OMP could not select the Kiro model. Check the provider configuration and authentication.",
                  { code: "model_unavailable" },
                );
              result = {
                title: "Kiro model selected",
                text: `${provider}/${singleLine(model.id)} is now the session model. No generation was requested.`,
              };
            }
          }
          if (["kiro-accounts", "kiro-profiles", "kiro-profile"].includes(command.name))
            // Listing saved this store's catalog; register newly visible account profiles.
            await services.onAccountsChanged?.(ctx.modelRegistry, signal);
          signal.throwIfAborted();
        } catch (error) {
          const failure = safeFailure(error, transport, signal);
          result = {
            title: profileChanged ? "Kiro profile selected; host refresh incomplete" : "Kiro command failed",
            text:
              `${profileChanged ? `Selection already changed to ${singleLine(profileChanged.name)} (${singleLine(profileChanged.arn)}) for this account. No generation was requested. The host catalog/current model refresh did not complete; use /kiro-models and /kiro-model <id> before continuing.\n` : ""}` +
              (failure?.name === "TimeoutError"
                ? "Kiro metadata request timed out. Check your connection and try again."
                : signal.aborted || failure?.name === "AbortError"
                  ? "Kiro command cancelled."
                  : failure.message),
          };
        } finally {
          pending.delete(controller);
        }
        pi.sendMessage(
          {
            customType: "kiro-command",
            content: `${result.title}\n\n${result.text}`,
            display: true,
            excludeFromContext: true,
          },
          { triggerTurn: false },
        );
      },
    });
}
