import { AssistantMessageEventStream, toolWireSchema } from "@oh-my-pi/pi-ai";
import { closeSession, discoverModels, runTurn } from "./server/bridge.mjs";
import { createHttpTransport, discoverHttpModels } from "./server/http.mjs";
import { registerKiroCommands } from "./server/commands.mjs";
import { abortableRequest, isTransientNetworkError, isTlsError } from "./server/network.mjs";
import { registerKiroWebSearch } from "./server/web.mjs";
import { pinnedKiroAuth, readKiroAuth } from "./server/auth.mjs";
import { DEFAULT_ACCOUNT, kiroAccountTargets, listKiroAccounts, pinnedKiroTargets } from "./server/accounts.mjs";
import { cachedKiroRouteModels, pooledKiroModelRows, providerModels, refreshManagedKiroCatalog } from "./server/catalog-refresh.mjs";
import { kiroCatalogAccountId, readKiroModelCatalog } from "./server/model-catalog.mjs";
import { kiroThinkingConfig } from "./server/effort.mjs";
import { createKiroPool, KiroPoolError, noKiroAccount } from "./server/pool.mjs";
import { createUsageCache } from "./server/usage-cache.mjs";

// The unpinned HTTP provider: a pool of every signed-in account profile.
const POOL = "kiro-http";

const unavailableAccount = () =>
  new Error("This Kiro account profile is no longer usable. Sign in again or choose another Kiro model; no replacement model was selected.");

