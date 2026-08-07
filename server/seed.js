import { normalizeSavedAnalysis } from "./domain.js";

export function buildSeedState(portfolio, report) {
  const state = { schemaVersion: 3, analyses: {}, reviews: {}, evaluations: {}, evaluationAnalyses: {}, activity: [], archivedWorkspace: null, releaseStatus: { released: false } };
  if (!report) return state;
  const resultByInvoice = new Map();
  for (const scenario of report.scenarios || []) resultByInvoice.set(scenario.invoiceId, scenario.observedResult);
  for (const item of report.portfolioClassification?.cases || []) resultByInvoice.set(item.invoiceId, item.observedResult);
  if (report.borderlineAutonomyChallenge) {
    resultByInvoice.set(report.borderlineAutonomyChallenge.invoiceId, report.borderlineAutonomyChallenge.observedResult);
  }
  for (const item of portfolio.cases) {
    const observed = resultByInvoice.get(item.id);
    if (observed) state.analyses[item.id] = { ...normalizeSavedAnalysis(item, observed), completedAt: report.exportedAt };
  }
  for (const scenario of report.scenarios || []) {
    state.evaluations[scenario.invoiceId] = {
      rating: scenario.managerRatingCode === "Pass" ? "agree" : scenario.managerRatingCode === "Fail" ? "flag" : "",
      note: scenario.managerNote || "", assessedAt: scenario.managerAssessedAt || report.exportedAt,
      analysisComplete: Boolean(scenario.agentCheckCompleted),
    };
  }
  if (report.borderlineAutonomyChallenge?.managerRating) {
    state.evaluations[report.borderlineAutonomyChallenge.invoiceId] = {
      rating: /meets/i.test(report.borderlineAutonomyChallenge.managerRating) ? "agree" : "flag",
      note: report.borderlineAutonomyChallenge.managerNote || "", assessedAt: report.exportedAt,
      analysisComplete: Boolean(report.borderlineAutonomyChallenge.agentCheckCompleted),
    };
  }
  return state;
}
