const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function object(value, label) {
  if (!record(value)) throw new TypeError(`Kiro ${label} must be an object.`);
  return value;
}

function property(node, key) {
  if (node.properties === undefined) return undefined;
  const properties = object(node.properties, "schema properties");
  return Object.hasOwn(properties, key)
    ? object(properties[key], `${key} schema`)
    : undefined;
}

function values(node, label) {
  if (!node) return [];
  if (node.enum !== undefined && (
    !Array.isArray(node.enum) || !node.enum.length ||
    node.enum.some((value) => typeof value !== "string") ||
    new Set(node.enum).size !== node.enum.length
  )) throw new TypeError(`Kiro ${label} enum must contain distinct strings.`);
  if (node.default !== undefined && (
    typeof node.default !== "string" ||
    (node.enum !== undefined && !node.enum.includes(node.default))
  )) throw new TypeError(`Kiro ${label} default must be a declared enum value.`);
  return node.enum ?? [];
}

function controls(schema) {
  if (schema == null) return { efforts: [], canDisable: false };
  object(schema, "model request fields schema");
  let effort;
  let path;
  let nativeValues = [];
  for (const key of ["output_config", "reasoning"]) {
    const container = property(schema, key);
    const candidate = container && property(container, "effort");
    const declared = values(candidate, "effort");
    if (declared.length) {
      if (path) throw new TypeError("Kiro schema declares ambiguous effort paths.");
      path = key;
      effort = candidate;
      nativeValues = declared;
    }
  }
  const thinking = property(schema, "thinking");
  const thinkingType = thinking && property(thinking, "type");
  const thinkingTypes = values(thinkingType, "thinking type");
  const thinkingDisplays = values(thinking && property(thinking, "display"), "thinking display");
  const disabled = thinkingTypes.includes("disabled");
  return {
    path,
    efforts: LEVELS.filter((level) => nativeValues.includes(level)),
    defaultLevel: effort?.default,
    none: nativeValues.includes("none"),
    disabled,
    canDisable: nativeValues.includes("none") || disabled,
    adaptive: thinkingTypes.includes("adaptive"),
    displays: thinkingDisplays,
    defaultAdaptive: thinkingType?.default === "adaptive" ||
      (thinkingTypes.length === 1 && thinkingTypes[0] === "adaptive" && !nativeValues.includes("none")),
  };
}

/** Only schema-advertised host effort levels are selectable. */
export function kiroThinkingConfig(schema) {
  const control = controls(schema);
  if (!control.efforts.length) return undefined;
  return {
    mode: control.adaptive && control.path === "output_config" ? "anthropic-adaptive" : "effort",
    efforts: control.efforts,
    ...(control.efforts.includes(control.defaultLevel) ? { defaultLevel: control.defaultLevel } : {}),
    ...(control.adaptive && control.displays.includes("summarized") && control.displays.includes("omitted")
      ? { supportsDisplay: true } : {}),
    ...(control.canDisable ? { suppressWhenOff: true } : {}),
    requiresEffort: !control.canDisable,
  };
}

// Kiro caps configurable output at 64k, even on models with a larger native window.
export function kiroOutputLimit(schema, modelLimit) {
  const field = schema && property(schema, "max_tokens");
  if (!field) return modelLimit;
  const { minimum = 1, maximum = 64000 } = field;
  if ((field.type !== undefined && field.type !== "integer" && field.type !== "number") ||
      !Number.isSafeInteger(minimum) || minimum < 1 || !Number.isSafeInteger(maximum) ||
      minimum > Math.min(maximum, modelLimit ?? Infinity, 64000))
    throw new TypeError("Invalid Kiro max_tokens range.");
  return Math.min(maximum, modelLimit ?? Infinity, 64000);
}

/** Direct callers can leave the model's defaults intact, independently of the output limit. */
export function kiroEffortFields(schema, {
  reasoning, disableReasoning, forceReasoningOff, hideThinkingSummary, maxTokens, modelMaxTokens,
} = {}) {
  const control = controls(schema);
  const fields = {};
  if (disableReasoning || forceReasoningOff) {
    if (control.none) fields[control.path] = { effort: "none" };
    else if (control.disabled) fields.thinking = { type: "disabled" };
    else if (control.efforts.length) throw new RangeError("Kiro model does not advertise a reasoning off control.");
  } else {
    if (reasoning !== undefined) {
      if (!control.efforts.includes(reasoning))
        throw new RangeError(`Kiro model does not advertise requested effort: ${String(reasoning)}`);
      fields[control.path] = { effort: reasoning };
    }
    if (control.adaptive && (reasoning !== undefined || control.defaultAdaptive)) {
      const display = hideThinkingSummary ? "omitted" : "summarized";
      if (control.displays.includes(display)) fields.thinking = { type: "adaptive", display };
      else if (control.disabled && reasoning !== undefined) fields.thinking = { type: "adaptive" };
    }
  }
  if (Number.isFinite(maxTokens) && maxTokens > 0 && schema?.properties?.max_tokens !== undefined) {
    const limit = kiroOutputLimit(schema, modelMaxTokens);
    fields.max_tokens = Math.max(schema.properties.max_tokens.minimum ?? 1, Math.min(Math.floor(maxTokens), limit));
  }
  return Object.keys(fields).length ? fields : undefined;
}
