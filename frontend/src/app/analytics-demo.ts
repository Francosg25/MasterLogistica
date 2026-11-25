import type { AnalyticsOverview, AnalyticsQuery, Breakdown, MetricRow } from "./analytics.types";
import { UNASSIGNED } from "./analytics.types";
import { masterDemoShipments } from "./demo";
import { demoInvoices, demoReport } from "./finance-demo";

export function demoAnalytics(query: AnalyticsQuery): AnalyticsOverview {
  const from = query.from_month || "2026-05";
  const to = query.to_month || "2026-10";
  const groups: Record<Breakdown, Map<string, MetricRow>> = {
    business_unit: new Map(), operation: new Map(), concept: new Map(), supplier: new Map(), status: new Map(),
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
  const matches = (bu: string, operation: string, company: string) =>
    (!query.business_unit || bu === query.business_unit)
    && (!query.operation_code || operation === query.operation_code)
    && (!query.company || company === query.company);
  for (const shipment of masterDemoShipments) {
    const month = trend.get(shipment.ship_date?.slice(0, 7) ?? "");
    const bu = shipment.business_unit ?? UNASSIGNED;
    const operation = shipment.operation_code ?? UNASSIGNED;
    if (!month || shipment.status === "CANCELLED" || !matches(bu, operation, shipment.company_code)) continue;
    for (const row of [summary, month, group("business_unit", bu), group("operation", operation), group("status", shipment.status)]) row.operations++;
  }
  const referenceData = (reference: string | null) => {
    const shipment = masterDemoShipments.find(row => row.reference_raw === reference);
    const provision = demoReport.balances.find(row => row.reference === reference);
    // The report fixture encodes its BU in the reference when there is no master row.
    return {
      bu: shipment?.business_unit ?? reference?.split("-")[2] ?? UNASSIGNED,
      operation: shipment?.operation_code ?? provision?.operation_code ?? UNASSIGNED,
      company: shipment?.company_code ?? "MXG",
    };
  };
  for (const invoice of demoInvoices) {
    const month = trend.get(invoice.accounting_period?.slice(0, 7) ?? "");
    if (!month || invoice.currency !== query.currency) continue;
    const affected = new Set<MetricRow>();
    for (const line of invoice.lines) {
      const {bu, operation, company} = referenceData(line.reference);
      if (!matches(bu, operation, company)) continue;
      for (const row of [summary, month, group("business_unit", bu), group("operation", operation),
                        group("concept", line.charge_code ?? UNASSIGNED), group("supplier", invoice.supplier_name)]) {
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
    if (provision.currency !== query.currency || provision.month_accrued.slice(0, 7) > to || !matches(bu, operation, company)) continue;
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
      concept: [...groups.concept.values()], supplier: [...groups.supplier.values()], status: [...groups.status.values()]},
  };
}
