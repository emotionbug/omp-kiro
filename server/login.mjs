import { DEFAULT_ACCOUNT, kiroAccountAuthFile, listKiroAccounts } from "./accounts.mjs";
import { authFilePath, queryKiroProfiles, readAuthSnapshot, saveKiroAuth } from "./auth.mjs";
import { abortableRequest } from "./network.mjs";
import { loginDevice, normalizeKiroOidcStartUrl, OidcLoginError } from "./oidc-login.mjs";
import { loginSocial, SocialLoginError } from "./social-login.mjs";
import { createUsageCache, kiroUsageCacheFile } from "./usage-cache.mjs";
import { kiroProfileRegions } from "./wire.mjs";

const providers = new Map([
  ["AWS Builder ID", "builder-id"],
  ["AWS IAM Identity Center", "identity-center"],
  ["Google", "google"],
  ["GitHub", "github"],
]);
const TIMEOUT_MS = 600_000;
const cancelled = () => new DOMException("Kiro sign-in cancelled.", "AbortError");
const timedOut = () => new DOMException("Kiro sign-in timed out.", "TimeoutError");

class KiroLoginError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

const failureLabels = new Map([
  ["invalid_account", "Enter a local account name with 1–32 lowercase letters, digits or inner hyphens; http and cli are reserved."],
  ["invalid_start_url", "Enter the HTTPS AWS access portal URL for the selected issuer region."],
  ["invalid_region", "Enter a supported AWS IAM Identity Center issuer region."],
  ["access_denied", "Kiro sign-in was denied. No login was changed."],
  ["expired", "Kiro sign-in timed out. Start a new sign-in."],
  ["tls_error", "Could not verify the AWS OIDC TLS connection. Check your approved CA configuration."],
  ["network_error", "Could not reach AWS OIDC. Check your network and proxy configuration."],
  ["request_timeout", "An AWS OIDC request timed out. Check your connection and try again."],
  ["oidc_registration", "AWS OIDC client registration did not complete. Check your issuer region and organization access."],
  ["oidc_device", "AWS OIDC device authorization did not complete. Check your access portal URL and issuer region."],
  ["oidc_token", "AWS OIDC did not issue usable credentials. Check that you approved the device request and try again."],
]);
const oidcStages = new Map([
  ["registration", "oidc_registration"],
  ["device", "oidc_device"],
  ["token", "oidc_token"],
]);

function loginFailureReason(error) {
  if (error instanceof DOMException && error.name === "TimeoutError") return "expired";
  if (error instanceof KiroLoginError) return error.reason;
  if (!(error instanceof OidcLoginError || error instanceof SocialLoginError)) return;
  const { code } = error;
  if (code === "expired_token") return "expired";
  if (code === "access_denied") return code;
  if (error instanceof OidcLoginError) {
    if (code === "invalid_start_url" || code === "invalid_region" || code === "tls_error" ||
        code === "request_timeout" || code === "network_error") return code;
    return oidcStages.get(error.stage);
  }
}

/** Only fixed messages and closed reason codes can reach the sign-in UI. */
export function kiroLoginFailure(error) {
  const reason = loginFailureReason(error);
  if (failureLabels.has(reason)) return { reason, label: failureLabels.get(reason) };
  if (error?.name === "AbortError") return { label: "Kiro sign-in cancelled. No login was changed." };
  if (error?.code === "credential_changed")
    return { label: "The account changed during sign-in. The newer login or logout was preserved." };
  if (error instanceof KiroLoginError) return { label: error.message };
  return { label: "Kiro sign-in did not complete. Check your SSO settings, approval and network, then retry." };
}

