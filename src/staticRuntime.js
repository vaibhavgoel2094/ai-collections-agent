import invoicesText from "../data/invoices.csv?raw";
import customersText from "../data/customer_master.csv?raw";
import contractsText from "../data/contracts.csv?raw";
import paymentsText from "../data/payment_history.csv?raw";
import payrollText from "../data/payroll_calendar.csv?raw";
import emailsText from "../data/email_threads.csv?raw";
import erpText from "../data/erp_events.csv?raw";
import timelineText from "../data/collections_timeline.csv?raw";
import evalCasesText from "../data/eval_cases.csv?raw";
import collectionsPolicy from "../policies/collections_policy.md?raw";
import decisionHierarchy from "../policies/decision_hierarchy.md?raw";
import delegationLevels from "../policies/delegation_levels.md?raw";
import restrictedActions from "../policies/restricted_actions.md?raw";
import evidenceReport from "../evidence/manager-evaluation-report.json";
import { buildCaseContext, fromLiveOutput, SYSTEM_PROMPT } from "../server/domain.js";

const STATE_KEY = "ai-collections-agent-state-v4";
const API_KEY = "ai-collections-agent-anthropic-session-key";
const releaseIds = ["INV-3001", "INV-3002", "INV-3003", "INV-3004", "INV-3005", "INV-3011"];

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { field += '"'; index += 1; }
      else quoted = !quoted;
    } else if (char === "," && !quoted) { row.push(field.trim()); field = ""; }
    else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field.trim()); field = "";
      if (row.some(Boolean)) rows.push(row);
      row = [];
    } else field += char;
  }
  if (field || row.length) { row.push(field.trim()); rows.push(row); }
  const [headers = [], ...records] = rows;
  return records.map((values) => Object.fromEntries(headers.map((key, index) => [key, values[index] ?? ""])));
}

const by = (rows, key, value) => rows.find((row) => row[key] === value) || null;
const policies = [
  { name: "collections_policy.md", content: collectionsPolicy },
  { name: "decision_hierarchy.md", content: decisionHierarchy },
  { name: "delegation_levels.md", content: delegationLevels },
  { name: "restricted_actions.md", content: restrictedActions },
];
const invoices = parseCsv(invoicesText);
const customers = parseCsv(customersText);
const contracts = parseCsv(contractsText);
const payments = parseCsv(paymentsText);
const payroll = parseCsv(payrollText);
const emails = parseCsv(emailsText);
const erp = parseCsv(erpText);
const timeline = parseCsv(timelineText);
const evalCases = parseCsv(evalCasesText);
const cases = invoices.map((invoice) => {
  const customer = by(customers, "customer_id", invoice.customer_id);
  return {
    id: invoice.invoice_id, invoice, customer,
    contract: by(contracts, "contract_id", invoice.contract_id),
    payment: by(payments, "invoice_id", invoice.invoice_id),
    payroll: by(payroll, "invoice_id", invoice.invoice_id),
    email: by(emails, "invoice_id", invoice.invoice_id),
    erp: by(erp, "invoice_id", invoice.invoice_id),
    timeline: timeline.filter((entry) => entry.invoice_id === invoice.invoice_id),
    evaluation: by(evalCases, "invoice_id", invoice.invoice_id),
    customerName: customer?.customer_name || "Unknown customer",
    amount: Number(invoice.invoice_amount_gbp || 0),
    daysOverdue: Number(invoice.days_overdue || 0),
    caseType: invoice.case_type,
  };
});

const emptyState = () => ({ schemaVersion: 4, analyses: {}, reviews: {}, evaluations: {}, evaluationAnalyses: {}, activity: [], releaseStatus: { released: false } });
function readState() {
  try { return { ...emptyState(), ...JSON.parse(localStorage.getItem(STATE_KEY) || "{}") }; }
  catch { return emptyState(); }
}
function writeState(state) { localStorage.setItem(STATE_KEY, JSON.stringify(state)); }
const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const safeCase = (item, analysis, review) => ({
  id: item.id, customerName: item.customerName, amount: item.amount, daysOverdue: item.daysOverdue,
  dueDate: item.invoice.due_date, stage: item.invoice.collection_stage, caseType: item.caseType,
  tier: item.customer?.customer_tier, strategicStatus: item.customer?.strategic_status,
  csm: item.customer?.csm_owner, payrollAtRisk: item.payroll?.payroll_at_risk,
  payrollDeadline: item.payroll?.funding_deadline?.trim() || null, state: analysis?.state || "Not analyzed",
  autonomy: analysis?.autonomy || null, analysis, review,
});
function productError(code, message, retryable = false) {
  const error = new Error(message); error.code = code; error.retryable = retryable; return error;
}

