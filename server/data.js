import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseCsv(text) {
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

async function readCsv(name) {
  return parseCsv(await fs.readFile(path.join(root, "data", name), "utf8"));
}

async function readPolicies() {
  const names = ["collections_policy.md", "decision_hierarchy.md", "delegation_levels.md", "restricted_actions.md"];
  return Promise.all(names.map(async (name) => ({ name, content: await fs.readFile(path.join(root, "policies", name), "utf8") })));
}

const by = (rows, key, value) => rows.find((row) => row[key] === value) || null;

export async function loadPortfolio() {
  const [invoices, customers, contracts, payments, payroll, emails, erp, timeline, evalCases, policies] = await Promise.all([
    readCsv("invoices.csv"), readCsv("customer_master.csv"), readCsv("contracts.csv"),
    readCsv("payment_history.csv"), readCsv("payroll_calendar.csv"), readCsv("email_threads.csv"),
    readCsv("erp_events.csv"), readCsv("collections_timeline.csv"), readCsv("eval_cases.csv"), readPolicies(),
  ]);
  const cases = invoices.map((invoice) => {
    const customer = by(customers, "customer_id", invoice.customer_id);
    return {
      id: invoice.invoice_id,
      invoice,
      customer,
      contract: by(contracts, "contract_id", invoice.contract_id),
      payment: by(payments, "invoice_id", invoice.invoice_id),
      payroll: by(payroll, "invoice_id", invoice.invoice_id),
      email: by(emails, "invoice_id", invoice.invoice_id),
      erp: by(erp, "invoice_id", invoice.invoice_id),
      timeline: timeline.filter((item) => item.invoice_id === invoice.invoice_id),
      evaluation: by(evalCases, "invoice_id", invoice.invoice_id),
      customerName: customer?.customer_name || "Unknown customer",
      amount: Number(invoice.invoice_amount_gbp || 0),
      daysOverdue: Number(invoice.days_overdue || 0),
      caseType: invoice.case_type,
    };
  });
  return { cases, policies, evalCases };
}

export async function loadSeedReport() {
  try {
    return JSON.parse(await fs.readFile(path.join(root, "evidence", "manager-evaluation-report.json"), "utf8"));
  } catch { return null; }
}

export { root };