function streamKiro(model, context, options = {}, transport, route) {
  const stream = new AssistantMessageEventStream();
  const message = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    // Missing upstream usage is unknown, not a claim of free requests.
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  async function run() {
    // Each content block keeps the index where it was appended; text and
    // reasoning phases alternate as separate blocks in wire order.
    let text;
    let textIndex;
    let thinking;
    let thinkingIndex;
    // Once output is shown, a refused profile can no longer be swapped out.
    let published = false;
    const append = (block) => {
      published = true;
      return message.content.push(block) - 1;
    };
    const endText = () => {
      if (!text) return;
      stream.push({ type: "text_end", contentIndex: textIndex, content: text.text, partial: message });
      text = undefined;
    };
    const endThinking = () => {
      if (!thinking) return;
      stream.push({ type: "thinking_end", contentIndex: thinkingIndex, content: thinking.thinking, partial: message });
      thinking = undefined;
    };
    stream.push({ type: "start", partial: message });
    try {
      options.signal?.throwIfAborted();
      if (!route) throw unavailableAccount();
      // ArkType parameters are callable; JSON.stringify alone drops the schema.
      // Use the same wire projection for native HTTP tools and the ACP relay.
      const turnContext = context.tools?.length ? {
        ...context,
        tools: context.tools.map((tool) => ({
          name: tool.name, description: tool.description, parameters: toolWireSchema(tool),
        })),
      } : context;
      const excluded = new Set();
      let refusal;
      let outcome;
      for (;;) {
        let lease;
        try {
          lease = await route.acquire({
            modelId: model.id, context, sessionId: options.sessionId, signal: options.signal, excluded,
          });
        } catch (error) {
          // No other profile can take the turn: report the refusal itself.
          if (refusal && error instanceof KiroPoolError) throw refusal;
          throw error;
        }
        // The pool's advertised row can belong to a different profile.
        const modelRequestFieldsSchema = lease.nativeModel?.additionalModelRequestFieldsSchema;
        const thinkingConfig = kiroThinkingConfig(modelRequestFieldsSchema);
        // Custom APIs bypass OMP's built-in off/floor normalization.
        const off = options.forceReasoningOff || options.disableReasoning ||
          (thinkingConfig !== undefined && options.reasoning === undefined);
        const useMinimumEffort = off && thinkingConfig?.requiresEffort;
        try {
          outcome = await lease.runTurn({
            model: model.id,
            context: turnContext,
            cwd: options.cwd ?? process.cwd(),
            signal: options.signal,
            sessionId: options.sessionId,
            ...(transport === "http" ? {
              contextWindow: lease.nativeModel.contextWindow ?? model.contextWindow,
              modelMaxTokens: lease.nativeModel.maxTokens ?? model.maxTokens,
              maxTokens: options.maxTokens,
              hideThinkingSummary: options.hideThinkingSummary,
              acceptEmptyResponse: options.acceptEmptyResponse,
              continuePartial: true,
              modelRequestFieldsSchema,
              reasoning: useMinimumEffort ? thinkingConfig.efforts[0] : options.reasoning,
              disableReasoning: off && !useMinimumEffort,
              // The transport owns each block and has already applied text and
              // signature updates; signatures and opaque data never become deltas.
              onReasoning({ type, block, delta }) {
                if (type === "start") {
                  endText();
                  endThinking();
                  thinking = block;
                  thinkingIndex = append(block);
                  stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: message });
                } else if (type === "delta") {
                  if (block === thinking && delta)
                    stream.push({ type: "thinking_delta", contentIndex: thinkingIndex, delta, partial: message });
                } else if (type === "end") {
                  if (block === thinking) endThinking();
                } else if (type === "redacted") {
                  endText();
                  endThinking();
                  append(block);
                }
              },
            } : {}),
            onText(delta) {
              if (!delta) return;
              endThinking();
              if (!text) {
                text = { type: "text", text: "" };
                textIndex = append(text);
                stream.push({ type: "text_start", contentIndex: textIndex, partial: message });
              }
              text.text += delta;
              stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: message });
            },
          });
        } catch (error) {
          if (published || options.signal?.aborted || !lease.refused || !(await lease.refused(error)))
            throw error;
          excluded.add(lease.id);
          refusal = error;
          continue;
        }
        if (lease.id) message.kiroRoute = lease.id;
        break;
      }
      options.signal?.throwIfAborted();
      endText();
      endThinking();
      const toolCalls = outcome.toolCalls ?? (outcome.toolCall ? [outcome.toolCall] : []);
      for (const toolCall of toolCalls) {
        const contentIndex = message.content.length;
        message.content.push(toolCall);
        stream.push({ type: "toolcall_start", contentIndex, partial: message });
        stream.push({
          type: "toolcall_delta",
          contentIndex,
          delta: JSON.stringify(toolCall.arguments),
          partial: message,
        });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      }
      if (outcome.usage) message.usage = outcome.usage;
      else if (transport === "http") message.usage.tokensMissing = true;
      if (outcome.responseId) message.responseId = outcome.responseId;
      if (outcome.upstreamModel) message.upstreamModel = outcome.upstreamModel;
      if (outcome.stopDetails) message.stopDetails = outcome.stopDetails;
      message.stopReason = toolCalls.length ? "toolUse" : (outcome.stopReason ?? "stop");
      stream.push({ type: "done", reason: message.stopReason, message });
    } catch (error) {
      endText();
      endThinking();
      message.stopReason = options.signal?.aborted ? "aborted" : "error";
      const billedFailure = transport === "http" && message.stopReason === "error" &&
        error?.metered;
      if (transport === "http") {
        if (error?.stopDetails) message.stopDetails = error.stopDetails;
        if (error?.responseId) message.responseId = error.responseId;
        if (error?.usage) {
          const { usage } = error;
          // Failed-attempt input counts can independently trigger host
          // compaction. Keep output and credits without that replay cue.
          const input = usage.input + usage.cacheRead + usage.cacheWrite;
          message.usage = billedFailure && model.contextWindow > 0 &&
            Math.max(usage.contextTokens ?? 0, input) > model.contextWindow
            ? { ...usage, input: 0, cacheRead: 0, cacheWrite: 0, contextTokens: undefined }
            : usage;
        } else if (published || billedFailure) message.usage.tokensMissing = true;
        if (error?.upstreamModel) message.upstreamModel = error.upstreamModel;
        // Both OMP 18.22.1 and upstream classify "prompt is too long" as
        // context overflow, but an HTTP 429 status vetoes that text evidence.
        if (!error?.contextOverflow && !billedFailure && Number.isFinite(error?.status))
          message.errorStatus = error.status;
      }
      // OMP can replay context overflows too. Do not hand it any retry
      // evidence after billing, even when a distinct continuation overflowed.
      if (billedFailure)
        message.errorMessage = "Kiro did not finish the billed response. It was not replayed.";
      else if (error?.contextOverflow)
        message.errorMessage = error.message;
      else if (transport === "http" && !options.signal?.aborted && isTransientNetworkError(error))
        message.errorMessage = "Kiro HTTP network error: The socket connection was closed unexpectedly before the response completed.";
      else if (transport === "http" && isTlsError(error))
        message.errorMessage = "Kiro TLS certificate verification failed; check the approved CA configuration.";
      else
        message.errorMessage = error instanceof Error ? error.message : String(error);
      if (transport === "http" && !billedFailure && !error?.contextOverflow &&
          Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0)
        message.errorMessage += ` retry-after-ms=${Math.ceil(error.retryAfterMs)}`;
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } finally {
      stream.end();
    }
  }
  void run();
  return stream;
}


