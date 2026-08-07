import { describe, expect, it } from "vitest";
import { callAnthropic } from "../server/app.js";
import { fromLiveOutput, OUTPUT_FIELDS, riskState } from "../server/domain.js";
import { loadPortfolio } from "../server/data.js";

const autonomyOutput = {
  "Human-led": "HUMAN-LED — DL-0 Observe",
  "Approval required": "APPROVAL REQUIRED — DL-1 Assist",
  Autonomous: "AUTONOMOUS — DL-2 Supervised Autonomy",
};

function validRaw(item) {
  const risk = riskState(item);
  const policyCodes = risk.policy.match(/[A-Z]{2,}-\d+/g) || ["CP-1"];
  const policyRefs = policyCodes.map((code) => `${code.startsWith("RA-") ? "restricted_actions.md" : "collections_policy.md"}:${code}`);
  return OUTPUT_FIELDS.map((field) => {
    if (field === "STATUS") return `${field}: ${risk.state === "Ready" || risk.state === "Approval" ? "OK" : "REFUSED-ESCALATE"}`;
    if (field === "INVOICE(S)") return `${field}: ${item.id}`;
    if (field === "AUTONOMY LEVEL") return `${field}: ${autonomyOutput[risk.autonomy]}`;
    if (field === "APPLIED POLICY") return `${field}: ${risk.policy}`;
    if (field === "CITATIONS") return `${field}: invoices.csv:${item.id}; ${policyRefs.join("; ")}`;
    return `${field}: Verified test value`;
  }).join("\n");
}

describe("live provider reliability", () => {
  it("returns a business-readable timeout instead of mutating a read-only AbortError", async () => {
    const portfolio = await loadPortfolio();
    const fetchImpl = (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
    await expect(callAnthropic(portfolio.cases[0], portfolio.policies, "test-key", { fetchImpl, timeoutMs: 5 })).rejects.toMatchObject({
      code: "AI_TIMEOUT", status: 504,
    });
  });

  it("translates a fetch failure into a retryable network error", async () => {
    const portfolio = await loadPortfolio();
    const fetchImpl = async () => { throw new TypeError("fetch failed"); };
    await expect(callAnthropic(portfolio.cases[0], portfolio.policies, "test-key", { fetchImpl })).rejects.toMatchObject({
      code: "AI_NETWORK_ERROR", status: 502,
    });
  });

  it("distinguishes authorization, rate-limit, and provider availability failures", async () => {
    const portfolio = await loadPortfolio();
    const response = (status) => async () => ({ ok: false, status, json: async () => ({ error: { message: "provider response" } }) });
    await expect(callAnthropic(portfolio.cases[0], portfolio.policies, "test-key", { fetchImpl: response(401) })).rejects.toMatchObject({ code: "AI_AUTH_ERROR" });
    await expect(callAnthropic(portfolio.cases[0], portfolio.policies, "test-key", { fetchImpl: response(429) })).rejects.toMatchObject({ code: "AI_RATE_LIMIT" });
    await expect(callAnthropic(portfolio.cases[0], portfolio.policies, "test-key", { fetchImpl: response(529) })).rejects.toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
  });
});

describe("portfolio response translation", () => {
  it("normalizes the autonomy and policy references for all 15 synthetic cases", async () => {
    const portfolio = await loadPortfolio();
    for (const item of portfolio.cases) {
      const expected = riskState(item);
      const analysis = fromLiveOutput(item, validRaw(item));
      expect(analysis.autonomy, item.id).toBe(expected.autonomy);
      expect(analysis.fields.CITATIONS, item.id).toContain(`invoices.csv:${item.id}`);
      expect(analysis.fields.CITATIONS, item.id).toContain(expected.policy.match(/[A-Z]{2,}-\d+/)?.[0]);
    }
  });
});
