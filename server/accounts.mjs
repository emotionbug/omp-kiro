import { kiroProfileRegions, parseKiroProfileArn } from "./wire.mjs";

export const DEFAULT_ACCOUNT = "default";
const ACCOUNT_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
// `kiro-http` and `kiro-cli` are the unpinned model providers.
const RESERVED = new Set(["http", "cli"]);

export function isKiroAccountName(name) {
  return typeof name === "string" && ACCOUNT_NAME.test(name) && !RESERVED.has(name);
}

export function validateKiroAccount(name) {
  if (!isKiroAccountName(name))
    throw new Error("Account names use 1–32 lowercase letters, digits or inner hyphens; http and cli are reserved.");
  return name;
}

/**
 * Model provider for one account profile: `kiro-<account>-<profile ID>`.
 * The profile ID is the ARN's final segment, lowercased and reduced to
 * letters and digits, so it stays stable when Kiro renames the profile.
 */
export function kiroTargetProvider(account, arn, kind) {
  const id = kind === "api-key" ? "key" :
    parseKiroProfileArn(arn)?.profileId.toLowerCase().replace(/[^a-z0-9]/g, "");
  return id ? `kiro-${account}-${id}` : undefined;
}

function labelPart(value) {
  // Hosts split model names on "/" and ": "; keep account labels intact.
  return String(value).replace(/[\p{Cc}/:]+/gu, " ").replace(/\s+/g, " ").trim();
}

/**
 * Usable HTTP routes and rejected provider IDs, grouped by account and unique
 * ARN. OAuth routes require verified assignments, never just a saved selection.
 */
export function kiroAccountTargets(accounts) {
  const targets = [];
  const collisions = [];
  for (const account of accounts) {
    if (!account.status?.loggedIn || account.status.disabled) continue;
    if (account.status.kind === "api-key") {
      targets.push({
        provider: kiroTargetProvider(account.name, null, "api-key"), account: account.name, authFile: account.authFile,
        arn: null, name: "API key", label: account.name,
      });
      continue;
    }
    if (!account.catalog) continue;
    const regions = kiroProfileRegions(account.status);
    const profiles = account.catalog.profiles
      .filter((profile) => regions.includes(parseKiroProfileArn(profile.arn)?.region))
      .sort((left, right) => (left.arn < right.arn ? -1 : left.arn > right.arn ? 1 : 0));
    const groups = new Map();
    for (const profile of profiles) {
      const provider = kiroTargetProvider(account.name, profile.arn);
      if (!provider) continue;
      if (!groups.has(provider)) groups.set(provider, new Map());
      const group = groups.get(provider);
      if (!group.has(profile.arn)) group.set(profile.arn, profile);
    }
    for (const [provider, group] of groups) {
      if (group.size > 1) {
        collisions.push({
          provider, account: account.name, profiles: [...group.values()].map(({ arn, name }) => ({ arn, name })),
        });
        continue;
      }
      const profile = group.values().next().value;
      const name = labelPart(profile.name);
      targets.push({
        provider,
        account: account.name,
        authFile: account.authFile,
        arn: profile.arn,
        name: profile.name,
        label: name ? `${account.name} · ${name}` : account.name,
      });
    }
  }
  return { targets, collisions };
}
