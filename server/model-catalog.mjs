import { createHash } from "node:crypto";
import { kiroOutputLimit, kiroThinkingConfig } from "./effort.mjs";

const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));

function invalid(reason) {
  return new Error(`Kiro model catalog ${reason}. Refresh with omp-kiro models.`);
}

/** OAuth cache identity is always a specific profile, never a rotating token. */
export function kiroCatalogAccountId(auth) {
  if (auth?.kind === "api-key" && auth.provider === "api-key") {
    if (typeof auth.access_token !== "string" || !auth.access_token.startsWith("ksk_"))
      throw invalid("has no managed account binding");
    return createHash("sha256")
      .update(JSON.stringify([auth.kind, auth.region ?? null, auth.access_token]))
      .digest("hex");
  }
  const social = auth?.kind === "social" && ["google", "github"].includes(auth.provider);
  const oidc = auth?.kind === "oidc" && ["builder-id", "identity-center"].includes(auth.provider);
  if (!social && !oidc) throw invalid("has no supported managed account identity");
  for (const key of ["region", "client_id"]) {
    if (auth[key] !== undefined && !nonempty(auth[key]))
      throw invalid("has an incomplete managed account identity");
  }
  if (oidc && (!nonempty(auth.region) || !nonempty(auth.client_id)))
    throw invalid("has an incomplete managed account identity");
  if (!nonempty(auth.profile_arn)) throw invalid("has no managed profile binding");
  return createHash("sha256").update(JSON.stringify([
    auth.kind,
    auth.provider,
    auth.region ?? "us-east-1",
    auth.client_id ?? null,
    ["profile", auth.profile_arn],
  ])).digest("hex");
}

// Some host pickers render only the name. Keep the advertised rate out of the cached name.
export function kiroModelLabel(name, premiumMultiplier) {
  return premiumMultiplier === undefined ? name : `${name} · ${premiumMultiplier}× credit rate`;
}

/** Validate real model metadata before publishing or persisting it. */
export function validateKiroModelRows(models) {
  if (!Array.isArray(models)) throw invalid("contains invalid model metadata");
  const ids = new Set();
  for (const model of models) {
    // Model labels are rendered directly in the terminal picker.
    if (
      !record(model) || !onlyKeys(model, [
        "id", "name", "contextWindow", "maxTokens", "additionalModelRequestFieldsSchema", "supportedInputTypes", "premiumMultiplier",
      ]) ||
      !nonempty(model.id) || !nonempty(model.name) || /[\p{Cc}\p{Cf}]/u.test(model.id + model.name) || ids.has(model.id) ||
      (Object.hasOwn(model, "premiumMultiplier") &&
        (!Number.isFinite(model.premiumMultiplier) || model.premiumMultiplier < 0)) ||
      (model.supportedInputTypes !== undefined && (!Array.isArray(model.supportedInputTypes) ||
        !model.supportedInputTypes.every(nonempty))) ||
      ["contextWindow", "maxTokens"].some((key) =>
        Object.hasOwn(model, key) && (!Number.isSafeInteger(model[key]) || model[key] <= 0))
    ) throw invalid("contains invalid or duplicate model metadata");
    try {
      kiroThinkingConfig(model.additionalModelRequestFieldsSchema);
      kiroOutputLimit(model.additionalModelRequestFieldsSchema, model.maxTokens);
    } catch {
      throw invalid("contains malformed model request fields schema metadata");
    }
    if (model.additionalModelRequestFieldsSchema === null)
      delete model.additionalModelRequestFieldsSchema;
    ids.add(model.id);
  }
  return models;
}
