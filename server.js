const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const host = "127.0.0.1";
const port = Number(process.env.PORT || 4173);
const projectRoot = __dirname;
const anthropicUrl = "https://api.anthropic.com/v1/messages";
const reviewStatePath = path.join(projectRoot, ".local-review-state.json");
const maxRequestBytes = 2 * 1024 * 1024;

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

async function readRequestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxRequestBytes) throw new Error("REQUEST_TOO_LARGE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function proxyAnthropic(request, response) {
  const apiKey = String(request.headers["x-api-key"] || "").trim();
  if (!apiKey) {
    sendJson(response, 401, { error: { message: "No Anthropic API key was supplied." } });
    return;
  }

  let body;
  try {
    body = await readRequestBody(request);
    JSON.parse(body);
  } catch (error) {
    const status = error.message === "REQUEST_TOO_LARGE" ? 413 : 400;
    sendJson(response, status, { error: { message: status === 413 ? "Request body is too large." : "Request body must be valid JSON." } });
    return;
  }

  try {
    const upstream = await fetch(anthropicUrl, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body,
    });
    const responseBody = await upstream.text();
    response.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(responseBody);
  } catch (_error) {
    sendJson(response, 502, {
      error: {
        message: "The local server could not reach api.anthropic.com. Check the network, VPN, proxy, or firewall allowlist.",
      },
    });
  }
}

async function serveIndex(response) {
  try {
    const html = await fs.readFile(path.join(projectRoot, "index.html"));
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(html);
  } catch (_error) {
    sendJson(response, 500, { error: { message: "index.html could not be loaded." } });
  }
}

function sanitizeReviewState(payload) {
  const evalResults = {};
  const rawResponses = {};
  for (const [invoiceId, result] of Object.entries(payload?.evalResults || {})) {
    if (!/^INV-\d+$/.test(invoiceId) || !result || typeof result !== "object") continue;
    evalResults[invoiceId] = {
      actual: typeof result.actual === "string" ? result.actual.slice(0, 20000) : "",
      verdict: ["Pass", "Needs work", "Fail"].includes(result.verdict) ? result.verdict : "",
      note: typeof result.note === "string" ? result.note.slice(0, 2000) : "",
      lastRunAt: typeof result.lastRunAt === "string" ? result.lastRunAt : "",
      lastAssessedAt: typeof result.lastAssessedAt === "string" ? result.lastAssessedAt : "",
    };
  }
  for (const [invoiceId, rawText] of Object.entries(payload?.rawResponses || {})) {
    if (/^INV-\d+$/.test(invoiceId) && typeof rawText === "string") {
      rawResponses[invoiceId] = rawText.slice(0, 50000);
    }
  }
  return { evalResults, rawResponses };
}

async function saveReviewState(request, response) {
  try {
    const payload = JSON.parse(await readRequestBody(request));
    const sanitized = sanitizeReviewState(payload);
    const imported = Object.keys(sanitized.evalResults).length;
    const rawCount = Object.keys(sanitized.rawResponses).length;
    if (imported === 0 && rawCount === 0) {
      sendJson(response, 422, { error: { message: "No saved review evidence was supplied; existing migration state was not changed." } });
      return;
    }
    await fs.writeFile(reviewStatePath, JSON.stringify(sanitized, null, 2), "utf8");
    sendJson(response, 200, { ok: true, imported, rawCount });
  } catch (error) {
    sendJson(response, error.message === "REQUEST_TOO_LARGE" ? 413 : 400, {
      error: { message: "Review evidence could not be imported." },
    });
  }
}

async function loadReviewState(response) {
  try {
    const payload = JSON.parse(await fs.readFile(reviewStatePath, "utf8"));
    sendJson(response, 200, sanitizeReviewState(payload));
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 200, { evalResults: {}, rawResponses: {} });
      return;
    }
    sendJson(response, 500, { error: { message: "Saved review evidence could not be loaded." } });
  }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || host}`);
  const requestOrigin = String(request.headers.origin || "");
  if (requestOrigin === "null" || requestOrigin === `http://${host}:${port}`) {
    response.setHeader("access-control-allow-origin", requestOrigin);
    response.setHeader("vary", "origin");
    response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    response.setHeader("access-control-allow-headers", "content-type, x-api-key");
    response.setHeader("access-control-allow-private-network", "true");
  }
  if (request.method === "OPTIONS" && ["/api/anthropic/messages", "/api/review-state"].includes(url.pathname)) {
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }
  if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    await serveIndex(response);
    return;
  }
  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/anthropic/messages") {
    await proxyAnthropic(request, response);
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/review-state") {
    await saveReviewState(request, response);
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/review-state") {
    await loadReviewState(response);
    return;
  }
  sendJson(response, 404, { error: { message: "Not found." } });
});

server.listen(port, host, () => {
  console.log(`AI Collections Analyst is running at http://${host}:${port}`);
});