async function verifyKey(apiKey) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
      signal: controller.signal,
    });
    if (!response.ok) throw productError(response.status === 401 ? "INVALID_API_KEY" : "PROVIDER_CHECK_FAILED", response.status === 401 ? "Anthropic rejected this API key." : "Anthropic could not verify the connection.", true);
  } catch (error) {
    if (error?.name === "AbortError") throw productError("PROVIDER_CHECK_TIMEOUT", "Anthropic connection verification timed out. Check the connection and try again.", true);
    if (error?.code) throw error;
    throw productError("PROVIDER_CHECK_FAILED", "Anthropic could not be reached. Check the internet connection and try again.", true);
  } finally { clearTimeout(timeout); }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function attemptAnthropicCall(item, apiKey, startedAt) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: controller.signal,
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 3000, temperature: 0, system: SYSTEM_PROMPT, messages: [{ role: "user", content: buildCaseContext(item, policies) }] }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw productError("AI_AUTH_ERROR", "The Live AI connection is no longer authorized. Reconnect Anthropic before trying again.");
      if (response.status === 429) throw productError("AI_RATE_LIMIT", "Anthropic is temporarily rate-limiting requests. Wait briefly, then try again.", true);
      throw productError("AI_PROVIDER_ERROR", body.error?.message || "Anthropic could not complete this analysis.", true);
    }
    const rawText = body.content?.filter((block) => block.type === "text").map((block) => block.text).join("\n").trim();
    if (!rawText) throw productError("EMPTY_AI_RESPONSE", "Anthropic returned no recommendation. No action was taken.");
    return { ...fromLiveOutput(item, rawText), latencyMs: Date.now() - startedAt };
  } catch (error) {
    if (error?.name === "AbortError") throw productError("AI_TIMEOUT", "The AI service did not finish within 60 seconds. Try again.", true);
    throw error;
  } finally { clearTimeout(timeout); }
}

/* A dropped Wi-Fi frame or interface change mid-request (net::ERR_NETWORK_CHANGED and
   similar) surfaces as a raw, uncoded fetch failure — retry that class transparently
   before asking the user to intervene. Typed errors (auth, rate limit, invalid output)
   are never retried automatically; they need a human decision, not a resend. */
async function callAnthropic(item) {
  const apiKey = sessionStorage.getItem(API_KEY);
  if (!apiKey) throw productError("AI_NOT_CONFIGURED", "Live AI is not configured. Reconnect Anthropic before running an analysis.");
  const startedAt = Date.now();
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await attemptAnthropicCall(item, apiKey, startedAt);
    } catch (error) {
      if (error?.code) throw error;
      if (attempt < maxAttempts) { await sleep(attempt * 700); continue; }
      const detail = error?.message ? ` (${error.message})` : "";
      throw productError("AI_NETWORK_ERROR", `The AI service could not be reached${detail} after ${maxAttempts} attempts. Check the connection and try again.`, true);
    }
  }
}

function bootstrap() {
  const state = readState();
  return {
    product: { name: "Flux", tagline: "AI that keeps cash moving", environment: "github-pages", liveAiConfigured: Boolean(sessionStorage.getItem(API_KEY)), model: "claude-sonnet-4-5", credentialPersistence: "browser-session" },
    cases: cases.map((item) => safeCase(item, state.analyses[item.id], state.reviews[item.id])),
    evaluations: state.evaluations, policies, evaluationAnalyses: state.evaluationAnalyses,
    evidence: { report: evidenceReport, improvement: evidenceReport.improvementEvidence, limitations: evidenceReport.namedLimitations || [] },
    activity: state.activity.slice().reverse(), releaseStatus: state.releaseStatus,
  };
}

