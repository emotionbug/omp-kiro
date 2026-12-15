import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { authFilePath } from "./auth.mjs";
import { fetchKiroUsage, KiroUsageError } from "./usage.mjs";

export const USAGE_CACHE_TTL_MS = 5 * 60_000;
const USAGE_TIMEOUT_MS = 15_000;
const VERSION = 1;
const STATES = new Set(["available", "exhausted", "unknown", "unusable"]);
// Usage failures that mean the login itself cannot serve requests.
const UNUSABLE = new Set(["AUTH_REQUIRED", "AUTH_DISABLED", "AUTH_EXPIRED", "AUTH_INVALID", "UNSUPPORTED_REGION"]);

/** Non-secret usage summaries shared by every OMP process using this auth directory. */
export function kiroUsageCacheFile(authFile = authFilePath()) {
  return join(dirname(authFile), "usage-cache.json");
}

/** Only unexpired, non-overage credit pools count; on-demand usage is never assumed. */
export function usageAvailability(report) {
  // Expired grants remain in balances for display, but have no active window.
  const active = new Set(report?.windows?.map(({ id }) => id));
  let remaining = 0;
  let limit = 0;
  let validUntil = Infinity;
  for (const balance of report?.balances ?? []) {
    if (balance.unit !== "credits" || !active.has(balance.id)) continue;
    remaining += balance.remaining;
    limit += balance.limit;
    validUntil = Math.min(validUntil, Date.parse(balance.resetsAt));
  }
  if (!Number.isFinite(validUntil)) return { state: "unknown" };
  return { state: remaining > 0 ? "available" : "exhausted", remaining, limit, validUntil };
}

/** One bounded, non-retried GetUsageLimits request for a target's auth. */
export async function checkKiroUsage(authProvider, { fetchUsage = fetchKiroUsage } = {}) {
  try {
    return usageAvailability(await fetchUsage({
      authProvider, timeoutMs: USAGE_TIMEOUT_MS, retry: { maxAttempts: 1 },
    }));
  } catch (error) {
    return { state: error instanceof KiroUsageError && UNUSABLE.has(error.code) ? "unusable" : "unknown" };
  }
}

function validEntry(entry) {
  return Boolean(entry) && typeof entry === "object" && STATES.has(entry.state) && Number.isFinite(entry.checkedAt);
}

export function createUsageCache({ file = kiroUsageCacheFile(), ttlMs = USAGE_CACHE_TTL_MS, now = Date.now } = {}) {
  const memory = new Map();
  const pending = new Map();
  // In-process writes run one at a time so concurrent checks never drop each other.
  let writing = Promise.resolve();
  const fresh = (entry) => {
    const time = now();
    return validEntry(entry) && entry.checkedAt <= time && time - entry.checkedAt < ttlMs &&
      (entry.validUntil === undefined || time < entry.validUntil);
  };

  async function readEntries() {
    try {
      const data = JSON.parse(await readFile(file, "utf8"));
      if (data?.version === VERSION && data.entries && typeof data.entries === "object" && !Array.isArray(data.entries))
        return data.entries;
    } catch {
      // A missing or damaged cache only costs a fresh usage request.
    }
    return {};
  }

  function writeEntries(update) {
    writing = writing.then(() => replaceEntries(update));
    return writing;
  }

  async function replaceEntries(update) {
    try {
      const entries = await readEntries();
      update(entries);
      for (const [key, entry] of Object.entries(entries)) if (!fresh(entry)) delete entries[key];
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify({ version: VERSION, entries }), { mode: 0o600 });
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
    } catch {
      // The in-process entry still applies; other processes may ask again.
    }
  }

  /** A fresh entry from this process or another one, without any request. */
  async function peek(key) {
    const local = memory.get(key);
    if (fresh(local)) return local;
    const shared = (await readEntries())[key];
    if (!fresh(shared)) return undefined;
    memory.set(key, shared);
    return shared;
  }

  async function set(key, value) {
    const entry = { ...value, checkedAt: now() };
    memory.set(key, entry);
    await writeEntries((entries) => { entries[key] = entry; });
    return entry;
  }

  return {
    peek,
    set,
    /** Cached entry, or one shared `load()` per key while it is stale. */
    async get(key, load) {
      const cached = await peek(key);
      if (cached) return cached;
      if (!pending.has(key)) {
        const request = Promise.resolve().then(load).then((value) => set(key, value));
        pending.set(key, request);
        void request.finally(() => {
          if (pending.get(key) === request) pending.delete(key);
        }).catch(() => {});
      }
      return pending.get(key);
    },
    /** Drop every entry whose key starts with `prefix`, for example after a new login. */
    async forget(prefix) {
      for (const key of memory.keys()) if (key.startsWith(prefix)) memory.delete(key);
      await writeEntries((entries) => {
        for (const key of Object.keys(entries)) if (key.startsWith(prefix)) delete entries[key];
      });
    },
  };
}
