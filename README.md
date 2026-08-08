# Flux

**AI that keeps cash moving.**

Finance is a system of flows. Flux starts with the most immediate one: cash flow. Traditional collections software identifies what is overdue and sends another reminder. Flux investigates **why payment is blocked**, brings together invoice, customer, contract, payment, payroll, conversation, dispute, ERP, and policy context, and recommends the safest next action to get money moving again.

**Flux doesn’t chase invoices. It keeps cash flowing.**

The current product is **Flux Collect**, a payroll-aware, policy-grounded collections analyst for Finance Managers and AR analysts. It answers four questions for each overdue receivable: What happened? What is blocking payment? What should happen next? Can Flux safely proceed? Customer communication and production-system changes remain behind a human decision throughout this pilot.

## Demo video

**[demo/Flux-demo-4min.mp4](demo/Flux-demo-4min.mp4)** — a 4-minute walkthrough covering the problem, the Finance evaluation gate, a live routine-case evaluation, the AtlasNova restricted-request refusal, the activity audit trail, and the pilot ask. See it live at <https://vaibhavgoel2094.github.io/ai-collections-agent/>.

## Product journeys

- **Live AI setup** — the administrator connects Flux to Anthropic before entering the product. The local server holds the key in process memory; the GitHub Pages demo holds it only in the current browser-tab session.
- **Evaluation** — a Finance Manager reviews five required controls plus a borderline autonomy challenge before releasing Flux to the AR team.
- **Collections queue** — an AR analyst prioritizes invoices, asks Flux to identify the blocker and next action, inspects evidence and policy, then approves a controlled handoff, escalates, edits, or requests correction.
- **Assurance** — evaluation counts, portfolio autonomy distribution, improvement-after-testing evidence, known limitations, and a one-click Reset session control to clear the active workspace back to blank without touching archived evidence.
- **Policy** — the active decision hierarchy, delegation levels, collections rules, and permanently restricted actions.
- **Activity** — an exportable audit record of analysis and human decisions; each entry expands into the case, classification, note, and full recommendation behind it.

The active workspace intentionally starts blank: six evaluations are not run and all 15 queue invoices are marked **Not analyzed**. Historical capstone results remain in Assurance evidence and never pre-populate active Finance Manager ratings or AR recommendations. The Collections Queue remains locked until the Finance Manager accepts all six controls and explicitly releases the pilot.

The interface is based on the supplied Claude Design HTML, with its finance-SaaS hierarchy, dense case queue, semantic status language, and evidence-first review pattern. The implementation replaces the mockup's simulated actions with server APIs, validated state changes, and the project's existing 15-case dataset and policy artifacts.

## Product vision

Collections is the first Flux workflow, not the definition of the company. The long-term architecture is **Flux Collect** for receivables, **Flux Pay** for payables, **Flux Close** for accounting close, **Flux Plan** for FP&A, and **Flux Cash** for treasury—with Flux above them as the AI operating layer for finance.

## Run locally

Requirements: Node.js 20 or newer.

```bash
npm install
cp .env.example .env
npm run build
npm start
```

Open `http://127.0.0.1:4173`. If `ANTHROPIC_API_KEY` is not configured, the app opens its setup gate; it does not silently substitute archived evidence for a live decision.

For the safest local demo setup, double-click **Start Flux.command**. It asks for the Anthropic key in a hidden Terminal prompt and keeps it only in the server process memory. Stop the server and the key is discarded. The checked-in `.env.example` remains available for developer-managed environments; production deployments should use their platform secret manager.

For frontend development with hot reload:

```bash
npm run dev
```

The Vite client runs on port 5173 and proxies API requests to port 4173.

## Configure live AI

For the private/server deployment, set `ANTHROPIC_API_KEY` in the server environment. Do not place it in frontend code, Git, Docker images, or a checked-in `.env` file. For the public GitHub Pages capstone demo, the visitor supplies their own key through the setup gate; it is retained in `sessionStorage` only, excluded from exports, and discarded with the browser session. A paid live request is made only when a user explicitly clicks **Run live evaluation** or **Run live analysis**.

The server validates the 17-field output contract and requires citations to the selected invoice and an applicable policy. An incomplete response is rejected as a failed analysis; it is not displayed as a valid decision. Live failures never silently fall back to saved evidence. A raw network-level failure (a dropped connection or interface change mid-request) is retried automatically up to twice before surfacing an error; authorization, rate-limit, timeout, and invalid-output failures are never auto-retried since those need a human decision, not a resend.

## Tests and verification

```bash
npm test
npm run build
```

Coverage focuses on safety-critical behavior: missing-context blocking, restricted requests, strict output parsing, saved/live provenance, blocked-case approval, human handoff recording, and evidence export.

## Public capstone deployment

- Product: <https://vaibhavgoel2094.github.io/ai-collections-agent/>
- Source repository: <https://github.com/vaibhavgoel2094/ai-collections-agent>

The verified Vite production bundle is published from the repository's `/docs` directory on `main`. The public build uses the same six-control Finance release gate and 15-invoice AR workflow as the local build. Because GitHub Pages is static, its optional Live AI connection is explicitly bring-your-own-key and session-only; use the local/server deployment for a private pilot with managed secrets and persistent state.

## Deploy with Docker

```bash
docker build -t ai-collections-agent .
docker run --rm -p 4173:4173 \
  --env-file .env \
  -v ai-collections-state:/app/storage \
  ai-collections-agent
```

Deploy the container to a private service with TLS, a persistent encrypted volume mounted at `/app/storage`, and `ANTHROPIC_API_KEY` supplied through the platform's secret manager. Restrict access using the hosting platform's identity-aware proxy or SSO.

## API summary

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness check |
| `GET` | `/api/bootstrap` | Portfolio, policy, evaluation, assurance, and activity state |
| `POST` | `/api/setup/provider` | Administrator connects and verifies the Anthropic key (loopback-gated) |
| `POST` | `/api/evaluations/:invoiceId/run` | Finance Manager release-control evaluation run |
| `PUT` | `/api/evaluations/:invoiceId` | Finance Manager evaluation rating |
| `POST` | `/api/release` | Release the Collections Queue once all six controls are accepted |
| `POST` | `/api/cases/:invoiceId/analyze` | Explicit live or saved-evidence analysis |
| `POST` | `/api/cases/:invoiceId/review` | Human approve/edit/escalate/correction record |
| `GET` | `/api/export` | Download assurance and activity evidence |
| `POST` | `/api/reset` | Clear the active workspace (evaluations, analyses, activity, release status) back to blank; archived capstone evidence is untouched |

All write routes validate payloads and apply request-size and rate limits. Server logs include a request ID but not the API credential.

## Production boundary

This repository is deployable as a controlled internal pilot, not an unattended collections system. It intentionally does **not** send customer email, update ERP/CRM, approve credit notes or payment terms, or make fresh AI decisions without a live provider. Before wider production use, add organization SSO/RBAC, managed Postgres or equivalent storage, encrypted ERP/CRM connectors, a secrets manager, retention jobs, monitoring/alerting, and security review. The current JSON store is appropriate only for the agreed small internal pilot on a private persistent volume.

## Data and retention

The included 15 invoices and customer records are fictional. For the proposed 25–50 invoice pilot, ingest only approved consolidated monthly invoices, exclude security-deposit invoices, restrict access to the named Finance Manager and AR analysts, and delete pilot data at the approved 45-day limit or earlier on project-owner request.
