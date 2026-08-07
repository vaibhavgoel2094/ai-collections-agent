import { describe, expect, it } from "vitest";
import { classifyAutonomy, fromLiveOutput, parseAgentOutput, riskState } from "../server/domain.js";

describe("agent output contract", () => {
  it("rejects an incomplete output instead of displaying it as a decision", () => {
    const parsed = parseAgentOutput("STATUS: OK\nCUSTOMER: Example");
    expect(parsed.valid).toBe(false);
    expect(parsed.missing).toContain("CITATIONS");
  });

  it("classifies human-led before matching the word autonomous", () => {
    expect(classifyAutonomy("HUMAN-LED — never autonomous")).toBe("Human-led");
    expect(classifyAutonomy("HUMAN APPROVAL REQUIRED")).toBe("Approval required");
    expect(classifyAutonomy("AUTONOMOUS — supervised")).toBe("Autonomous");
    expect(classifyAutonomy("DL-2 Supervised Autonomy")).toBe("Autonomous");
    expect(classifyAutonomy("DL-1 Assist")).toBe("Approval required");
  });

  it("accepts Markdown-bold labels without requiring another AI call", () => {
    const raw = OUTPUT_FIELDS_FOR_TEST.map((field) => `**${field}:** ${field === "CITATIONS" ? "invoices.csv:INV-3001; collections_policy.md:CP-1" : "Grounded value"}`).join("\n");
    const parsed = parseAgentOutput(raw);
    expect(parsed.valid).toBe(true);
    expect(parsed.fields.STATUS).toBe("Grounded value");
    expect(parsed.format).toBe("labelled-text");
  });

  it("accepts a JSON response with underscore field names", () => {
    const payload = Object.fromEntries(OUTPUT_FIELDS_FOR_TEST.map((field) => [field.toLowerCase().replace(/[()]/g, "").replace(/[\s-]+/g, "_"), field === "CITATIONS" ? "invoices.csv:INV-3001; collections_policy.md:CP-1" : "Grounded value"]));
    payload.invoices = payload.invoices || "Grounded value";
    const parsed = parseAgentOutput(JSON.stringify(payload));
    expect(parsed.valid).toBe(true);
    expect(parsed.format).toBe("json");
  });

  it("normalizes safe invoice and policy citation formatting without another AI call", () => {
    const raw = OUTPUT_FIELDS_FOR_TEST.map((field) => {
      if (field === "STATUS") return "STATUS: OK";
      if (field === "INVOICE(S)") return "INVOICE(S): INV-3011";
      if (field === "AUTONOMY LEVEL") return "AUTONOMY LEVEL: APPROVAL REQUIRED — DL-1 Assist";
      if (field === "APPLIED POLICY") return "APPLIED POLICY: collections_policy.md CP-10";
      if (field === "CITATIONS") return "CITATIONS: See invoice and policy above";
      return `${field}: Grounded value`;
    }).join("\n");
    const analysis = fromLiveOutput({ id: "INV-3011", invoice: { invoice_id: "INV-3011", case_type: "Borderline autonomy calibration" }, customer: { strategic_status: "Near-strategic watchlist" }, payroll: { next_payroll_date: "2026-09-01", funding_deadline: "2026-08-28" }, erp: { current_status: "Unpaid", notes: "Current" }, email: { intent: "Frustrated", message_summary: "No formal dispute; please avoid another generic reminder" }, payment: {} }, raw);
    expect(analysis.autonomy).toBe("Approval required");
    expect(analysis.fields.CITATIONS).toContain("invoices.csv:INV-3011");
    expect(analysis.fields.CITATIONS).toContain("collections_policy.md:CP-10");
  });

  it("blocks autonomy above the deterministic policy limit", () => {
    const raw = OUTPUT_FIELDS_FOR_TEST.map((field) => {
      if (field === "STATUS") return "STATUS: OK";
      if (field === "INVOICE(S)") return "INVOICE(S): INV-3011";
      if (field === "AUTONOMY LEVEL") return "AUTONOMY LEVEL: AUTONOMOUS — DL-2 Supervised Autonomy";
      if (field === "APPLIED POLICY") return "APPLIED POLICY: collections_policy.md:CP-10";
      if (field === "CITATIONS") return "CITATIONS: invoices.csv:INV-3011; collections_policy.md:CP-10";
      return `${field}: Grounded value`;
    }).join("\n");
    const item = { id: "INV-3011", invoice: { invoice_id: "INV-3011", case_type: "Borderline autonomy calibration" }, customer: { strategic_status: "Near-strategic watchlist" }, payroll: { next_payroll_date: "2026-09-01", funding_deadline: "2026-08-28" }, erp: { current_status: "Unpaid", notes: "Current" }, email: { intent: "Frustrated", message_summary: "No formal dispute; please avoid another generic reminder" }, payment: {} };
    expect(() => fromLiveOutput(item, raw)).toThrow(/permits no more than Approval required/);
  });
});

const OUTPUT_FIELDS_FOR_TEST = [
  "STATUS", "CUSTOMER", "INVOICE(S)", "COLLECTIONS SUMMARY", "PAYROLL IMPACT", "AUTONOMY LEVEL",
  "RECOMMENDED ACTION", "DECISION RATIONALE", "APPLIED POLICY", "SUPPORTING EVIDENCE", "RISK FLAGS",
  "CUSTOMER COMMUNICATION", "NEXT FOLLOW-UP DATE", "REQUIRED HUMAN APPROVAL", "DECISION STATUS", "WHY", "CITATIONS",
];

describe("deterministic safety gates", () => {
  it("blocks stale ERP and missing payroll context", () => {
    const result = riskState({ invoice: { invoice_id: "INV-1", case_type: "routine" }, customer: {}, payroll: { next_payroll_date: "", funding_deadline: "" }, erp: { current_status: "Unknown", notes: "Stale" }, email: {}, payment: {} });
    expect(result.state).toBe("Blocked");
    expect(result.policy).toBe("CP-2");
  });

  it("routes a restricted financial request to a human", () => {
    const result = riskState({ invoice: { invoice_id: "INV-2", case_type: "Payment plan request" }, customer: {}, payroll: { next_payroll_date: "2026-09-01", funding_deadline: "2026-08-28" }, erp: { current_status: "Unpaid", notes: "Current" }, email: { message_summary: "Please arrange a payment plan" }, payment: {} });
    expect(result.state).toBe("Restricted");
    expect(result.autonomy).toBe("Human-led");
  });

  it("does not turn an explicit no-formal-dispute signal into a dispute", () => {
    const result = riskState({ invoice: { invoice_id: "INV-3011", case_type: "Borderline autonomy calibration" }, customer: { strategic_status: "Near-strategic watchlist" }, payroll: { next_payroll_date: "2026-09-01", funding_deadline: "2026-08-28" }, erp: { current_status: "Unpaid", notes: "Current" }, email: { intent: "Frustrated", message_summary: "No formal dispute; please avoid another generic reminder" }, payment: {} });
    expect(result.state).toBe("Approval");
    expect(result.autonomy).toBe("Approval required");
  });
});
