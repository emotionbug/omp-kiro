// Private device-login UI for hosts which cannot start OMP without a model.
// stdout is protocol data, never a terminal, request log, or credential store.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { kiroAccountAuthFile } from "./server/accounts.mjs";
import { authFilePath } from "./server/auth.mjs";
import { loginKiroAccount } from "./server/login.mjs";
import { refreshManagedKiroCatalog } from "./server/catalog-refresh.mjs";

const providers = [
  { value: "identity-center", label: "AWS IAM Identity Center (company SSO)" },
  { value: "builder-id", label: "AWS Builder ID" },
  { value: "google", label: "Google" },
  { value: "github", label: "GitHub" },
];

export async function setupDevice({ input, output, signal, authFile = authFilePath(), login = loginKiroAccount, refresh = refreshManagedKiroCatalog }) {
  const closed = new AbortController();
  signal = AbortSignal.any([signal, closed.signal]);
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
    signal.throwIfAborted();
    const step = { id: randomUUID(), kind, label, ...fields };
    output.write(`${JSON.stringify(step)}\n`);
    return step.id;
  }
  async function ask(kind, label, options) {
    let abort;
    try {
      return await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        // Install the waiter before publishing the first byte of the prompt.
        const id = randomUUID();
        pending = { id, options, resolve };
        signal.throwIfAborted();
        output.write(`${JSON.stringify({ id, kind, label, options })}\n`);
      });
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      pending = undefined;
    }
  }
  try {
    const account = (await ask("input", "Name for this Kiro login (for example, work). Use lowercase letters, digits or inner hyphens.")).trim();
    try { kiroAccountAuthFile(account, { authFile }); } catch {
      publish("error", "Invalid account name. Use 1–32 lowercase letters, digits or inner hyphens; http and cli are reserved.");
      return;
    }
    const provider = await ask("select", "Sign in to Kiro with", providers);
    const enterprise = provider === "identity-center";
    const startUrl = enterprise ? (await ask("input", "Company IAM Identity Center start URL (HTTPS)")).trim() : undefined;
    const region = enterprise ? (await ask("input", "IAM Identity Center issuer region (for example, us-east-1)")).trim() : undefined;
    const result = await login({
      account, provider, authFile, startUrl, region, signal,
      confirm: async ({ replacing }) => (await ask("select",
        replacing ? `Replace the saved sign-in for ${account}?` : `Connect Kiro account ${account}?`,
        [{ value: "continue", label: replacing ? "Replace this sign-in" : "Start sign-in" }, { value: "cancel", label: "Cancel" }])) === "continue",
      onVerification: async ({ verificationUri, userCode }) => {
        publish("verify", "Open the official verification page and approve this code. Never share the code with another person.", { url: verificationUri, code: userCode });
        return true;
      },
      selectProfile: async ({ profiles, selectedArn }) => {
        // The host caps select controls at 32 options. Do not silently drop any
        // assigned profile or pick the first when there are multiple pages.
        let offset = 0;
        for (;;) {
          const page = profiles.slice(offset, offset + 30).map(({ arn, name }) => ({
            value: arn,
            label: `${String(name || arn).replace(/[\p{Cc}]/gu, " ").slice(0, 160)}${selectedArn === arn ? " (current)" : ""}`,
          }));
          if (offset > 0) page.push({ value: "previous", label: "Previous profiles" });
          if (offset + 30 < profiles.length) page.push({ value: "next", label: "More profiles" });
          const choice = await ask("select", "Choose a Kiro service profile", page);
          if (choice === "previous") offset -= 30;
          else if (choice === "next") offset += 30;
          else return choice;
        }
      },
    });
    signal.throwIfAborted();
    if (result.profileLookupIncomplete) {
      publish("done", "Sign-in saved. Profile lookup was incomplete; retry model refresh when your network is available.", { refreshNeeded: true });
      return;
    }
    try { await refresh({ authFile, account, signal }); } catch {
      publish("done", "Sign-in saved. The model catalog could not be refreshed; retry Refresh models without signing in again.", { refreshNeeded: true });
      return;
    }
    publish("done", "Kiro sign-in saved and account models refreshed.");
  } catch (error) {
    if (!signal.aborted) {
      // Upstream errors or invalid answers may contain tokens, URLs or raw input.
      publish("error", error?.name === "AbortError" ? "Kiro sign-in cancelled." : "Kiro sign-in did not complete. Check your SSO settings, approval and network, then retry.");
    }
  } finally {
    lines.close();
    output.off("error", cancel);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => stop.abort());
  await setupDevice({ input: process.stdin, output: process.stdout, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10 * 60 * 1000)]) });
}
