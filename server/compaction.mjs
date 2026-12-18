import contextPricing from "./context-pricing.json" with { type: "json" };

function compactionLimits(pricing) {
  const limits = new Map();
  for (const { thresholdTokens, family, rates } of pricing) {
    // Keep 10% for the next prompt/tool results. OMP's trigger is not a hard limit.
    const trigger = Math.floor(thresholdTokens * 0.9);
    const ids = Object.keys(rates);
    if (family) ids.push(family);
    for (const id of ids) {
      // Match exact catalog spellings, including 6-luna / 6.0-luna / 6-0-luna.
      limits.set(id, trigger);
      const decimal = id.replace(/-(\d+)-(?=[a-z])/, "-$1.0-");
      if (decimal !== id) limits.set(decimal, trigger);
      if (decimal.includes(".")) limits.set(decimal.replaceAll(".", "-"), trigger);
    }
  }
  return limits;
}

// OMP exposes these package exports from both the CLI bundle and source installs.
// Keep them lazy: explicit off and ACP need no compaction support from the host.
async function loadCompaction() {
  const [{ findScopedSettings }, context, { matchModelCompactionThreshold }, { resolveThresholdTokens }] =
    await Promise.all([
      import("@oh-my-pi/pi-coding-agent/config/settings"),
      import("@oh-my-pi/pi-coding-agent/session/context-settings"),
      import("@oh-my-pi/pi-coding-agent/config/compaction-threshold"),
      import("@oh-my-pi/pi-agent-core/compaction"),
    ]);
  return {
    findScopedSettings, matchModelCompactionThreshold, resolveThresholdTokens,
    compaction: context.cfgCompaction,
    thresholds: context.cfgCompactionModelThresholds,
    thresholdsEnabled: context.cfgCompactionModelThresholdsEnabled,
  };
}

/** Install only exact, session-local compaction points for this extension's HTTP routes. */
export async function registerKiroCompaction(pi, routes, {
  mode = process.env.OMP_KIRO_COMPACTION, load = loadCompaction, pricing = contextPricing,
} = {}) {
  if (mode === "off") return;
  const implicit = mode === undefined;
  const automatic = implicit || mode === "auto";
  const cap = automatic ? Infinity : Number(mode);
  if (!automatic && (!/^[1-9]\d*$/.test(mode) || !Number.isSafeInteger(cap) || cap < 32_000))
    throw new Error("OMP_KIRO_COMPACTION must be off, auto or an integer token cap of at least 32000");

  // Older hosts can still run the HTTP provider. Only require the optional
  // compaction APIs when the user explicitly requested them.
  let host;
  try {
    host = await load();
  } catch (error) {
    if (implicit && ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(error.code))
      return;
    throw error;
  }
  const { findScopedSettings, compaction, thresholds, thresholdsEnabled, matchModelCompactionThreshold,
    resolveThresholdTokens } = host;
  if (!findScopedSettings || !compaction || !thresholds?.override || !thresholdsEnabled ||
      !matchModelCompactionThreshold || !resolveThresholdTokens) {
    if (implicit) return;
    throw new Error("OMP_KIRO_COMPACTION requires OMP with per-model compaction points");
  }

  const limits = compactionLimits(pricing);
  function collect(entries, registry, existing, policy) {
    for (const provider of routes.keys()) {
      for (const model of registry.getProviderModels(provider)) {
        if (model.api !== "kiro-cli-http" || model.provider !== provider) continue;
        const limit = limits.get(model.id.toLowerCase());
        if (!limit) continue;
        const trigger = Math.min(limit, cap);
        if (!(model.contextWindow > trigger) || trigger <= policy.keepRecentTokens ||
            trigger >= resolveThresholdTokens(model.contextWindow, policy)) continue;
        const key = `${provider}/${model.id}`;
        if (Object.hasOwn(existing, key) || matchModelCompactionThreshold(existing, model)) continue;
        // Plain numbers are a base scaled by OMP's global policy, not fixed triggers.
        entries.set(key, `f${trigger}`);
      }
    }
  }

  const sessions = new WeakMap();
  function sync(event, ctx) {
    // Resolve inside the handler: concurrent OMP sessions may share a cwd but not their settings.
    const settings = findScopedSettings();
    if (!settings) throw new Error("No active OMP settings for OMP_KIRO_COMPACTION");
    const previous = sessions.get(settings);
    if (event.type === "before_agent_start" && previous?.revision === settings.revision &&
        previous?.model === ctx.model && previous?.routeCount === routes.size) return;

    // An override replaces this layer's record, then OMP deep-merges it over lower
    // layers. Never promote persisted settings into overrides or erase another edit.
    const own = settings.ownOverrideValue(thresholds);
    let retained = own;
    let removed = 0;
    if (previous) {
      for (const [key, value] of previous.entries) {
        if (own?.[key] !== value) continue;
        if (retained === own) retained = { ...own };
        delete retained[key];
        removed++;
      }
    }
    const entries = new Map();
    const closing = event.type === "session_shutdown";
    if (!closing && own !== null && thresholdsEnabled.get(settings)) {
      const policy = compaction.get(settings);
      if (policy.enabled) {
        const existing = removed ? { ...settings.underlyingValue(thresholds), ...retained } : thresholds.get(settings);
        collect(entries, ctx.modelRegistry, existing, policy);
      }
    }
    const hadLayer = removed ? previous.hadLayer : own !== undefined;
    let changed = removed !== entries.size;
    for (const [key, value] of entries) {
      if (own?.[key] !== value) changed = true;
      if (retained === own) retained = { ...own };
      retained[key] = value;
    }
    if (changed) thresholds.override(settings, hadLayer || Object.keys(retained).length ? retained : undefined);
    if (closing) sessions.delete(settings);
    else sessions.set(settings, { entries, hadLayer, revision: settings.revision, model: ctx.model, routeCount: routes.size });
  }
  pi.on("session_start", sync);
  pi.on("session_switch", sync);
  pi.on("before_agent_start", sync);
  pi.on("session_shutdown", sync);
}
