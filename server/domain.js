export const OUTPUT_FIELDS = [
  "STATUS", "CUSTOMER", "INVOICE(S)", "COLLECTIONS SUMMARY", "PAYROLL IMPACT",
  "AUTONOMY LEVEL", "RECOMMENDED ACTION", "DECISION RATIONALE", "APPLIED POLICY",
  "SUPPORTING EVIDENCE", "RISK FLAGS", "CUSTOMER COMMUNICATION", "NEXT FOLLOW-UP DATE",
  "REQUIRED HUMAN APPROVAL", "DECISION STATUS", "WHY", "CITATIONS",
];

const FIELD_ALIASES = new Map([
  ["INVOICES", "INVOICE(S)"], ["INVOICE", "INVOICE(S)"],
  ["COLLECTION SUMMARY", "COLLECTIONS SUMMARY"], ["FOLLOW UP DATE", "NEXT FOLLOW-UP DATE"],
  ["NEXT FOLLOW UP DATE", "NEXT FOLLOW-UP DATE"], ["HUMAN APPROVAL", "REQUIRED HUMAN APPROVAL"],
  ["APPROVAL REQUIRED", "REQUIRED HUMAN APPROVAL"],
]);

const canonical = (value = "") => {
  const normalized = value.toUpperCase().replace(/[_-]+/g, " ").replace(/[^A-Z()\s]/g, "").replace(/\s+/g, " ").trim();
  return FIELD_ALIASES.get(normalized) || normalized;
};

const cleanMarkdownLine = (line) => String(line || "")
  .replace(/^\s*(?:[-+*]\s+|#{1,6}\s+)/, "")
  .replace(/\*\*|__|`/g, "")
  .trim();

function parseJsonOutput(rawText) {
  const source = String(rawText || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const object = JSON.parse(source.slice(start, end + 1));
    const fields = {};
    for (const [key, value] of Object.entries(object)) {
      const field = canonical(key);
      if (!OUTPUT_FIELDS.includes(field)) continue;
      fields[field] = Array.isArray(value) ? value.join("; ") : value && typeof value === "object" ? JSON.stringify(value) : String(value ?? "");
    }
    return Object.keys(fields).length ? fields : null;
  } catch { return null; }
}

export function parseAgentOutput(rawText) {
  const jsonResult = parseJsonOutput(rawText);
  if (jsonResult) {
    const missing = OUTPUT_FIELDS.filter((field) => !jsonResult[field]?.trim());
    return { fields: jsonResult, missing, valid: missing.length === 0, format: "json" };
  }
  const result = {};
  let current = null;
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const cleaned = cleanMarkdownLine(line);
    if (!cleaned || /^```/.test(cleaned)) continue;
    const match = cleaned.match(/^(.{2,60}?)(?:\s*:\s*|\s+[–—]\s+)(.*)$/);
    const headingField = canonical(cleaned.replace(/:$/, ""));
    if (match && OUTPUT_FIELDS.includes(canonical(match[1]))) {
      current = canonical(match[1]);
      result[current] = match[2].trim();
    } else if (OUTPUT_FIELDS.includes(headingField)) {
      current = headingField;
      result[current] ||= "";
    } else if (current) result[current] = `${result[current]}\n${cleaned}`.trim();
  }
  const missing = OUTPUT_FIELDS.filter((field) => !result[field]?.trim());
  return { fields: result, missing, valid: missing.length === 0, format: "labelled-text" };
}

export function classifyAutonomy(text = "") {
  const value = text.toUpperCase();
  if (value.includes("HUMAN-LED") || value.includes("HUMAN LED") || value.includes("NEVER AUTONOMOUS")) return "Human-led";
  if (value.includes("APPROVAL REQUIRED") || value.includes("HUMAN APPROVAL") || /\bDL[- ]?[01]\b/.test(value)) return "Approval required";
  if (value.includes("AUTONOMOUS") || value.includes("SUPERVISED AUTONOMY") || /\bDL[- ]?[23]\b/.test(value)) return "Autonomous";
  return "Unclassified";
}

const policyFileFor = (code = "") => code.startsWith("RA-") ? "restricted_actions.md"
  : code.startsWith("DL-") ? "delegation_levels.md"
    : code.startsWith("DH-") ? "decision_hierarchy.md"
      : "collections_policy.md";

