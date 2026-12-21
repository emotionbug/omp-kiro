// Private device-login UI for hosts which cannot start OMP without a model.
// stdout is protocol data, never a terminal, request log, or credential store.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { isKiroAccountName } from "./server/accounts.mjs";
import { authFilePath } from "./server/auth.mjs";
import { kiroLoginFailure, loginKiroAccount } from "./server/login.mjs";
import { isKiroOidcRegion, normalizeKiroOidcStartUrl, OidcLoginError } from "./server/oidc-login.mjs";
import { refreshManagedKiroCatalog } from "./server/catalog-refresh.mjs";

const providers = [
  { value: "identity-center", label: "AWS IAM Identity Center (company SSO)" },
  { value: "builder-id", label: "AWS Builder ID" },
  { value: "google", label: "Google" },
  { value: "github", label: "GitHub" },
];

export async function setupDevice({ input, output, signal, authFile = authFilePath(), login = loginKiroAccount, refresh = refreshManagedKiroCatalog }) {
  const v2 = process.env.PASSESSION_SETUP_UI_VERSION === "2";
  const closed = new AbortController();
  const connected = AbortSignal.any([signal, closed.signal]);
  signal = AbortSignal.any([connected, AbortSignal.timeout(10 * 60 * 1000)]);
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  let pending;
  const cancel = () => closed.abort(new Error("Device setup closed"));
  lines.on("close", cancel);
  output.on("error", cancel);
  lines.on("line", line => {
    if (!pending || Buffer.byteLength(line) > 8192) return cancel();
    try {
      const { id, value } = JSON.parse(line);
      if (id !== pending.id || typeof value !== "string" || value.length > 2048 ||
          (pending.options && !pending.options.some(option => option.value === value))) return cancel();
      const { resolve } = pending;
      pending = undefined;
      resolve(value);
    } catch { cancel(); }
  });
  function publish(kind, label, fields = {}) {
    (kind === "verify" ? signal : connected).throwIfAborted();
    const step = { id: randomUUID(), kind, label, ...fields };
    output.write(`${JSON.stringify(step)}\n`);
  }
  function finish(kind, label, reason, refreshNeeded) {
    publish(kind, label, { refreshNeeded, reason: v2 ? reason : undefined });
  }
  const askOrdinaryInput = label => ask("input", label, undefined, v2 ? { masked: false } : undefined);
  async function ask(kind, label, options, fields) {
    let abort;
    try {
      return await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        // Install the waiter before publishing the first byte of the prompt.
        const id = randomUUID();
        pending = { id, options, resolve };
        signal.throwIfAborted();
        output.write(`${JSON.stringify({ id, kind, label, options, ...fields })}\n`);
      });
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      pending = undefined;
    }
  }
  try {
    const accountHint = "Use 1–32 lowercase letters, digits or inner hyphens; http and cli are reserved.";
    let accountLabel = `Name for this local Kiro login (for example, work). ${accountHint}`;
    let account;
    for (;;) {
      account = (await askOrdinaryInput(accountLabel)).trim();
      if (isKiroAccountName(account)) break;
      accountLabel = `Invalid account name. ${accountHint}`;
    }
    const provider = await ask("select", "Sign in to Kiro with", providers);
    let startUrl, region;
    if (provider === "identity-center") {
      let urlLabel = "Company IAM Identity Center HTTPS access portal URL (for example, https://your-portal.awsapps.com/start)";
      const regionHint = "Use the region where IAM Identity Center is configured, not the Kiro model region (for example, us-east-1).";
      for (;;) {
        startUrl = (await askOrdinaryInput(urlLabel)).trim();
        let regionLabel = `IAM Identity Center issuer region. ${regionHint}`;
        for (;;) {
          region = (await askOrdinaryInput(regionLabel)).trim();
          if (isKiroOidcRegion(region)) break;
          regionLabel = `Unsupported IAM Identity Center issuer region. ${regionHint}`;
        }
        try {
          startUrl = normalizeKiroOidcStartUrl(startUrl, region);
          break;
        } catch (error) {
          if (!(error instanceof OidcLoginError) || error.code !== "invalid_start_url") throw error;
          urlLabel = "Invalid access portal URL for the selected issuer region. Check the HTTPS portal URL and its issuer region.";
        }
      }
    }
    const result = await login({
      account, provider, authFile, startUrl, region, signal,
      confirm: async ({ replacing }) => (await ask("select",
        replacing ? `Replace the saved sign-in for ${account}?` : `Connect Kiro account ${account}?`,
        [{ value: "continue", label: replacing ? "Replace this sign-in" : "Start sign-in" }, { value: "cancel", label: "Cancel" }])) === "continue",
      onVerification: async ({ verificationUri, userCode }) => {
        publish("verify", "Open the official verification page and approve this code. Never share the code with another person.", { url: verificationUri, code: userCode });
        return true;
      },
      selectProfile: async ({ profiles }) => {
        // Reserve three of the host's 32 options for navigation and no default.
        const pageSize = 29;
        let offset = 0;
        for (;;) {
          const page = profiles.slice(offset, offset + pageSize).map(({ arn, name }) => ({
            value: arn,
            label: String(name || arn).replace(/[\p{Cc}]/gu, " ").slice(0, 160),
          }));
          page.unshift({ value: "none", label: "No default (use all assigned profiles)" });
          if (offset > 0) page.push({ value: "previous", label: "Previous profiles" });
          if (offset + pageSize < profiles.length) page.push({ value: "next", label: "More profiles" });
          const choice = await ask("select", "Choose a default Kiro service profile (optional)", page);
          if (choice === "none") return null;
          if (choice === "previous") offset -= pageSize;
          else if (choice === "next") offset += pageSize;
          else return choice;
        }
      },
    });
    if (result.profileLookupIncomplete && !result.profileCount) {
      finish("done", "Sign-in saved. Profile lookup was incomplete; retry Refresh models when your network is available.", "refresh_failed", true);
      return;
    }
    if (result.profileCount === 0) {
      finish("done", "Sign-in saved. No Kiro service profiles are available for this login. Check your Kiro access, then Refresh models.", "no_profiles");
      return;
    }
    let hasModels;
    try {
      signal.throwIfAborted();
      const { providers } = await refresh({ authFile, account, signal, profilesJustListed: true });
      signal.throwIfAborted();
      hasModels = providers.some(({ models }) => models.length > 0);
    } catch {
      finish("done", "Sign-in saved. The model catalog could not be refreshed; retry Refresh models without signing in again.", "refresh_failed", true);
      return;
    }
    if (!hasModels) {
      finish("done", "Sign-in saved. The available Kiro profiles returned no models. Check your Kiro access, then Refresh models.", "no_models");
      return;
    }
    finish("done", result.profileLookupIncomplete
      ? "Kiro sign-in saved and account models refreshed for available regions. Use Refresh models to retry missing regions."
      : "Kiro sign-in saved and account models refreshed.");
  } catch (error) {
    if (!connected.aborted) {
      const { label, reason } = kiroLoginFailure(error);
      finish("error", label, reason);
    }
  } finally {
    lines.close();
    output.off("error", cancel);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => stop.abort());
  await setupDevice({ input: process.stdin, output: process.stdout, signal: stop.signal });
}
