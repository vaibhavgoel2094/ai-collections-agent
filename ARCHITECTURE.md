# Flux architecture and migration map

Flux is the AI operating layer for finance. This repository implements its first workflow, **Flux Collect**: investigate what is blocking an overdue receivable, determine the safest policy-compliant next action, and preserve human authority over every customer-facing or production-system action during the pilot.

## Design foundation

The Claude Design HTML established the visual model: restrained Inter typography, IBM Plex Mono evidence labels, a white-and-slate finance palette, blue primary actions, semantic green/amber/red states, compact metrics, and a two-pane queue-to-case workflow. The rebuilt React interface uses that system consistently across loading, empty, error, blocked, saved-evidence, live-analysis, and reviewed states.

## Runtime

```text
Browser (React/Vite)
  ├─ Live AI setup gate
  ├─ Evaluation workspace
  ├─ Collections queue + case review
  └─ Assurance / Policy / Activity
             │ same-origin JSON API
Express server
  ├─ request validation + rate limits + security headers
  ├─ case-context assembly from nine CSV sources
  ├─ policy prompt from four policy artifacts
  ├─ live Anthropic adapter (server credential only)
  ├─ strict output and citation validation
  ├─ deterministic safety classification
  └─ JSON pilot repository + evidence export
```

The same compiled client also supports the public capstone deployment on GitHub Pages. In that static mode, synthetic data and policies are bundled read-only, workspace evidence is kept in browser-local storage, and the visitor's Anthropic key is held in browser `sessionStorage` only for direct bring-your-own-key requests. The key is never included in workspace state or exports. This public mode is for evaluation and demonstration; the Express topology remains the recommended private-pilot architecture.

## Preserved product behavior

- 15 synthetic invoices and the full nine-file evidence set.
- Five core evaluations, borderline autonomy test, and ten-invoice portfolio evidence.
- Payroll-first decision hierarchy, delegated authority, restricted actions, and missing-data isolation.
- Visible saved-vs-live provenance and no silent fallback.
- Human approval before customer communication or external write.
- Approval, edit, escalation, correction, activity, and export.
- Improvement-after-testing evidence and named limitations.

## Intentional changes

- Private-pilot provider keys moved to server environment/process memory; the public static demo uses an explicitly labeled session-only bring-your-own-key path.
- Manager and AR workflows are primary; technical assurance is supporting navigation.
- Failed or incomplete model output is an explicit non-decision.
- GitHub Pages is retained for the public capstone demo without a shared secret; a same-origin application server is provided for private deployment with managed credentials and persistent state.
- Local runtime setup accepts a key only over loopback, verifies it with Anthropic's Models API, and retains it only in server process memory. Production disables runtime setup unless explicitly enabled and uses the hosting platform's secret manager.
