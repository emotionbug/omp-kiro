import assert from "node:assert/strict";
import { test } from "node:test";
import { parseContextPricing } from "../scripts/update-context-pricing.mjs";

const document = `## Quick comparison

| Model | Context | Cost | Regions |
|-------|:-------:|:----:|:-------:|
| **GPT-5.6 Sol** | 1M | 4.4x* | US, EU |
| **GPT-5.6 Terra** | 1M | 2.2x* | US, EU |
| **Claude Haiku 5.5** | 1M | 0.06x* | US, EU |
| **Claude Sonnet 5.5** | 1M | 1.3x | US, EU |
| **Example 7.3 Lite**<sup>‡</sup> | 500K | 2.7x* | US, EU |

\\* Two-tier context pricing applies to GPT-5.6, [Claude Haiku 5.5](https://kiro.dev/docs/models/available-models.md#claude-haiku-55), and Example 7.3 Lite.
GPT-5.6 requests up to 272K tokens use the listed rate; requests over 272K tokens are billed at double that rate (Sol 8.8x, Terra 4.4x).
Haiku 5.5 requests up to 100K tokens use the listed 0.06x rate; requests over 100K tokens are billed at 0.3x.
Example 7.3 Lite requests up to 200K tokens use the listed 2.7x rate; requests over 200K tokens, through the 500K maximum, are billed at 5.4x.

## Other information

| Model | Status | US profile | EU profile |`;

test("pricing covers starred models only, including grouped rates, shortened names and new model IDs", () => {
  const tiers = parseContextPricing(document);
  assert.deepEqual(tiers, [
    { thresholdTokens: 100_000, rates: { "claude-haiku-5.5": { base: 0.06, long: 0.3 } } },
    { thresholdTokens: 200_000, rates: { "example-7.3-lite": { base: 2.7, long: 5.4 } } },
    { thresholdTokens: 272_000, family: "gpt-5.6", rates: {
      "gpt-5.6-sol": { base: 4.4, long: 8.8 }, "gpt-5.6-terra": { base: 2.2, long: 4.4 },
    } },
  ]);
  const reordered = document.replace("Sol 8.8x, Terra 4.4x", "Terra 4.4x, Sol 8.8x").replaceAll("\n", "\r\n");
  assert.equal(JSON.stringify(parseContextPricing(reordered, tiers)), JSON.stringify(tiers));
  const revised = document.replaceAll("100K", "125K").replace("0.3x", "0.42x");
  assert.deepEqual(parseContextPricing(revised, tiers)[0], {
    thresholdTokens: 125_000, rates: { "claude-haiku-5.5": { base: 0.06, long: 0.42 } },
  });
});

test("inline availability notes and escaped cost stars preserve model IDs and prices", () => {
  const previous = parseContextPricing(document);
  const inline = document
    .replace("**GPT-5.6 Sol**", "**GPT-5.6 Sol**†")
    .replace("**Claude Haiku 5.5**", "**Claude Haiku 5.5**‡")
    .replace("<sup>‡</sup>", "§")
    .replaceAll("x*", "x\\*");
  assert.deepEqual(parseContextPricing(inline, previous), previous);
});

test("ambiguous, partial or inconsistent documents cannot replace reviewed prices", () => {
  for (const [old, replacement, error] of [
    ["Two-tier context pricing", "Pricing", /pricing footnote/],
    ["**GPT-5.6 Sol**", "**GPT-5.6‡ Sol**", /Unrecognized model name: "GPT-5.6‡ Sol"/],
    ["<sup>‡</sup>", "?", /Unrecognized model name: "Example 7.3 Lite\?"/],
    ["1.3x |", "1.3x* |", /Incomplete/],
    ["4.4x*", "4.4x", /Missing or duplicate/],
    ["Terra 4.4x", "Sol 8.8x", /Missing or duplicate/],
    ["Sol 8.8x", "Sol 9x", /double/],
    [", and Example", ", Other Haiku 5.5, and Example", /Ambiguous/],
    ["listed 0.06x", "listed 0.07x", /Inconsistent/],
    ["0.3x", "0.02x", /Inconsistent/],
    ["5.4x.", "5.4e2x.", /Invalid credit/],
    ["over 272K", "over 275K", /Conflicting thresholds/],
    ["500K maximum", "1M maximum", /Invalid context range/],
    ["through the", "up to the", /Unrecognized/],
  ]) assert.throws(() => parseContextPricing(document.replace(old, replacement)), error, replacement);

  const previous = parseContextPricing(document);
  const missing = document.replaceAll("Example 7.3 Lite", "Another 7.3 Lite");
  assert.throws(() => parseContextPricing(missing, previous), /Previously tiered model missing: example-7.3-lite/);
});
