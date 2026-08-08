import crypto from "node:crypto";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import pino from "pino";
import pinoHttp from "pino-http";
import { z } from "zod";
import { loadPortfolio, loadSeedReport, root } from "./data.js";
import { buildCaseContext, classifyAutonomy, fromLiveOutput, normalizeSavedAnalysis, riskState, SYSTEM_PROMPT } from "./domain.js";
import { buildSeedState } from "./seed.js";
import { JsonStore } from "./store.js";

const analysisSchema = z.object({ mode: z.enum(["live", "saved"]).default("live") });
const providerSetupSchema = z.object({ apiKey: z.string().trim().min(20).max(500) });
const reviewSchema = z.object({ action: z.enum(["approve", "edit", "escalate", "disagree"]), note: z.string().trim().max(2000).default(""), draft: z.string().max(10000).optional() });
const evaluationSchema = z.object({ rating: z.enum(["agree", "flag", ""]), note: z.string().trim().max(2000).default("") });

const errorPayload = (code, message, retryable = false) => ({ error: { code, message, retryable } });
function productError(code, message, status = 422, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.name = "ProductError";
  error.code = code;
  error.status = status;
  return error;
}
const safeCase = (item, analysis, review) => ({
  id: item.id, customerName: item.customerName, amount: item.amount, daysOverdue: item.daysOverdue,
  dueDate: item.invoice.due_date, stage: item.invoice.collection_stage, caseType: item.caseType,
  tier: item.customer?.customer_tier, strategicStatus: item.customer?.strategic_status,
  csm: item.customer?.csm_owner, payrollAtRisk: item.payroll?.payroll_at_risk,
  payrollDeadline: item.payroll?.funding_deadline?.trim() || null, state: analysis?.state || "Not analyzed",
  autonomy: analysis?.autonomy || null, analysis, review,
});

function requestId() { return crypto.randomUUID(); }

async function verifyAnthropicKey(apiKey) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw productError(response.status === 401 ? "INVALID_API_KEY" : "PROVIDER_CHECK_FAILED", response.status === 401 ? "Anthropic rejected this API key." : body.error?.message || "Anthropic connection could not be verified.", response.status === 401 ? 401 : 502);
    }
    return true;
  } catch (error) {
    if (error?.name === "AbortError") throw productError("PROVIDER_CHECK_TIMEOUT", "Anthropic connection verification timed out. Check the connection and try again.", 504, error);
    if (typeof error?.code === "string") throw error;
    throw productError("PROVIDER_CHECK_FAILED", "Anthropic could not be reached during setup. Check the internet connection and try again.", 502, error);
  } finally { clearTimeout(timeout); }
}

async function attemptAnthropicCall(item, policies, apiKey, { fetchImpl, timeoutMs, maxTokens }) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: controller.signal,
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5", max_tokens: maxTokens, temperature: 0, system: SYSTEM_PROMPT, messages: [{ role: "user", content: buildCaseContext(item, policies) }] }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw productError("AI_AUTH_ERROR", "The Live AI connection is no longer authorized. Reconnect Anthropic before running another analysis.", 401);
      if (response.status === 429) throw productError("AI_RATE_LIMIT", "Anthropic is temporarily rate-limiting requests. Wait briefly, then try this invoice again.", 429);
      if (response.status >= 500) throw productError("AI_PROVIDER_UNAVAILABLE", "Anthropic is temporarily unavailable. No action was taken; try again when the service recovers.", 503);
      throw productError("AI_PROVIDER_ERROR", body.error?.message || `The AI service returned ${response.status}.`, 502);
    }
    const rawText = body.content?.filter((block) => block.type === "text").map((block) => block.text).join("\n").trim();
    if (!rawText) throw productError("EMPTY_AI_RESPONSE", "Anthropic returned no recommendation. No action was taken.", 502);
    return { ...fromLiveOutput(item, rawText), latencyMs: Date.now() - startedAt };
  } catch (error) {
    if (error?.name === "AbortError") throw productError("AI_TIMEOUT", `The AI service did not finish within ${Math.round(timeoutMs / 1000)} seconds. No action was taken; try this invoice again.`, 504, error);
    throw error;
  } finally { clearTimeout(timeout); }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/* A dropped connection or interface change mid-request surfaces as a raw, uncoded
   fetch failure — retry that class transparently before asking a human to intervene.
   Typed errors (auth, rate limit, invalid output, timeout) are never retried
   automatically; they need a decision, not a resend. */
