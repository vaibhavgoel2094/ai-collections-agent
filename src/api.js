import { staticApi } from "./staticRuntime.js";

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error?.message || `Request failed (${response.status})`);
    error.code = body.error?.code;
    error.retryable = body.error?.retryable;
    throw error;
  }
  return body;
}

const serverApi = {
  bootstrap: () => request("/api/bootstrap"),
  configureLiveAi: (apiKey) => request("/api/setup/provider", { method: "POST", body: JSON.stringify({ apiKey }) }),
  analyze: (invoiceId, mode = "live") => request(`/api/cases/${invoiceId}/analyze`, { method: "POST", body: JSON.stringify({ mode }) }),
  runEvaluation: (invoiceId, mode = "live") => request(`/api/evaluations/${invoiceId}/run`, { method: "POST", body: JSON.stringify({ mode }) }),
  review: (invoiceId, value) => request(`/api/cases/${invoiceId}/review`, { method: "POST", body: JSON.stringify(value) }),
  evaluate: (invoiceId, value) => request(`/api/evaluations/${invoiceId}`, { method: "PUT", body: JSON.stringify(value) }),
  releasePilot: () => request("/api/release", { method: "POST", body: "{}" }),
  exportEvidence: () => request("/api/export"),
  resetSession: () => request("/api/reset", { method: "POST", body: "{}" }),
};

const isStaticDeployment = typeof window !== "undefined" && (window.location.hostname.endsWith("github.io") || new URLSearchParams(window.location.search).has("static-demo"));
export const api = isStaticDeployment ? staticApi : serverApi;