/** Device login plus one atomic credential/profile transaction in the CLI's account store. */
export async function loginKiroAccount({
  account, provider, startUrl, region, authFile = authFilePath(), signal,
  confirm, onVerification, selectProfile,
} = {}) {
  if (typeof confirm !== "function" || typeof onVerification !== "function")
    throw new KiroLoginError("Kiro sign-in requires interactive consent and verification.");
  if (![...providers.values()].includes(provider))
    throw new KiroLoginError("Choose AWS Builder ID, AWS IAM Identity Center, Google or GitHub.");
  let targetFile;
  try {
    targetFile = kiroAccountAuthFile(account, { authFile });
  } catch {
    throw new KiroLoginError(failureLabels.get("invalid_account"), "invalid_account");
  }
  const needsPortal = provider === "identity-center";
  if (needsPortal) startUrl = normalizeKiroOidcStartUrl(startUrl, region);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const expectedRaw = await readAuthSnapshot({ authFile: targetFile, signal });
  if (await abortableRequest(() => confirm({ account, replacing: expectedRaw !== null }, signal), signal) !== true)
    throw cancelled();

  const showCode = async ({ verificationUri, userCode, expiresAt }) => {
    // Never pass complete/token-bearing URLs, callback data, or terminal controls to the UI.
    const url = new URL(verificationUri);
    url.search = "";
    // AWS's legacy access portal uses a fragment route; keep only that route.
    const deviceRoute = url.hash.split("?")[0];
    url.hash = /^#\/device\/?$/.test(deviceRoute) ? deviceRoute : "";
    if (!/^[a-zA-Z0-9-]{4,32}$/.test(userCode) || url.href.length > 512)
      throw new KiroLoginError("Kiro returned invalid verification instructions.",
        needsPortal || provider === "builder-id" ? "oidc_device" : undefined);
    const remaining = Date.parse(expiresAt) - Date.now();
    if (!(remaining > 0)) throw timedOut();
    const verificationSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, TIMEOUT_MS))]);
    if (await abortableRequest(() => onVerification({ verificationUri: url.href, userCode, expiresAt }, verificationSignal), verificationSignal) !== true)
      throw cancelled();
  };
  let credential = provider === "google" || provider === "github"
    ? await loginSocial({ provider, mode: "device", signal, onInstructions: showCode })
    : await loginDevice({ provider, startUrl: needsPortal ? startUrl : undefined,
        region: needsPortal ? region : "us-east-1", signal, onVerification: showCode });

  let listed;
  try {
    listed = await queryKiroProfiles(credential, { signal });
  } catch {
    signal.throwIfAborted();
    // A service metadata failure must not discard an otherwise valid login.
  }
  const complete = listed?.complete === true;
  const profiles = listed?.profiles ?? [];
  let profileCount = Number(Boolean(credential.profile_arn));
  if (complete) {
    const regions = kiroProfileRegions(credential);
    const routableProfiles = profiles.filter(({ region }) => regions.includes(region));
    profileCount = routableProfiles.length;
    let selectedArn = routableProfiles.find(({ arn }) => arn === credential.profile_arn)?.arn ??
      (routableProfiles.length === 1 ? routableProfiles[0].arn : null);
    if (routableProfiles.length > 1 && selectProfile) {
      selectedArn = await abortableRequest(() => selectProfile({ profiles: routableProfiles, selectedArn }, signal), signal);
      if (selectedArn === undefined) throw cancelled();
      if (selectedArn !== null && !routableProfiles.some(({ arn }) => arn === selectedArn))
        throw new KiroLoginError("The selected Kiro profile is not assigned to this account.");
    }
    const { profile_arn: _profile, ...login } = credential;
    credential = selectedArn ? { ...login, profile_arn: selectedArn } : login;
  }
  await saveKiroAuth(credential, {
    authFile: targetFile, expectedRaw, signal, replacesLogin: true,
    ...(complete ? { profiles } : {}),
  });
  let usageCacheIncomplete = false;
  try {
    await createUsageCache({ file: kiroUsageCacheFile(authFile) }).forget(`${account}:`);
  } catch {
    usageCacheIncomplete = true;
  }
  return {
    account,
    profileCount,
    profileLookupIncomplete: !complete,
    envOverride: account === DEFAULT_ACCOUNT && Boolean(process.env.KIRO_API_KEY),
    usageCacheIncomplete,
  };
}