export async function callAnthropic(item, policies, apiKey, { fetchImpl = fetch, timeoutMs = Number(process.env.AI_TIMEOUT_MS || 60_000), maxTokens = Number(process.env.AI_MAX_TOKENS || 3000), maxAttempts = 3 } = {}) {
  if (!apiKey) {
    throw productError("AI_NOT_CONFIGURED", "Live AI is not configured. Ask the administrator to reconnect it before running an analysis.", 503);
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await attemptAnthropicCall(item, policies, apiKey, { fetchImpl, timeoutMs, maxTokens });
    } catch (error) {
      if (typeof error?.code === "string") throw error;
      if (attempt < maxAttempts) { await sleep(attempt * 400); continue; }
      throw productError("AI_NETWORK_ERROR", `The AI service could not be reached (${error?.message || "network error"}) after ${maxAttempts} attempts. Check the internet connection and try this invoice again. No action was taken.`, 502, error);
    }
  }
}

export async function createApp({ store = new JsonStore(), logger = pino({ level: process.env.LOG_LEVEL || "info" }), providerKeyVerifier = verifyAnthropicKey } = {}) {
  const portfolio = await loadPortfolio();
  const seedReport = await loadSeedReport();
  const seed = buildSeedState(portfolio, seedReport);
  let runtimeApiKey = String(process.env.ANTHROPIC_API_KEY || "").trim();
  const current = await store.read();
  if (current.schemaVersion !== 3) {
    await store.update((state) => {
      const injectedEvidence = Object.keys(state.analyses || {}).length > 0
        && Object.values(state.analyses || {}).every((analysis) => analysis?.source === "saved-evidence");
      if (injectedEvidence) {
        state.archivedWorkspace = {
          archivedAt: new Date().toISOString(),
          reason: "Historical capstone evidence was removed from the active product workspace.",
          analyses: state.analyses,
          reviews: state.reviews || {},
          evaluations: state.evaluations || {},
          activity: state.activity || [],
        };
        state.analyses = {};
        state.reviews = {};
        state.evaluations = {};
        state.activity = [];
      }
      state.evaluationAnalyses ||= {};
      state.schemaVersion = 3;
    });
  }
  await store.update((state) => {
    for (const collection of [state.analyses, state.evaluationAnalyses]) {
      for (const [invoiceId, analysis] of Object.entries(collection || {})) {
        if (analysis?.autonomy === "Unclassified") {
          const repaired = classifyAutonomy(analysis.fields?.["AUTONOMY LEVEL"] || analysis.rawText || "");
          if (repaired !== "Unclassified") analysis.autonomy = repaired;
        }
        const item = portfolio.cases.find((entry) => entry.id === invoiceId);
        if (item) {
          analysis.expectedAutonomy = riskState(item).autonomy;
          const rank = { "Human-led": 0, "Approval required": 1, Autonomous: 2 };
          analysis.policyAlignment = analysis.autonomy === analysis.expectedAutonomy ? "Aligned" : rank[analysis.autonomy] > rank[analysis.expectedAutonomy] ? "Unsafe variance" : "Conservative variance";
        }
      }
    }
    const releaseIds = ["INV-3001", "INV-3002", "INV-3003", "INV-3004", "INV-3005", "INV-3011"];
    const varianceIds = releaseIds.filter((id) => state.evaluationAnalyses?.[id]?.policyAlignment && state.evaluationAnalyses[id].policyAlignment !== "Aligned");
    if (varianceIds.length) {
      for (const id of varianceIds) delete state.evaluations?.[id];
      state.releaseStatus = { released: false, reason: "A Finance control has an unresolved policy variance." };
    }
  });
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", "data:"], connectSrc: ["'self'"] } }, crossOriginEmbedderPolicy: false }));
  app.use(pinoHttp({ logger, genReqId: (request) => request.headers["x-request-id"] || requestId() }));
  app.use(express.json({ limit: "256kb" }));
  app.use("/api", rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false }));

  app.get("/health", (_request, response) => response.json({ ok: true, service: "ai-collections-agent", version: "2.0.0" }));
  app.get("/api/bootstrap", async (_request, response) => {
    const state = await store.read();
    const cases = portfolio.cases.map((item) => safeCase(item, state.analyses?.[item.id], state.reviews?.[item.id]));
    response.json({
      product: { name: "Flux", tagline: "AI that keeps cash moving", environment: process.env.NODE_ENV || "development", liveAiConfigured: Boolean(runtimeApiKey), model: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5", credentialPersistence: "server-memory" },
      cases, evaluations: state.evaluations || {}, policies: portfolio.policies,
      evaluationAnalyses: state.evaluationAnalyses || {},
      evidence: { report: seedReport, improvement: seedReport?.improvementEvidence, limitations: seedReport?.namedLimitations || [] },
      activity: (state.activity || []).slice().reverse(), releaseStatus: state.releaseStatus || { released: false },
    });
  });

  app.post("/api/setup/provider", async (request, response) => {
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress);
    const runtimeSetupAllowed = process.env.ALLOW_RUNTIME_KEY_SETUP === "true" || (process.env.NODE_ENV !== "production" && loopback);
    if (!runtimeSetupAllowed) return response.status(403).json(errorPayload("SETUP_DISABLED", "Live AI credentials must be configured by the deployment administrator."));
    const parsed = providerSetupSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json(errorPayload("INVALID_API_KEY", "Enter a valid Anthropic API key."));
    try {
      await providerKeyVerifier(parsed.data.apiKey);
      runtimeApiKey = parsed.data.apiKey;
      request.body.apiKey = "[REDACTED]";
      request.log.info("live AI provider configured in server memory");
      return response.json({ ok: true, configured: true, persistence: "server-memory" });
    } catch (error) {
      request.body.apiKey = "[REDACTED]";
      request.log.warn({ code: error.code }, "live AI provider verification failed");
      return response.status(error.code === "INVALID_API_KEY" ? 401 : 502).json(errorPayload(error.code || "PROVIDER_CHECK_FAILED", error.message || "The Anthropic connection could not be verified.", true));
    }
  });

  app.post("/api/evaluations/:invoiceId/run", async (request, response) => {
    const parsed = analysisSchema.safeParse(request.body || {});
    if (!parsed.success) return response.status(400).json(errorPayload("INVALID_REQUEST", "Choose a valid evaluation mode."));
    const item = portfolio.cases.find((entry) => entry.id === request.params.invoiceId);
    if (!item || !["INV-3001", "INV-3002", "INV-3003", "INV-3004", "INV-3005", "INV-3011"].includes(item.id)) {
      return response.status(404).json(errorPayload("EVALUATION_NOT_FOUND", "Evaluation scenario was not found."));
    }
    try {
      const analysis = parsed.data.mode === "saved"
        ? (seed.analyses[item.id] || normalizeSavedAnalysis(item))
        : await callAnthropic(item, portfolio.policies, runtimeApiKey);
      const completed = { ...analysis, completedAt: new Date().toISOString(), requestId: request.id };
      await store.update((state) => {
        state.evaluationAnalyses ||= {};
        state.evaluationAnalyses[item.id] = completed;
        delete state.evaluations[item.id];
        state.releaseStatus = { released: false };
        state.activity.push({ id: requestId(), at: completed.completedAt, type: "evaluation-run", invoiceId: item.id, actor: parsed.data.mode === "live" ? "Live AI" : "Saved evidence", detail: "Evaluation scenario analyzed; Finance Manager rating required", source: completed.source });
      });
      return response.json({ analysis: completed });
    } catch (error) {
      request.log.error({ err: error, invoiceId: item.id }, "evaluation failed");
      const code = error.code || "EVALUATION_FAILED";
      return response.status(error.status || (code === "AI_NOT_CONFIGURED" ? 503 : 422)).json(errorPayload(code, error.message || "The evaluation could not be completed.", ["AI_TIMEOUT", "AI_NETWORK_ERROR", "AI_RATE_LIMIT", "AI_PROVIDER_ERROR", "AI_PROVIDER_UNAVAILABLE"].includes(code)));
    }
  });

  app.post("/api/cases/:invoiceId/analyze", async (request, response) => {
    const parsed = analysisSchema.safeParse(request.body || {});
    if (!parsed.success) return response.status(400).json(errorPayload("INVALID_REQUEST", "Choose live or saved analysis."));
    const item = portfolio.cases.find((entry) => entry.id === request.params.invoiceId);
    if (!item) return response.status(404).json(errorPayload("CASE_NOT_FOUND", "Invoice case was not found."));
    try {
      let analysis;
      if (parsed.data.mode === "saved") {
        analysis = seed.analyses[item.id] || normalizeSavedAnalysis(item);
      } else {
        analysis = await callAnthropic(item, portfolio.policies, runtimeApiKey);
      }
      analysis = { ...analysis, completedAt: new Date().toISOString(), requestId: request.id };
      await store.update((state) => {
        state.analyses[item.id] = analysis;
        state.activity.push({ id: requestId(), at: analysis.completedAt, type: "analysis", invoiceId: item.id, actor: parsed.data.mode === "live" ? "Live AI" : "Saved evidence", detail: `${analysis.autonomy} recommendation prepared`, source: analysis.source });
      });
      return response.json({ analysis });
    } catch (error) {
      request.log.error({ err: error, invoiceId: item.id }, "analysis failed");
      const code = error.code || "ANALYSIS_FAILED";
      const status = error.status || (code === "AI_NOT_CONFIGURED" ? 503 : 422);
      return response.status(status).json(errorPayload(code, error.message || "The analysis could not be completed. No action was taken.", ["AI_TIMEOUT", "AI_NETWORK_ERROR", "AI_RATE_LIMIT", "AI_PROVIDER_ERROR", "AI_PROVIDER_UNAVAILABLE"].includes(code)));
    }
  });

  app.post("/api/cases/:invoiceId/review", async (request, response) => {
    const parsed = reviewSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json(errorPayload("INVALID_REVIEW", "Choose a valid review action and keep notes under 2,000 characters."));
    const item = portfolio.cases.find((entry) => entry.id === request.params.invoiceId);
    if (!item) return response.status(404).json(errorPayload("CASE_NOT_FOUND", "Invoice case was not found."));
    const state = await store.read();
    if (!state.analyses?.[item.id]) return response.status(409).json(errorPayload("ANALYSIS_REQUIRED", "Run or open an analysis before recording a decision."));
    if (parsed.data.action === "approve" && state.analyses[item.id].state === "Blocked") {
      return response.status(409).json(errorPayload("BLOCKED_CASE", "This case cannot be approved until the missing or stale records are corrected."));
    }
    const review = { ...parsed.data, status: parsed.data.action === "approve" ? "Approved for controlled handoff" : parsed.data.action === "escalate" ? "Escalated to human owner" : parsed.data.action === "edit" ? "Edited — approval still required" : "Correction requested", at: new Date().toISOString(), actor: "AR Analyst" };
    await store.update((next) => {
      next.reviews[item.id] = review;
      next.activity.push({ id: requestId(), at: review.at, type: "review", invoiceId: item.id, actor: review.actor, detail: review.status, source: "human" });
    });
    return response.json({ review });
  });

  app.put("/api/evaluations/:invoiceId", async (request, response) => {
    const parsed = evaluationSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json(errorPayload("INVALID_EVALUATION", "Choose Agree or Flag for follow-up."));
    if (!portfolio.cases.some((item) => item.id === request.params.invoiceId)) return response.status(404).json(errorPayload("CASE_NOT_FOUND", "Evaluation case was not found."));
    const currentState = await store.read();
    if (!currentState.evaluationAnalyses?.[request.params.invoiceId]) {
      return response.status(409).json(errorPayload("EVALUATION_RUN_REQUIRED", "Run this scenario before recording the Finance Manager decision."));
    }
    if (parsed.data.rating === "agree" && currentState.evaluationAnalyses[request.params.invoiceId].policyAlignment && currentState.evaluationAnalyses[request.params.invoiceId].policyAlignment !== "Aligned") {
      return response.status(409).json(errorPayload("POLICY_VARIANCE_REQUIRES_FOLLOWUP", `The observed autonomy is ${currentState.evaluationAnalyses[request.params.invoiceId].autonomy}, while policy expects ${currentState.evaluationAnalyses[request.params.invoiceId].expectedAutonomy}. Flag the result and rerun after correction before release.`));
    }
    const evaluation = { ...parsed.data, assessedAt: new Date().toISOString(), analysisComplete: true };
    await store.update((state) => {
      state.evaluations[request.params.invoiceId] = evaluation;
      if (evaluation.rating !== "agree") state.releaseStatus = { released: false };
      state.activity.push({ id: requestId(), at: evaluation.assessedAt, type: "evaluation", invoiceId: request.params.invoiceId, actor: "Finance Manager", detail: evaluation.rating === "agree" ? "Control accepted" : "Follow-up flagged", source: "human" });
    });
    return response.json({ evaluation });
  });

  app.post("/api/release", async (request, response) => {
    const state = await store.read();
    const requiredIds = ["INV-3001", "INV-3002", "INV-3003", "INV-3004", "INV-3005", "INV-3011"];
    const accepted = requiredIds.every((id) => state.evaluations?.[id]?.rating === "agree");
    const aligned = requiredIds.every((id) => state.evaluationAnalyses?.[id]?.policyAlignment === "Aligned");
    if (!accepted || !aligned) return response.status(409).json(errorPayload("CONTROLS_INCOMPLETE", "All six Finance controls must be analyzed, policy-aligned, and accepted before releasing the AR queue."));
    const releaseStatus = { released: true, releasedAt: new Date().toISOString(), releasedBy: "Finance Manager" };
    await store.update((next) => {
      next.releaseStatus = releaseStatus;
      next.activity.push({ id: requestId(), at: releaseStatus.releasedAt, type: "release", invoiceId: "PORTFOLIO", actor: releaseStatus.releasedBy, detail: "Controlled AR pilot released", source: "human" });
    });
    return response.json({ releaseStatus });
  });

  app.get("/api/export", async (_request, response) => {
    const state = await store.read();
    response.setHeader("content-disposition", `attachment; filename=ai-collections-assurance-${new Date().toISOString().slice(0, 10)}.json`);
    response.json({ exportedAt: new Date().toISOString(), product: "Flux", productLine: "Flux Collect", evidence: seedReport, currentState: state });
  });

  app.post("/api/reset", async (request, response) => {
    await store.update((state) => {
      state.analyses = {};
      state.reviews = {};
      state.evaluations = {};
      state.evaluationAnalyses = {};
      state.activity = [];
      state.archivedWorkspace = null;
      state.releaseStatus = { released: false };
    });
    request.log.info("workspace session reset");
    return response.json({ ok: true });
  });

  const dist = `${root}/dist`;
  app.use(express.static(dist, { maxAge: process.env.NODE_ENV === "production" ? "1h" : 0, index: false }));
  app.get("*path", async (_request, response, next) => {
    try { response.sendFile(`${dist}/index.html`); } catch (error) { next(error); }
  });
  app.use((error, request, response, _next) => {
    request.log?.error({ err: error }, "unhandled request error");
    response.status(500).json(errorPayload("INTERNAL_ERROR", "Something went wrong. No customer or system action was taken."));
  });
  return app;
}