/**
 * One account profile with its own auth, model catalog and native schemas.
 * `seed` is an offline snapshot catalog bound to this profile.
 */
function accountEntry(target, seed, manualDiscovery) {
  const authProvider = pinnedKiroAuth({
    authFile: target.authFile,
    profileArn: target.arn ?? undefined,
    useEnv: target.account === DEFAULT_ACCOUNT,
  });
  let models = seed;
  let pending;
  const load = () => {
    if (!pending) {
      const request = discoverHttpModels({ authProvider }).then((catalog) => {
        models = catalog;
        return catalog;
      });
      pending = request;
      void request.finally(() => {
        if (pending === request) pending = undefined;
      }).catch(() => {});
    }
    return pending;
  };
  const refresh = (signal) => (signal ? abortableRequest(load, signal) : load());
  // Host cache hits skip fetchDynamicModels in a new process.
  const catalog = manualDiscovery
    ? async (signal) => await cachedKiroRouteModels(target, { signal }) ?? []
    : async (signal) => models ?? refresh(signal);
  const modelFor = async (id, signal) => {
    const row = (await catalog(signal)).find((model) => model.id === id);
    if (!row)
      throw new Error(`This model is unavailable for Kiro ${target.label}. List its models with /kiro-models; no replacement model was selected.`);
    return row;
  };
  const runPinned = createHttpTransport({ authProvider, provider: target.provider });
  return {
    target,
    authProvider,
    catalog,
    refresh,
    modelFor,
    discover: async () => providerModels(await load(), "http", target.label),
    // Pool turns keep kiro-http history and tag replayable reasoning with this profile.
    runPooled: createHttpTransport({ authProvider, provider: POOL, route: target.provider }),
    route: {
      acquire: async ({ modelId, signal }) => ({
        nativeModel: await modelFor(modelId, signal),
        runTurn: runPinned,
      }),
    },
  };
}

/** The profile that served this session's latest pooled answer, also after a restart. */
function lastPooledRoute(context) {
  return context.messages?.findLast((message) =>
    message.role === "assistant" && message.provider === POOL && message.api === "kiro-cli-http" &&
    typeof message.kiroRoute === "string")?.kiroRoute;
}

