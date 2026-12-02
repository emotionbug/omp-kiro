import { KiroAuthError } from "./auth.mjs";
import { isKiroQuotaError, KiroHttpError } from "./http.mjs";
import { abortableRequest } from "./network.mjs";
import { checkKiroUsage } from "./usage-cache.mjs";

export class KiroPoolError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "KiroPoolError";
    this.code = code;
  }
}

export const noKiroAccount = () => new KiroPoolError(
  "No usable Kiro account profile is signed in for kiro-http. Run omp-kiro accounts, then sign in again with omp-kiro login --account <name>.",
  "no_account",
);

/** Usage cache key: account names cannot contain ":". */
export const usageKey = (target) => `${target.account}:${target.provider}`;

/** A login this turn cannot use, rejected before any generation was billed. */
function isUnusable(error) {
  return error instanceof KiroAuthError ||
    (error instanceof KiroHttpError && !error.metered && (error.status === 401 || error.status === 403));
}

/**
 * kiro-http's account profile pool. A session sticks to one randomly chosen
 * profile with remaining credits so native prompt caching and signed
 * reasoning stay with the account that produced them.
 *
 * `entries()` returns the current account entries: `{ target, authProvider,
 * catalog(signal), refresh(signal) }`; `catalog` may reuse a loaded catalog.
 */
export function createKiroPool({ entries, usage, random = Math.random, checkUsage = checkKiroUsage }) {
  const sessions = new Map();

  async function catalogs(list, signal, fresh = false) {
    const settled = await Promise.allSettled(list.map((entry) => (fresh ? entry.refresh : entry.catalog)(signal)));
    signal?.throwIfAborted();
    return settled;
  }

  function usageOf(entry, signal) {
    const request = usage.get(usageKey(entry.target), () => checkUsage(entry.authProvider));
    return signal ? abortableRequest(() => request, signal) : request;
  }

  async function stickyEntry(list, modelId, preferred, signal) {
    const entry = list.find(({ target }) => target.provider === preferred);
    if (!entry) return undefined;
    try {
      if (!(await entry.catalog(signal)).some((model) => model.id === modelId)) return undefined;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
    // Stay without asking again; leave only on a recorded refusal.
    const cached = await usage.peek(usageKey(entry.target));
    return cached?.state === "exhausted" || cached?.state === "unusable" ? undefined : entry;
  }

  return {
    /** Union of every signed-in profile's freshly listed catalog, in account order. */
    async models(signal) {
      const list = await entries();
      if (!list.length) throw noKiroAccount();
      const settled = await catalogs(list, signal, true);
      if (settled.every(({ status }) => status === "rejected")) throw settled[0].reason;
      const models = new Map();
      for (const result of settled)
        if (result.status === "fulfilled")
          for (const model of result.value) if (!models.has(model.id)) models.set(model.id, model);
      return [...models.values()];
    },

    /** Pick the session's profile for `modelId`, excluding profiles that already refused this turn. */
    async select({ modelId, sessionId, preferred, excluded = new Set(), signal }) {
      const list = (await entries()).filter(({ target }) => !excluded.has(target.provider));
      if (!list.length) {
        if (excluded.size)
          throw new KiroPoolError(
            `Every Kiro account profile that offers ${modelId} refused this request for credits or sign-in. Check /kiro-usage and /kiro-accounts.`,
            "exhausted",
          );
        throw noKiroAccount();
      }
      const remember = (entry) => {
        if (sessionId) sessions.set(sessionId, entry.target.provider);
        return entry;
      };
      const sticky = await stickyEntry(list, modelId, (sessionId && sessions.get(sessionId)) ?? preferred, signal);
      if (sticky) return remember(sticky);
      const settled = await catalogs(list, signal);
      const candidates = list.filter((_, index) =>
        settled[index].status === "fulfilled" && settled[index].value.some((model) => model.id === modelId));
      if (!candidates.length) {
        if (settled.every(({ status }) => status === "rejected")) throw settled[0].reason;
        throw new KiroPoolError(
          `No signed-in Kiro account profile offers ${modelId}. List models with /kiro-models; no replacement model was selected.`,
          "model_unavailable",
        );
      }
      // Nothing to choose: skip the usage request and let Kiro answer.
      if (candidates.length === 1) return remember(candidates[0]);
      const states = await Promise.all(candidates.map((entry) => usageOf(entry, signal)));
      signal?.throwIfAborted();
      const available = candidates.filter((_, index) => states[index].state === "available");
      const choices = available.length
        ? available
        : candidates.filter((_, index) => states[index].state === "unknown");
      if (!choices.length)
        throw new KiroPoolError(
          `No signed-in Kiro account profile that offers ${modelId} has remaining credits. Check /kiro-usage; on-demand usage is never chosen automatically.`,
          "exhausted",
        );
      return remember(choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))]);
    },

    /**
     * Record why a profile refused an unbilled turn. True when another profile
     * may serve the same request.
     */
    async refused(entry, error, sessionId) {
      let state;
      if (isKiroQuotaError(error)) state = "exhausted";
      else if (isUnusable(error)) state = "unusable";
      else return false;
      if (sessionId && sessions.get(sessionId) === entry.target.provider) sessions.delete(sessionId);
      await usage.set(usageKey(entry.target), { state });
      return true;
    },

    sessionRoute: (sessionId) => (sessionId ? sessions.get(sessionId) : undefined),

    /** Usage of every profile, from the shared cache when fresh. */
    async usage(signal) {
      const list = await entries();
      if (!list.length) throw noKiroAccount();
      const states = await Promise.all(list.map((entry) => usageOf(entry, signal)));
      return list.map((entry, index) => ({ target: entry.target, ...states[index] }));
    },
  };
}
