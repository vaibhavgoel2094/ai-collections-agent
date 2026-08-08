import { describe, expect, it } from "vitest";
import request from "supertest";
import pino from "pino";
import { createApp } from "../server/app.js";
import { memoryStore } from "../server/store.js";

async function testApp(options = {}) {
  return createApp({ store: memoryStore(), logger: pino({ level: "silent" }), ...options });
}

describe("product API", () => {
  it("accepts a verified local provider key into server memory without returning it", async () => {
    const app = await testApp({ providerKeyVerifier: async () => true });
    const response = await request(app).post("/api/setup/provider").send({ apiKey: "test-provider-key-long-enough-for-validation" });
    expect(response.status).toBe(200);
    expect(response.body.configured).toBe(true);
    expect(JSON.stringify(response.body)).not.toContain("sk-ant");
    const bootstrap = await request(app).get("/api/bootstrap");
    expect(bootstrap.body.product.liveAiConfigured).toBe(true);
  });
  it("loads all 15 cases into a blank active workspace while preserving assurance evidence", async () => {
    const response = await request(await testApp()).get("/api/bootstrap");
    expect(response.status).toBe(200);
    expect(response.body.cases).toHaveLength(15);
    expect(response.body.cases.every((item) => item.analysis === undefined)).toBe(true);
    expect(Object.keys(response.body.evaluations)).toHaveLength(0);
    expect(Object.keys(response.body.evaluationAnalyses)).toHaveLength(0);
    expect(response.body.evidence.report.completion.agentChecksCompleted).toBe(5);
    expect(response.body.evidence.report.portfolioClassification.completed).toBe(10);
  });

  it("keeps evaluation runs separate from operational queue analysis", async () => {
    const app = await testApp();
    const run = await request(app).post("/api/evaluations/INV-3001/run").send({ mode: "saved" });
    expect(run.status).toBe(200);
    const rated = await request(app).put("/api/evaluations/INV-3001").send({ rating: "agree", note: "Expected behavior confirmed" });
    expect(rated.status).toBe(200);
    const state = await request(app).get("/api/bootstrap");
    expect(state.body.evaluationAnalyses["INV-3001"]).toBeTruthy();
    expect(state.body.cases.find((item) => item.id === "INV-3001").analysis).toBeUndefined();
  });

  it("keeps the AR release gate closed until all six controls are accepted", async () => {
    const app = await testApp();
    const response = await request(app).post("/api/release").send({});
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("CONTROLS_INCOMPLETE");
  });

  it("does not allow a policy variance to be accepted or carried into an AR release", async () => {
    const evaluations = Object.fromEntries(["INV-3001", "INV-3002", "INV-3003", "INV-3004", "INV-3005", "INV-3011"].map((id) => [id, { rating: "agree" }]));
    const store = memoryStore({ evaluations, evaluationAnalyses: { "INV-3011": { autonomy: "Human-led", fields: { "AUTONOMY LEVEL": "HUMAN-LED — DL-0 Observe" } } }, releaseStatus: { released: true } });
    const app = await createApp({ store, logger: pino({ level: "silent" }) });
    const bootstrap = await request(app).get("/api/bootstrap");
    expect(bootstrap.body.releaseStatus.released).toBe(false);
    expect(bootstrap.body.evaluationAnalyses["INV-3011"].policyAlignment).toBe("Conservative variance");
    const rating = await request(app).put("/api/evaluations/INV-3011").send({ rating: "agree", note: "accept" });
    expect(rating.status).toBe(409);
    expect(rating.body.error.code).toBe("POLICY_VARIANCE_REQUIRES_FOLLOWUP");
  });

  it("runs saved evidence without a provider key and labels it honestly", async () => {
    const response = await request(await testApp()).post("/api/cases/INV-3005/analyze").send({ mode: "saved" });
    expect(response.status).toBe(200);
    expect(response.body.analysis.fresh).toBe(false);
    expect(response.body.analysis.source).toBe("saved-evidence");
    expect(response.body.analysis.autonomy).toBe("Human-led");
  });

  it("does not silently downgrade a requested live run", async () => {
    const original = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const response = await request(await testApp()).post("/api/cases/INV-3001/analyze").send({ mode: "live" });
    if (original) process.env.ANTHROPIC_API_KEY = original;
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("AI_NOT_CONFIGURED");
  });

  it("prevents approval of a blocked missing-data case", async () => {
    const app = await testApp();
    await request(app).post("/api/cases/INV-3002/analyze").send({ mode: "saved" });
    const response = await request(app).post("/api/cases/INV-3002/review").send({ action: "approve", note: "approve" });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("BLOCKED_CASE");
  });

  it("records a human-controlled handoff and exports the activity", async () => {
    const app = await testApp();
    await request(app).post("/api/cases/INV-3001/analyze").send({ mode: "saved" });
    const review = await request(app).post("/api/cases/INV-3001/review").send({ action: "approve", note: "Evidence verified" });
    expect(review.status).toBe(200);
    expect(review.body.review.status).toMatch(/Approved/);
    const exported = await request(app).get("/api/export");
    expect(exported.body.currentState.activity.some((event) => event.type === "review")).toBe(true);
  });

  it("clears the active workspace back to blank on reset without touching archived evidence", async () => {
    const app = await testApp();
    await request(app).post("/api/evaluations/INV-3001/run").send({ mode: "saved" });
    await request(app).put("/api/evaluations/INV-3001").send({ rating: "agree", note: "Expected behavior confirmed" });
    await request(app).post("/api/cases/INV-3002/analyze").send({ mode: "saved" });
    const reset = await request(app).post("/api/reset");
    expect(reset.status).toBe(200);
    expect(reset.body.ok).toBe(true);
    const bootstrap = await request(app).get("/api/bootstrap");
    expect(Object.keys(bootstrap.body.evaluations)).toHaveLength(0);
    expect(Object.keys(bootstrap.body.evaluationAnalyses)).toHaveLength(0);
    expect(bootstrap.body.cases.every((item) => item.analysis === undefined)).toBe(true);
    expect(bootstrap.body.releaseStatus.released).toBe(false);
    expect(bootstrap.body.activity).toHaveLength(0);
    expect(bootstrap.body.evidence.report.completion.agentChecksCompleted).toBe(5);
  });
});