/** Human-facing command. Never writes the verification instructions into the chat. */
export async function runKiroLoginCommand(args, ctx, { authFile = authFilePath(), signal, onLogin }) {
  const { ui } = ctx;
  const notify = (message, level) => ui?.notify?.(message, level);
  if (String(args ?? "").trim()) {
    notify("Use /kiro-login without arguments. Never enter credentials in commands or chat.", "error");
    return;
  }
  if (ctx.hasUI !== true || !ui?.select || !ui?.input || !ui?.confirm) {
    notify("Kiro sign-in requires interactive dialogs. Use omp-kiro login in a terminal instead.", "error");
    return;
  }
  if (!ctx.isIdle()) {
    notify("Wait for the current turn to finish before signing in.", "warning");
    return;
  }
  const lifetime = new AbortController();
  const polling = new AbortController();
  signal = AbortSignal.any([...(signal ? [signal] : []), lifetime.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const options = { signal };
  const pick = (title, choices) => abortableRequest(() => ui.select(title, choices, options), signal);
  const input = (title, placeholder) => abortableRequest(() => ui.input(title, placeholder, options), signal);
  const endPolling = () => polling.abort();
  let saved;
  try {
    const accounts = await listKiroAccounts({ authFile });
    const add = "New named account…";
    const names = accounts.map(({ name }) => name);
    const choice = await pick("Choose the local Kiro account to sign in to", [...names, add]);
    const account = choice === add
      ? (await input("New Kiro account name (lowercase letters, digits and inner hyphens)"))?.trim()
      : names.includes(choice) ? choice : undefined;
    if (account === undefined) throw cancelled();
    if (choice === add && names.includes(account))
      throw new KiroLoginError("That account already exists. Choose it explicitly to replace its saved login.");
    const provider = providers.get(await pick("Choose the Kiro sign-in provider", [...providers.keys()]));
    if (!provider) throw cancelled();
    let startUrl, region;
    if (provider === "identity-center") {
      startUrl = (await input("IAM Identity Center access portal URL", "https://example.awsapps.com/start"))?.trim();
      if (startUrl === undefined) throw cancelled();
      region = (await input("IAM Identity Center issuer region", "us-east-1"))?.trim();
      if (region === undefined) throw cancelled();
    }
    saved = await loginKiroAccount({
      account, provider, startUrl, region, authFile, signal,
      confirm: ({ replacing }, loginSignal) => ctx.isIdle() && ui.confirm(
        "Authorize Kiro sign-in?",
        `Request a device authorization for ${account}? ${replacing ? "Completing sign-in replaces its saved plugin login." : "Completing sign-in saves a new plugin login."} No password or token is entered in OMP.`,
        { signal: loginSignal },
      ),
      async onVerification({ verificationUri, userCode, expiresAt }, verificationSignal) {
        const approved = await ui.confirm(
          "Kiro device verification",
          `Open ${verificationUri} in your browser. Enter ${userCode} and approve only this device request.\nExpires ${expiresAt}. Continue to check for approval, or cancel.`,
          { signal: verificationSignal },
        );
        if (approved) {
          const waitSignal = AbortSignal.any([verificationSignal, polling.signal]);
          void abortableRequest(() => ui.select("Waiting for Kiro device approval", ["Cancel sign-in"], { signal: waitSignal }), waitSignal)
            .then(() => lifetime.abort(cancelled()), () => {
              if (!waitSignal.aborted) lifetime.abort(cancelled());
              else if (verificationSignal.aborted && !polling.signal.aborted) lifetime.abort(verificationSignal.reason);
            });
        }
        return approved;
      },
      async selectProfile({ profiles, selectedArn }, loginSignal) {
        endPolling();
        const skip = "No default (keep all assigned profiles available)";
        const choices = profiles.map(({ arn, name }, index) =>
          `${index + 1}. ${name.replace(/\p{C}/gu, " ").slice(0, 100)} — ${arn}${arn === selectedArn ? " (suggested)" : ""}`);
        const selected = await ui.select("Choose a default profile for this account", [...choices, skip], { signal: loginSignal });
        if (selected === skip) return null;
        return profiles[choices.indexOf(selected)]?.arn;
      },
    });
    endPolling();
    await onLogin?.(saved.account, ctx.modelRegistry, signal);
    const warnings = [
      saved.profileLookupIncomplete && "Profile lookup was incomplete; run /kiro-profiles or the CLI for account recovery.",
      saved.envOverride && "KIRO_API_KEY still takes precedence for the default account.",
      saved.usageCacheIncomplete && "Cached usage could not be cleared.",
      !saved.profileLookupIncomplete && !saved.profileCount && "No Kiro profile was available for this login.",
    ].filter(Boolean);
    notify(`Kiro sign-in saved for ${saved.account}. ${warnings.join(" ") || "Use /kiro-model to choose a model."}`, warnings.length ? "warning" : "info");
  } catch (error) {
    if (saved) notify(`Kiro sign-in saved for ${saved.account}, but model refresh did not finish. Run /kiro-models to retry.`, "warning");
    else notify(kiroLoginFailure(error).label, error?.name === "AbortError" ? "info" : "error");
  } finally {
    endPolling();
  }
}
