import type { AnalyticsOverview, AnalyticsQuery, Breakdown, InvoiceSelection, MetricRow } from "./analytics.types";
import { UNASSIGNED } from "./analytics.types";
import { masterDemoShipments } from "./demo";
import { demoInvoices, demoReport } from "./finance-demo";
import { conceptLabel, InvoiceRow } from "./finance.types";

function matchesMaster(query: AnalyticsQuery, bu: string, operation: string, reference: string | null | undefined) {
  return (!query.business_unit.length || query.business_unit.includes(bu))
    && (!query.operation_code.length || query.operation_code.includes(operation))
    && (!query.reference || !!reference?.toLowerCase().includes(query.reference.toLowerCase()));
}

function referenceData(reference: string | null) {
  const shipment = masterDemoShipments.find(row => row.reference_raw === reference);
  const provision = demoReport.balances.find(row => row.reference === reference);
  // The report fixture encodes its BU in the reference when there is no master row.
  return {
    bu: shipment?.business_unit ?? reference?.split("-")[2] ?? UNASSIGNED,
    operation: shipment?.operation_code ?? provision?.operation_code ?? UNASSIGNED,
    status: shipment?.status ?? UNASSIGNED,
    company: shipment?.company_code ?? "MXG",
  };
}

function demoInvoiceLines(invoice: InvoiceRow, query: AnalyticsQuery) {
  const month = invoice.accounting_period.slice(0, 7);
  if (month < query.from_month || month > query.to_month || invoice.currency !== query.currency
      || (query.company && invoice.company_code !== query.company)) return [];
  return invoice.lines.map(line => {
    const { bu, operation, status } = referenceData(line.reference);
    const keys: Record<Breakdown, string> = {
      business_unit: bu, operation, status, reference: line.reference || UNASSIGNED,
      concept: line.charge_code ? conceptLabel(line.charge_code) : UNASSIGNED,
      supplier: invoice.supplier_name || UNASSIGNED,
    };
    return { line, keys };
  }).filter(({ line, keys }) => matchesMaster(query, keys.business_unit, keys.operation, line.reference));
}

export function demoAnalyticsInvoices({ query, category }: InvoiceSelection): InvoiceRow[] {
  return demoInvoices.flatMap(invoice => {
    const matches = demoInvoiceLines(invoice, query).filter(({ keys }) => !category || keys[category.dimension] === category.key);
    if (!matches.length) return [];
    const net = matches.reduce((sum, { line }) => sum + Number(line.net_amount), 0);
    const applied = matches.reduce((sum, { line }) => sum + Number(line.applied_amount), 0);
    return [{ ...invoice, selection: {
      net_amount: String(net), applied_amount: String(applied), pending_amount: String(Math.max(0, net - applied)),
      line_ids: matches.map(({ line }) => line.id),
    } }];
  });
}

export function demoAnalytics(query: AnalyticsQuery): AnalyticsOverview {
  const from = query.from_month || "2026-01";
  const to = query.to_month || "2026-10";
  const groups: Record<Breakdown, Map<string, MetricRow>> = {
    business_unit: new Map(), operation: new Map(), reference: new Map(), concept: new Map(), supplier: new Map(), status: new Map(),
  };
  const empty = (key = ""): MetricRow => ({key, operations: 0, billing: {billed: "0", applied: "0", invoices: 0}});
  const summary = empty();
  const trend = new Map<string, MetricRow>();
  for (const current = new Date(from + "-01T00:00:00Z"); current.toISOString().slice(0, 7) <= to; current.setUTCMonth(current.getUTCMonth() + 1)) {
    const key = current.toISOString().slice(0, 7);
    trend.set(key, empty(key));
  }
  const group = (kind: Breakdown, key: string) => {
    let row = groups[kind].get(key);
    if (!row) { row = empty(key); groups[kind].set(key, row); }
    return row;
  };
  for (const shipment of masterDemoShipments) {
    const month = trend.get(shipment.ship_date?.slice(0, 7) ?? "");
    const bu = shipment.business_unit ?? UNASSIGNED;
    const operation = shipment.operation_code ?? UNASSIGNED;
    if (!month || shipment.status === "CANCELLED" || (query.company && shipment.company_code !== query.company)
        || !matchesMaster(query, bu, operation, shipment.reference_raw)) continue;
    const affected = [summary, month, group("business_unit", bu), group("operation", operation), group("status", shipment.status)];
    if (query.reference && shipment.reference_raw) affected.push(group("reference", shipment.reference_raw));
    for (const row of affected) row.operations++;
  }
  for (const invoice of demoInvoices) {
    const month = trend.get(invoice.accounting_period.slice(0, 7));
    if (!month) continue;
    const affected = new Set<MetricRow>();
    for (const { line, keys } of demoInvoiceLines(invoice, { ...query, from_month: from, to_month: to })) {
      for (const row of [summary, month, ...Object.entries(keys).map(([kind, key]) => group(kind as Breakdown, key))]) {
        const bill = row.billing!;
        bill.billed = String(Number(bill.billed) + Number(line.net_amount));
        bill.applied = String(Number(bill.applied) + Number(line.applied_amount));
        affected.add(row);
      }
    }
    for (const row of affected) row.billing!.invoices++;
  }
  let balance = 0, live = 0, partial = 0, settled = 0;
  for (const provision of demoReport.balances) {
    const {bu, operation, company} = referenceData(provision.reference);
    if (provision.currency !== query.currency || provision.month_accrued.slice(0, 7) > to
        || (query.company && company !== query.company) || !matchesMaster(query, bu, operation, provision.reference)) continue;
    const remaining = Number(to >= "2026-10" ? provision.closing_amount : provision.total_amount);
    balance += remaining;
    if (remaining > 0) {
      live++;
      if (remaining < Number(provision.total_amount)) partial++;
    } else settled++;
  }
  return {
    from_month: from + "-01", to_month: to + "-01", currency: query.currency,
    operations_scope: "all", provisions_scope: "all", summary, trend: [...trend.values()],
    provisions: {balance: String(balance), live, partial, settled},
    breakdowns: {business_unit: [...groups.business_unit.values()], operation: [...groups.operation.values()],
      reference: [...groups.reference.values()], concept: [...groups.concept.values()],
      supplier: [...groups.supplier.values()], status: [...groups.status.values()]},
  };
}