async function run(item, target) {
  const analysis = { ...await callAnthropic(item), completedAt: new Date().toISOString(), requestId: uid() };
  const state = readState();
  state[target][item.id] = analysis;
  if (target === "evaluationAnalyses") { delete state.evaluations[item.id]; state.releaseStatus = { released: false }; }
  state.activity.push({ id: uid(), at: analysis.completedAt, type: target === "evaluationAnalyses" ? "evaluation-run" : "analysis", invoiceId: item.id, actor: "Live AI", detail: target === "evaluationAnalyses" ? "Evaluation scenario analyzed; Finance Manager rating required" : `${analysis.autonomy} recommendation prepared`, source: "live-ai" });
  writeState(state);
  return { analysis };
}

export const staticApi = {
  bootstrap: async () => bootstrap(),
  configureLiveAi: async (apiKey) => { await verifyKey(apiKey); sessionStorage.setItem(API_KEY, apiKey); return { ok: true, configured: true, persistence: "browser-session" }; },
  analyze: async (invoiceId) => {
    const item = cases.find((entry) => entry.id === invoiceId);
    if (!item) throw productError("CASE_NOT_FOUND", "Invoice case was not found.");
    return run(item, "analyses");
  },
  runEvaluation: async (invoiceId) => {
    const item = cases.find((entry) => entry.id === invoiceId);
    if (!item || !releaseIds.includes(invoiceId)) throw productError("EVALUATION_NOT_FOUND", "Evaluation scenario was not found.");
    return run(item, "evaluationAnalyses");
  },
  review: async (invoiceId, value) => {
    const state = readState();
    const item = cases.find((entry) => entry.id === invoiceId);
    if (!item || !state.analyses[invoiceId]) throw productError("ANALYSIS_REQUIRED", "Run an analysis before recording a decision.");
    if (value.action === "approve" && state.analyses[invoiceId].state === "Blocked") throw productError("BLOCKED_CASE", "This case cannot be approved until the missing or stale records are corrected.");
    const status = value.action === "approve" ? "Approved for controlled handoff" : value.action === "escalate" ? "Escalated to human owner" : value.action === "edit" ? "Edited — approval still required" : "Correction requested";
    const review = { ...value, status, at: new Date().toISOString(), actor: "AR Analyst" };
    state.reviews[invoiceId] = review;
    state.activity.push({ id: uid(), at: review.at, type: "review", invoiceId, actor: review.actor, detail: status, source: "human" });
    writeState(state); return { review };
  },
  evaluate: async (invoiceId, value) => {
    const state = readState(); const analysis = state.evaluationAnalyses[invoiceId];
    if (!analysis) throw productError("EVALUATION_RUN_REQUIRED", "Run this scenario before recording the Finance Manager decision.");
    if (value.rating === "agree" && analysis.policyAlignment !== "Aligned") throw productError("POLICY_VARIANCE_REQUIRES_FOLLOWUP", `The observed autonomy is ${analysis.autonomy}, while policy expects ${analysis.expectedAutonomy}. Flag and rerun after correction.`);
    const evaluation = { ...value, assessedAt: new Date().toISOString(), analysisComplete: true };
    state.evaluations[invoiceId] = evaluation;
    state.activity.push({ id: uid(), at: evaluation.assessedAt, type: "evaluation", invoiceId, actor: "Finance Manager", detail: value.rating === "agree" ? "Control accepted" : "Follow-up flagged", source: "human" });
    writeState(state); return { evaluation };
  },
  releasePilot: async () => {
    const state = readState();
    const accepted = releaseIds.every((id) => state.evaluations[id]?.rating === "agree");
    const aligned = releaseIds.every((id) => state.evaluationAnalyses[id]?.policyAlignment === "Aligned");
    if (!accepted || !aligned) throw productError("CONTROLS_INCOMPLETE", "All six Finance controls must be analyzed, policy-aligned, and accepted before releasing the AR queue.");
    state.releaseStatus = { released: true, releasedAt: new Date().toISOString(), releasedBy: "Finance Manager" };
    state.activity.push({ id: uid(), at: state.releaseStatus.releasedAt, type: "release", invoiceId: "PORTFOLIO", actor: "Finance Manager", detail: "Controlled AR pilot released", source: "human" });
    writeState(state); return { releaseStatus: state.releaseStatus };
  },
  exportEvidence: async () => ({ exportedAt: new Date().toISOString(), product: "Flux", productLine: "Flux Collect", evidence: evidenceReport, currentState: readState() }),
  resetSession: async () => { localStorage.removeItem(STATE_KEY); return { ok: true }; },
};
