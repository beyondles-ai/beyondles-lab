import { describe, expect, it } from "vitest";

import { doorFieldWarnings, isCostName, messageWarnings } from "../../scripts/support/customer-surfaces.mjs";

/**
 * Block 15 of check-frame (docs/FRAME.md 9.1 and 9.6, every finding FAILS):
 * cost, euro and token counts on the customer doors and in the messages, and
 * dashes and arrows in message texts. The rule must not cry wolf on what a
 * Lab legitimately has: auth tokens, percentages, prices, customer-set caps.
 */

describe("isCostName", () => {
  it("flags money and consumption", () => {
    for (const name of ["aiCost", "aiCostCents", "usageCostEur", "modelCost", "platform_cost_cents", "llmEuros", "creditCost", "tokens", "inputTokens", "output_tokens", "tokenCount", "tokensUsed", "usage_token_total"]) {
      expect(isCostName(name), name).toBe(true);
    }
  });

  it("leaves credentials, percentages, prices and caps alone", () => {
    for (const name of ["token", "accessToken", "apiToken", "sessionToken", "percent", "usagePercent", "price", "unitPrice","maxTokens", "answerMaxTokens", "maxCostCentsPerDay", "costLimit", "budgetEur", "europe", "accent", "centre", "cost", "costCents", "totalCost", "cost_eur", "euroAmount", "amountCents", "costEstimate", "costCurrency", "costPerHour", "costTotal", "coveredCosts", "accessTokens"]) {
      expect(isCostName(name), name).toBe(false);
    }
  });
});

describe("doorFieldWarnings", () => {
  it("names the file, line and field", () => {
    const text = [
      "export const out = z.object({",
      "  id: z.string(),",
      "  aiCostCents: z.number(),",
      '  "inputTokens": z.number(),',
      "});",
    ].join("\n");
    const warnings = doorFieldWarnings([{ rel: "src/server/schemas/x.ts", text }]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^src\/server\/schemas\/x\.ts:3: field "aiCostCents"/);
    expect(warnings[1]).toMatch(/:4: field "inputTokens"/);
  });

  it("ignores comments and words inside strings", () => {
    const text = [
      "// costCents never leaves the Lab",
      "/* tokens: internal */",
      'const description = "cost: the internal booking";',
      "const ok = { percent: 12 };",
    ].join("\n");
    expect(doorFieldWarnings([{ rel: "a.ts", text }])).toEqual([]);
  });
});

describe("messageWarnings", () => {
  it("flags cost keys and texts, dashes and arrows", () => {
    const tree = {
      dashboard: { aiCostMonth: "Kosten", spent: "KI-Nutzung: 12,40 €", used: "1.200 tokens" },
      form: { hint: "Speichern – dann senden", flow: "Erst A → dann B", ascii: "A -> B", hyphen: "Wort - Wort" },
    };
    const warnings = messageWarnings("German messages", tree);
    expect(warnings.some((w) => w.includes('"dashboard.aiCostMonth": the key'))).toBe(true);
    expect(warnings.some((w) => w.includes('"dashboard.spent": the text'))).toBe(true);
    expect(warnings.some((w) => w.includes('"dashboard.used": the text'))).toBe(true);
    expect(warnings.some((w) => w.includes('"form.hint": a dash'))).toBe(true);
    expect(warnings.some((w) => w.includes('"form.flow": an arrow'))).toBe(true);
    expect(warnings.some((w) => w.includes('"form.ascii": an arrow'))).toBe(true);
    expect(warnings.some((w) => w.includes('"form.hyphen": a dash'))).toBe(true);
  });

  it("accepts compound words, ranges, percentages, the shared namespace and the customer's own money", () => {
    const tree = {
      dashboard: { usageLabel: "Paket-Verbrauch", usagePercent: "{percent} %", range: "9–17 Uhr", email: "E-Mail" },
      share: { costNote: "– generated –" },
      event: { costEstimate: "etwa {amount} EUR", budget: "Budget: {amount} €", costPerHour: "Kosten pro Stunde" },
    };
    expect(messageWarnings("German messages", tree)).toEqual([]);
  });
});

describe("messageWarnings: an en dash as a range", () => {
  const dash = (value: string) =>
    messageWarnings("English messages", { a: { b: value } }).some((w) => w.includes("a dash"));

  it("flags an en dash between two placeholders that do not form a range", () => {
    expect(dash("{competitor} – {type}")).toBe(true);
  });

  it("accepts ranges between digits, times, dates and known placeholder pairs", () => {
    for (const value of [
      "9–17",
      "9 – 17 Uhr",
      "09:00–17:00",
      "1.12.–5.12.2026",
      "{from} – {to}",
      "{start}–{end}",
      "{Min} – {Max}",
      "{von} – {bis}",
      "{startDate} – {endDate}",
    ])
      expect(dash(value), value).toBe(false);
  });
});

describe("block 15 in the frame check", () => {
  it("fails the run (no longer a warning)", async () => {
    const { cleanLabs, lab, runCheck } = await import("../fixtures/check-frame/lab");
    try {
      const pass = runCheck(lab({ "messages/de.json": '{"a":{"b":"Gespeichert."}}', "messages/en.json": '{"a":{"b":"Saved."}}' }));
      expect(pass.out).toContain("[15] ok");
      const fail = runCheck(lab({ "messages/de.json": '{"a":{"b":"KI-Kosten: 3 €"}}', "messages/en.json": '{"a":{"b":"AI cost: 3 €"}}' }));
      expect(fail.status).toBe(1);
      expect(fail.out).toContain("[15] FAIL (2)");
      expect(fail.out).not.toContain("Frame check warnings");
    } finally {
      cleanLabs();
    }
  });
});
