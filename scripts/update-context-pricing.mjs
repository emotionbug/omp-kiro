import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const source = "https://kiro.dev/docs/models.md";
const snapshot = new URL("../server/context-pricing.json", import.meta.url);

function modelId(label) {
  const id = label.trim().toLowerCase().replace(/\s+/g, "-");
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+|\.\d+)*$/.test(id))
    throw new Error(`Unrecognized model name: ${JSON.stringify(label)}`);
  return id;
}

function tokens(text) {
  const match = /^(\d+(?:\.\d+)?)([KM])$/.exec(text);
  const value = match && Number(match[1]) * (match[2] === "M" ? 1_000_000 : 1_000);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid token count");
  return value;
}

function rate(text) {
  const value = Number(/^(\d+(?:\.\d+)?)x$/.exec(text)?.[1]);
  if (!Number.isFinite(value) || value <= 0) throw new Error("Invalid credit multiplier");
  return value;
}

// The cost column marks every tiered model with *. Require the footnote to
// account for each one exactly once; a partial scrape must not drop protection.
function starredModels(table) {
  const models = new Map();
  for (const line of table.split("\n").slice(2)) {
    const [, name, context, cost] = line.split("|").map((cell) => cell.trim());
    if (!cost?.endsWith("*")) continue;
    // Kiro renders availability notes as either superscripts or inline marks.
    const id = modelId(name.replaceAll("**", "").replace(/<sup>[^<]*<\/sup>$|[†‡§]+$/, ""));
    if (models.has(id)) throw new Error(`Duplicate model: ${id}`);
    models.set(id, { context: tokens(context), base: rate(cost.replace(/\\?\*$/, "")) });
  }
  if (!models.size) throw new Error("No tiered models in the cost table");
  return models;
}

export function parseContextPricing(markdown, previous = []) {
  const paragraphs = markdown.replaceAll("\r", "").trim().split(/\n[ \t]*\n+/);
  const tables = paragraphs.filter((p) => /^\|\s*Model\s*\|\s*Context\s*\|\s*Cost\s*\|/.test(p));
  const notes = paragraphs.filter((p) => p.includes("Two-tier context pricing applies to "));
  if (tables.length !== 1 || notes.length !== 1) throw new Error("Expected one Kiro cost table and pricing footnote");
  const models = starredModels(tables[0]);
  const [intro, ...sentences] = notes[0].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ")
    .replace(/^.*?Two-tier context pricing applies to /, "").replace(/\.$/, "").split(/\. /);
  const names = intro.split(/, (?:and )?| and /).map(modelId);
  const tiers = new Map();
  for (const sentence of sentences) {
    const match = /^(.+?) requests up to (\S+) tokens use the listed(?: (\S+))? rate; requests over (\S+) tokens(?:, through the (\S+) maximum,)? are billed at (.+)$/.exec(sentence);
    if (!match) throw new Error("Unrecognized two-tier pricing sentence");
    const [, label, upTo, listed, over, maximum, billing] = match;
    // The note abbreviates some names, e.g. Claude Haiku to Haiku.
    const name = modelId(label);
    const matches = names.filter((id) => id === name || id.endsWith(`-${name}`));
    if (matches.length !== 1 || tiers.has(matches[0])) throw new Error(`Ambiguous or duplicate pricing for ${name}`);
    const [id] = matches;
    const thresholdTokens = tokens(upTo);
    if (thresholdTokens !== tokens(over)) throw new Error(`Conflicting thresholds for ${id}`);
    const rates = new Map();
    function add(model, long) {
      const row = models.get(model);
      if (!row) throw new Error(`Missing or duplicate cost row for ${model}`);
      if (thresholdTokens >= row.context || (maximum && tokens(maximum) !== row.context))
        throw new Error(`Invalid context range for ${model}`);
      if ((listed && rate(listed) !== row.base) || long <= row.base)
        throw new Error(`Inconsistent credit rates for ${model}`);
      rates.set(model, { base: row.base, long });
      models.delete(model);
    }
    const family = /^double that rate \((.+)\)$/.exec(billing);
    if (family) {
      for (const variant of family[1].split(", ")) {
        const split = variant.lastIndexOf(" ");
        const model = `${id}-${modelId(variant.slice(0, split))}`;
        const long = rate(variant.slice(split + 1));
        add(model, long);
        if (long !== rates.get(model).base * 2) throw new Error(`Expected double the listed rate for ${model}`);
      }
    } else add(id, rate(billing));
    tiers.set(id, { thresholdTokens, ...(family && { family: id }), rates: Object.fromEntries([...rates].sort()) });
  }
  if (models.size || tiers.size !== names.length) throw new Error("Incomplete tiered pricing in Kiro documentation");
  const next = [...tiers.keys()].sort().map((id) => tiers.get(id));
  const ids = new Set(next.flatMap(({ rates }) => Object.keys(rates)));
  for (const tier of previous) {
    for (const id of Object.keys(tier.rates)) {
      if (!ids.has(id)) throw new Error(`Previously tiered model missing: ${id}. Review removals manually.`);
    }
  }
  return next;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Kiro model documentation returned HTTP ${response.status}`);
  const current = await readFile(snapshot, "utf8");
  const pricing = parseContextPricing(await response.text(), JSON.parse(current));
  const next = `${JSON.stringify(pricing, null, 2)}\n`;
  if (next === current) console.log("Kiro context pricing is up to date.");
  else if (process.argv.includes("--check")) throw new Error("Kiro context pricing has changed. Run npm run update:pricing.");
  else {
    await writeFile(snapshot, next);
    console.log("Updated server/context-pricing.json. Review model IDs, thresholds and multipliers before merging.");
  }
}