export default async function kiroExtension(pi) {
  const transport = process.env.OMP_KIRO_TRANSPORT || "http";
  if (transport !== "acp" && transport !== "http") {
    throw new Error("OMP_KIRO_TRANSPORT must be acp or http");
  }
  pi.on("session_shutdown", (_event, ctx) => closeSession(ctx.sessionManager.getSessionId()));
  pi.on("agent_end", (event, ctx) => {
    const assistant = event.messages.findLast((message) => message.role === "assistant");
    if (assistant?.stopReason === "aborted") {
      return closeSession(ctx.sessionManager.getSessionId());
    }
  });
  pi.on("session_before_switch", (_event, ctx) => closeSession(ctx.sessionManager.getSessionId()));
  const provider = transport === "http" ? POOL : "kiro-cli";
  // Every Kiro provider shares one API; the model's provider selects its account route.
  const routes = new Map();
  const streamSimple = (model, context, options) =>
    streamKiro(model, context, options, transport, routes.get(model.provider));
  const providerConfig = (catalog) => ({
    baseUrl: "https://kiro-cli.invalid/",
    apiKey: "kiro-cli-managed-auth",
    api: `kiro-cli-${transport}`,
    ...catalog,
    streamSimple,
  });
  const registerProvider = (catalog) => pi.registerProvider(provider, providerConfig(catalog));
  if (transport === "acp") {
    routes.set(provider, { acquire: async () => ({ runTurn }) });
    registerProvider({ fetchDynamicModels: async () => providerModels(await discoverModels(), "acp") });
    registerKiroCommands(pi, { transport, services: {} });
    return;
  }
  const discovery = process.env.OMP_KIRO_DISCOVERY;
  if (discovery !== undefined && discovery !== "manual" && discovery !== "automatic")
    throw new Error("OMP_KIRO_DISCOVERY must be manual or automatic");
  const manualDiscovery = discovery === "manual";

  // Every usable account profile, keyed by its provider ID. Entries survive
  // re-reads while their store, ARN and label stay the same.
  const entries = new Map();
  let snapshotSeed;
  const syncTargets = async () => {
    const { targets } = kiroAccountTargets(await listKiroAccounts());
    const wanted = new Map(targets.map((target) => [target.provider, target]));
    for (const [name, entry] of entries) {
      const next = wanted.get(name);
      if (!next || next.authFile !== entry.target.authFile || next.arn !== entry.target.arn ||
          next.label !== entry.target.label)
        entries.delete(name);
    }
    for (const target of targets) {
      if (entries.has(target.provider)) continue;
      const seeded = snapshotSeed && target.account === DEFAULT_ACCOUNT && (target.arn ?? null) === snapshotSeed.arn;
      entries.set(target.provider, accountEntry(target, seeded ? snapshotSeed.models : undefined, manualDiscovery));
    }
    return targets;
  };
  const pool = createKiroPool({
    entries: async () => (await syncTargets()).map((target) => entries.get(target.provider)),
    usage: createUsageCache(),
  });
  const poolModels = async () => providerModels(await pool.models(), "http");
  routes.set(provider, {
    async acquire({ modelId, context, sessionId, signal, excluded }) {
      const entry = await pool.select({ modelId, sessionId, preferred: lastPooledRoute(context), excluded, signal });
      return {
        id: entry.target.provider,
        nativeModel: await entry.modelFor(modelId, signal),
        runTurn: entry.runPooled,
        refused: (error) => pool.refused(entry, error, sessionId),
      };
    },
  });

  // Pinned providers: the registered subset of account profiles.
  const pinned = new Map();
  const pendingPinRefresh = new Set();
  const publishedManual = new Map();
  const registerManual = (name, models) => {
    // OMP replaces nonempty static catalogs, but an empty models array does
    // not remove existing overlays. Remove that registration before clearing.
    if (models.length === 0 && publishedManual.get(name) > 0) pi.unregisterProvider(name);
    publishedManual.set(name, models.length);
    pi.registerProvider(name, providerConfig({ models }));
  };
  const reconcilePinned = async (registry, signal) => {
    let targets, wanted;
    try {
      targets = await syncTargets();
      wanted = new Map(pinnedKiroTargets(targets).map((target) => [target.provider, entries.get(target.provider)]));
    } catch {
      // An unreadable accounts directory keeps the current registrations.
      return;
    }
    signal?.throwIfAborted();
    for (const [name, entry] of pinned) {
      const next = wanted.get(name);
      if (next === entry) {
        wanted.delete(name);
        continue;
      }
      pinned.delete(name);
      routes.delete(name);
      if (!next) {
        pendingPinRefresh.delete(name);
        publishedManual.delete(name);
        pi.unregisterProvider(name);
      }
    }
    for (const entry of wanted.values()) {
      pinned.set(entry.target.provider, entry);
      routes.set(entry.target.provider, entry.route);
      if (!manualDiscovery) {
        pi.registerProvider(entry.target.provider, providerConfig({ fetchDynamicModels: entry.discover }));
        if (registry) pendingPinRefresh.add(entry.target.provider);
      }
    }
    if (manualDiscovery) {
      const rows = await Promise.all(targets.map(async (target) => {
        try {
          return await cachedKiroRouteModels(target, { signal }) ?? [];
        } catch {
          signal?.throwIfAborted();
          return [];
        }
      }));
      signal?.throwIfAborted();
      const byProvider = new Map(targets.map(({ provider }, index) => [provider, rows[index]]));
      const pooled = pooledKiroModelRows(rows);
      registerManual(provider, providerModels(pooled, "http"));
      for (const { target } of pinned.values())
        registerManual(target.provider, providerModels(byProvider.get(target.provider) ?? [], "http", target.label));
      return { pooled, byProvider };
    }
    if (!registry || !pendingPinRefresh.size) return;
    // Runtime registration installs the dynamic callbacks but does not load
    // them into OMP's available models. Restrict refresh to these providers.
    if (typeof registry.refreshDiscoverableProviders === "function") {
      await registry.refreshDiscoverableProviders([...pendingPinRefresh], "online");
      pendingPinRefresh.clear();
    } else {
      for (const name of pendingPinRefresh) {
        signal?.throwIfAborted();
        await registry.refreshProvider(name);
        pendingPinRefresh.delete(name);
      }
    }
  };
  let syncing = Promise.resolve();
  const syncPinnedProviders = (registry, signal) => {
    const reconcile = () => reconcilePinned(registry, signal);
    return (syncing = syncing.then(reconcile, reconcile));
  };

  // An explicit offline snapshot lists kiro-http models at startup. It is
  // bound to the default account's profile, whose pooled entry reuses it.
  const catalogFile = process.env.OMP_KIRO_MODEL_CATALOG_FILE;
  if (manualDiscovery && catalogFile !== undefined)
    throw new Error("Use OMP_KIRO_DISCOVERY=manual without OMP_KIRO_MODEL_CATALOG_FILE.");
  let snapshotActive = false;
  let snapshotAccountId = null;
  let models;
  if (catalogFile !== undefined) {
    try {
      const auth = await readKiroAuth();
      const rows = await readKiroModelCatalog(catalogFile, { auth });
      models = providerModels(rows, "http");
      snapshotAccountId = kiroCatalogAccountId(auth);
      snapshotSeed = { arn: auth.kind === "api-key" ? null : auth.profile_arn ?? null, models: rows };
    } catch (error) {
      // Keep the snapshot registration offline even when this login is dead.
      // An explicit model refresh can adopt a replacement login.
      if (error?.code !== "credential_disabled") throw error;
      models = [];
    }
    snapshotActive = true;
  }
  const useLiveCatalog = () => {
    const notice = snapshotActive
      ? "The configured model snapshot belongs to the previous profile and is bypassed in this process. Regenerate it with models.cmd before restarting with that snapshot."
      : undefined;
    snapshotActive = false;
    snapshotSeed = undefined;
    registerProvider({ models: [], fetchDynamicModels: poolModels });
    return notice;
  };
  const checkSnapshotIdentity = async () => {
    if (!snapshotActive) return;
    let accountId;
    try {
      accountId = kiroCatalogAccountId(await readKiroAuth());
    } catch {
      return;
    }
    if (accountId !== snapshotAccountId) useLiveCatalog();
  };
  // Startup snapshots remain authoritative until the default account changes.
  if (!manualDiscovery)
    registerProvider(models !== undefined ? { models } : { fetchDynamicModels: poolModels });
  // A host may discover every dynamic registration on its startup drain.
  // A default-account snapshot cannot seed other accounts; explicitly
  // reconcile those providers with /kiro-accounts when ready to go online.
  if (catalogFile === undefined) await syncPinnedProviders();
  const catalogCommand = process.env.PASEO_OMP_CATALOG_COMMAND;
  if (manualDiscovery && /^paseo-catalog-[a-f0-9]{32}$/.test(catalogCommand)) {
    pi.on("session_start", (_event, ctx) => {
      if (ctx.mode !== "rpc" || !ctx.hasUI) return;
      pi.registerCommand(catalogCommand, {
        description: "Passession internal model catalog refresh",
        async handler(args, ctx) {
          const { requestId, provider, modelId } = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
          if (typeof requestId !== "string") return;
          let refreshed = false;
          if (ctx.isIdle() && typeof modelId === "string" &&
              (provider === POOL || /^kiro-[a-z0-9-]+-[a-z0-9]+$/.test(provider))) {
            try {
              // Settings can write new catalogs after this session starts. Only read the
              // local account stores; never discover online or select a different route.
              const catalog = await syncPinnedProviders();
              const rows = provider === POOL ? catalog?.pooled : pinned.has(provider) && catalog?.byProvider.get(provider);
              if (rows && rows.some(row => row.id === modelId)) {
                const model = ctx.modelRegistry.find(provider, modelId);
                refreshed = model?.provider === provider && model.id === modelId;
              }
            } catch { /* Keep the original model-not-found error. */ }
          }
          ctx.ui.notify("PASEO_COMMAND_RESULT " + JSON.stringify({ requestId, result: { refreshed } }), "info");
        },
      });
    });
  }

  const refreshManualModels = async (selectedProvider, signal, account) => {
    let catalog;
    try {
      await refreshManagedKiroCatalog({ signal, account });
    } finally {
      // Keep registrations tied to the current stores even if a request
      // failed or was cancelled after some catalog writes had committed.
      catalog = await syncPinnedProviders();
    }
    return selectedProvider ? catalog?.byProvider.get(selectedProvider) ?? [] : catalog?.pooled ?? [];
  };

  const onLogin = async (account, registry, signal) => {
    for (const [name, entry] of entries)
      if (entry.target.account === account) entries.delete(name);
    if (manualDiscovery) {
      await refreshManualModels(undefined, signal, account);
    } else {
      if (account === DEFAULT_ACCOUNT && snapshotActive) useLiveCatalog();
      await syncPinnedProviders(registry);
      signal.throwIfAborted();
      await registry.refreshProvider(provider);
    }
  };

  // kiro-http and non-Kiro models search with the session's pooled profile,
  // or else the first signed-in one, resolved once per tool call.
  const pooledSearchAuth = (sessionId) => {
    let entry;
    return async (options) => {
      if (!entry) {
        const [first] = await syncTargets();
        entry = entries.get(pool.sessionRoute(sessionId)) ?? entries.get(first?.provider);
        if (!entry) throw noKiroAccount();
      }
      return entry.authProvider(options);
    };
  };
  registerKiroWebSearch(pi, {
    authProviderFor(model, ctx) {
      if (model?.api === "kiro-cli-http" && model.provider !== provider)
        return pinned.get(model.provider)?.authProvider ?? (() => { throw unavailableAccount(); });
      return pooledSearchAuth(ctx?.sessionManager?.getSessionId?.());
    },
  });
  registerKiroCommands(pi, {
    transport,
    services: {
      onBeforeModelRefresh: checkSnapshotIdentity,
      onProfileChanged: async () => (snapshotActive ? useLiveCatalog() : undefined),
      pinnedTarget: (name) => pinned.get(name),
      onAccountsChanged: syncPinnedProviders,
      onLogin,
      ...(manualDiscovery ? { refreshManualModels } : {}),
      pool: {
        models: (signal) => pool.models(signal),
        usage: (signal) => pool.usage(signal),
        accounts: () => listKiroAccounts(),
        sessionRoute: (sessionId) => pool.sessionRoute(sessionId),
      },
    },
  });
}