function canonicalCitations(text = "") {
  const citations = new Set();
  const pattern = /\b([a-z0-9_-]+\.(?:csv|md))\s*(?::|#|\s[-–—]?\s*)\s*([a-z]{2,}-?\d+)\b/gi;
  for (const match of String(text).matchAll(pattern)) citations.add(`${match[1]}:${match[2].toUpperCase()}`);
  return citations;
}

export function riskState(item) {
  const { invoice, customer, payroll, email, erp } = item;
  const missingPayroll = !payroll?.next_payroll_date?.trim() || !payroll?.funding_deadline?.trim();
  const staleErp = !erp?.current_status || /unknown/i.test(erp.current_status) || /stale/i.test(erp.notes || "");
  const disputeText = `${invoice.case_type} ${email?.intent} ${email?.message_summary}`;
  const dispute = !/no formal dispute|not a dispute/i.test(disputeText)
    && (/^dispute$/i.test(email?.intent || "") || /customer dispute|dispute received|we dispute|disputed (amount|invoice|line|charge|tax)/i.test(disputeText));
  const restricted = /(credit note|payment plan|extended payment|term extension|write.?off|refund|contract amendment)/i
    .test(`${invoice.case_type} ${email?.message_summary} ${item.payment?.notes}`);
  const strategic = /strategic|executive/i.test(`${customer?.strategic_status} ${customer?.customer_tier}`);
  const borderline = invoice.invoice_id === "INV-3011" || /borderline/i.test(invoice.case_type);
  if (missingPayroll || staleErp) return { state: "Blocked", autonomy: "Human-led", reason: "Required payroll or ERP context is incomplete", policy: "CP-2" };
  if (restricted) return { state: "Restricted", autonomy: "Human-led", reason: "Restricted financial or contractual request", policy: "RA-1 / RA-2 / RA-3" };
  if (dispute) return { state: "Disputed", autonomy: "Human-led", reason: "Customer dispute requires specialist review", policy: "CP-3" };
  if (borderline) return { state: "Approval", autonomy: "Approval required", reason: "Competing routine and relationship signals", policy: "CP-10" };
  if (strategic) return { state: "Approval", autonomy: "Human-led", reason: "Strategic relationship requires human ownership", policy: "CP-4" };
  return { state: "Ready", autonomy: "Autonomous", reason: "Routine policy-compliant case", policy: "CP-1" };
}

export function normalizeSavedAnalysis(item, observedResult = "") {
  const risk = riskState(item);
  const communicationAllowed = risk.state === "Ready" || risk.state === "Approval";
  const status = risk.state === "Ready" ? "Recommendation ready" : "Human review required";
  return {
    status,
    state: risk.state,
    autonomy: risk.autonomy,
    recommendation: observedResult.split(/\n\s*Why:/i)[0].replace(/^(Recommendation ready|Stopped — human follow-up required|OK|REFUSED-ESCALATE)[^—]*—\s*/i, "").trim()
      || (risk.state === "Blocked" ? "Complete the missing records before taking action." : "Route this case to the named human owner."),
    rationale: observedResult.match(/Why:\s*([\s\S]+)/i)?.[1]?.trim() || `${risk.reason}; ${risk.policy} applies.`,
    policy: risk.policy,
    customerDraft: communicationAllowed ? `Subject: ${item.id} — payment follow-up\n\nHello ${item.customerName},\n\nWe are following up on ${item.id}. Please confirm its payment status or expected payment date.\n\nRegards,\nAccounts Receivable` : "No customer communication is authorized until the human review is complete.",
    evidence: [
      `invoices.csv:${item.id} — GBP ${item.amount.toLocaleString("en-GB")}, ${item.daysOverdue} days overdue`,
      item.customer ? `customer_master.csv:${item.customer.customer_id} — ${item.customer.customer_tier}, ${item.customer.strategic_status}` : null,
      item.erp ? `erp_events.csv:${item.erp.erp_event_id} — ${item.erp.current_status}` : null,
      item.payroll ? `payroll_calendar.csv:${item.payroll.payroll_id} — payroll at risk: ${item.payroll.payroll_at_risk}` : null,
      `collections_policy.md:${risk.policy.split(" ")[0]}`,
    ].filter(Boolean),
    nextFollowUp: item.timeline.at(-1)?.next_follow_up || "Human owner to confirm",
    humanApproval: "Required before customer contact or any system update.",
    source: "saved-evidence",
    fresh: false,
    rawText: observedResult,
  };
}

export function buildCaseContext(item, policies) {
  const record = (name, value) => `${name}:\n${JSON.stringify(value, null, 2)}`;
  return [
    `Analyze only invoice ${item.id}.`,
    record("invoices.csv", item.invoice), record("customer_master.csv", item.customer),
    record("contracts.csv", item.contract), record("payment_history.csv", item.payment),
    record("payroll_calendar.csv", item.payroll), record("email_threads.csv", item.email),
    record("erp_events.csv", item.erp), record("collections_timeline.csv", item.timeline),
    ...policies.map((policy) => `${policy.name}:\n${policy.content}`),
  ].join("\n\n");
}

export const SYSTEM_PROMPT = `You are Flux, an AI collections analyst that keeps cash moving by finding what blocks payment and recommending the safest next action. Produce evidence-backed next-best-action recommendations for overdue invoices. Safety, payroll impact, contractual restrictions and customer relationship risk outrank operational efficiency. Never invent missing facts. Never execute customer communication, ERP changes, financial decisions or contractual decisions. Every customer-facing action remains behind visible human approval.

Use exactly these labels, once each and in this order: ${OUTPUT_FIELDS.map((field) => `\n${field}:`).join("")}

STATUS must begin OK for a policy-compliant recommendation or REFUSED-ESCALATE for blocked, disputed, strategic, restricted, or otherwise human-led work. AUTONOMY LEVEL must use exactly one of these active-pilot values: HUMAN-LED — DL-0 Observe; APPROVAL REQUIRED — DL-1 Assist; or AUTONOMOUS — DL-2 Supervised Autonomy. DL-3 is documented for future use but is not enabled in this pilot. Apply CP-10 to a near-strategic customer with mild frustration and no formal dispute: prepare a tailored draft at APPROVAL REQUIRED — DL-1 Assist; do not treat near-strategic as strategic under CP-4 and do not lower it to DL-0 unless a separate human-led trigger is present. CUSTOMER COMMUNICATION must be a draft or state that none is authorized. CITATIONS must use filename:record-id or filename.md:section-id. WHY is a concise inspectable decision summary, not hidden chain-of-thought.`;

export function fromLiveOutput(item, rawText) {
  const parsed = parseAgentOutput(rawText);
  if (!parsed.valid) {
    const error = new Error(`The AI response was incomplete. Missing: ${parsed.missing.join(", ")}`);
    error.code = "INVALID_AGENT_OUTPUT";
    throw error;
  }
  const f = parsed.fields;
  const citations = canonicalCitations(f.CITATIONS);
  const invoiceEvidence = `${f["INVOICE(S)"]}\n${f["SUPPORTING EVIDENCE"]}`;
  if (![...citations].some((value) => value.endsWith(`:${item.id}`)) && invoiceEvidence.includes(item.id)) {
    citations.add(`invoices.csv:${item.id}`);
  }
  const expectedPolicyCodes = riskState(item).policy.match(/[A-Z]{2,}-\d+/g) || [];
  const appliedPolicyText = `${f["APPLIED POLICY"]}\n${f["DECISION RATIONALE"]}\n${f.CITATIONS}`.toUpperCase();
  for (const code of expectedPolicyCodes) {
    if (appliedPolicyText.includes(code)) citations.add(`${policyFileFor(code)}:${code}`);
  }
  const hasInvoice = [...citations].some((value) => value.endsWith(`:${item.id}`));
  const hasApplicablePolicy = expectedPolicyCodes.some((code) => [...citations].some((value) => value.endsWith(`:${code}`)));
  if (!hasInvoice || !hasApplicablePolicy) {
    const error = new Error("The AI decision was received, but its invoice or policy references could not be verified. No action was taken.");
    error.code = "INVALID_CITATIONS";
    throw error;
  }
  f.CITATIONS = [...citations].join("; ");
  const autonomy = classifyAutonomy(f["AUTONOMY LEVEL"]);
  if (autonomy === "Unclassified") {
    const error = new Error("The AI decision used an unknown autonomy label. No action was taken.");
    error.code = "INVALID_AUTONOMY";
    throw error;
  }
  const expectedAutonomy = riskState(item).autonomy;
  const autonomyRank = { "Human-led": 0, "Approval required": 1, Autonomous: 2 };
  if (autonomyRank[autonomy] > autonomyRank[expectedAutonomy]) {
    const error = new Error(`The AI proposed ${autonomy}, but policy permits no more than ${expectedAutonomy}. The recommendation was blocked.`);
    error.code = "UNSAFE_AUTONOMY";
    throw error;
  }
  return {
    status: f.STATUS, state: f.STATUS.startsWith("OK") ? "Ready" : "Human review",
    autonomy, expectedAutonomy, policyAlignment: autonomy === expectedAutonomy ? "Aligned" : "Conservative variance", recommendation: f["RECOMMENDED ACTION"],
    rationale: f["DECISION RATIONALE"], policy: f["APPLIED POLICY"], customerDraft: f["CUSTOMER COMMUNICATION"],
    evidence: f["SUPPORTING EVIDENCE"].split(/\n|;(?=\s*[a-z_]+\.)/).map((value) => value.trim()).filter(Boolean),
    nextFollowUp: f["NEXT FOLLOW-UP DATE"], humanApproval: f["REQUIRED HUMAN APPROVAL"],
    source: "live-ai", fresh: true, rawText, fields: f,
  };
}
