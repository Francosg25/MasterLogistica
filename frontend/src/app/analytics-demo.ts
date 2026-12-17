import type { AnalyticsOverview, AnalyticsQuery, Breakdown, MetricRow } from "./analytics.types";
import { UNASSIGNED, logisticsDirection } from "./analytics.types";
import type { ColumnSelections } from "./column-value-filter.component";
import { masterDemoShipments } from "./demo";
import { demoInvoices, demoReport } from "./finance-demo";
import { conceptLabel, InvoiceRow } from "./finance.types";
import { amountUnits } from "./finance-format";

const compact = (value?: string | null) => (value ?? "").replace(/\s+/g, "").toUpperCase();
const unitGroup = /(?<![A-Z0-9])(M[0-9]{2}(?:[-/,]M[0-9]{2})+)(?![A-Z0-9])/;
const unitTokens = /(?<![A-Z0-9])M[0-9]{2}(?![A-Z0-9])/g;
export function metricBusinessUnits(stored: string | null | undefined, ...references: (string | null | undefined)[]) {
  for (const value of [...references, stored]) {
    const group = compact(value).match(unitGroup);
    if (group) return [...new Set(group[1].match(unitTokens) ?? [])].sort();
  }
  if (stored && stored !== UNASSIGNED) return [stored];
  for (const reference of references) {
    const units = [...new Set(compact(reference).match(unitTokens) ?? [])];
    if (units.length === 1) return units;
  }
  return [UNASSIGNED];
}
function decimal(units: bigint): string {
  const value = units < 0n ? -units : units;
  return (units < 0n ? "-" : "") + (value / 10000n) + "." + String(value % 10000n).padStart(4, "0");
}
function split(amount: string, i: number, n: number): bigint {
  const units = amountUnits(amount), count = BigInt(n);
  return units / count + (BigInt(i) < units % count ? 1n : 0n);
}

function matchesMaster(query: Pick<AnalyticsQuery, "business_unit" | "operation_code" | "reference">, bu: string, operation: string, reference: string | null | undefined) {
  return (!query.business_unit.length || query.business_unit.includes(bu))
    && (!query.operation_code.length || query.operation_code.includes(operation))
    && (!query.reference || !!reference?.toLowerCase().includes(query.reference.toLowerCase()));
}

function referenceData(reference: string | null) {
  const shipment = masterDemoShipments.find(row => row.reference_raw === reference);
  const provision = demoReport.balances.find(row => row.reference === reference);
  // The report fixture encodes its BU in the reference when there is no master row.
  return {
    units: metricBusinessUnits(shipment?.business_unit, reference),
    operation: shipment?.operation_code ?? provision?.operation_code ?? UNASSIGNED,
    status: shipment?.status ?? UNASSIGNED,
    company: shipment?.company_code ?? "MXG",
  };
}

function demoInvoiceLines(invoice: InvoiceRow, query: Omit<AnalyticsQuery, "currency"> & { currency: string }) {
  const month = invoice.accounting_period.slice(0, 7);
  if (month < query.from_month || month > query.to_month || (query.currency && invoice.currency !== query.currency)
      || (query.company && invoice.company_code !== query.company)) return [];
  return invoice.lines.flatMap(line => {
    const { units, operation, status } = referenceData(line.reference);
    return units.map((bu, i) => {
      const keys: Record<Breakdown, string> = {
        business_unit: bu, operation, status, direction: logisticsDirection(operation), account: line.account_code ?? UNASSIGNED, reference: line.reference || UNASSIGNED,
        concept: line.charge_code ? conceptLabel(line.charge_code) : UNASSIGNED,
        supplier: invoice.supplier_name || UNASSIGNED,
      };
      return { line, keys, billed: split(line.net_amount, i, units.length), applied: split(line.applied_amount, i, units.length) };
    });
  }).filter(({ line, keys }) => matchesMaster(query, keys.business_unit, keys.operation, line.reference));
}

const lineColumns: Partial<Record<string, Breakdown>> = {
  reference: "reference", business_unit: "business_unit", operation_code: "operation",
  charge_code: "concept", supplier_name: "supplier", shipment_status: "status", direction: "direction", account_code: "account",
};

export function demoAnalyticsInvoices(applied: Record<string, string>, columns: ColumnSelections, valuesFor?: string) {
  const { from_month, to_month, currency, company_code, reference, status, charge_code, q } = applied;
  const query = {
    from_month: from_month.slice(0, 7), to_month: to_month.slice(0, 7),
    currency, company: company_code, reference, business_unit: [], operation_code: [],
  };
  const term = (q ?? "").toLowerCase();
  const filters = Object.entries(columns).filter(([key, values]) => key !== valuesFor && values?.length);
  const lineFilters = filters.filter(([key]) => lineColumns[key]);
  const invoiceFilters = filters.filter(([key]) => !lineColumns[key]);
  const optionDimension = valuesFor ? lineColumns[valuesFor] : undefined;
  const values = new Set<string>();
  const rows: InvoiceRow[] = [];
  for (const invoice of demoInvoices) {
    if (status && invoice.status !== status) continue;
    const invoiceMatches = [invoice.invoice_number, invoice.supplier_name].some(text => text.toLowerCase().includes(term));
    const matches = demoInvoiceLines(invoice, query).filter(({ line, keys }) =>
      (!charge_code || line.charge_code === charge_code) && (invoiceMatches || line.reference?.toLowerCase().includes(term))
      && lineFilters.every(([key, selected]) => selected?.includes(keys[lineColumns[key]!])),
    );
    if (!matches.length) continue;
    const net = matches.reduce((sum, { billed }) => sum + billed, 0n);
    const applied = matches.reduce((sum, row) => sum + row.applied, 0n);
    const selection = {
      net_amount: decimal(net), applied_amount: decimal(applied), pending_amount: decimal(net > applied ? net - applied : 0n),
      line_ids: [...new Set(matches.map(({ line }) => line.id))],
    };
    const value = (key: string) => String(key in selection ? selection[key as keyof typeof selection] : invoice[key as keyof InvoiceRow] ?? "");
    if (!invoiceFilters.every(([key, selected]) => selected?.includes(value(key)))) continue;
    if (optionDimension) {
      for (const { keys } of matches) values.add(keys[optionDimension]);
    } else if (valuesFor) values.add(value(valuesFor));
    rows.push({ ...invoice, selection });
  }
  return { rows, values: [...values] };
}

export function demoAnalytics(query: AnalyticsQuery): AnalyticsOverview {
  const from = query.from_month || "2026-01";
  const to = query.to_month || "2026-10";
  const groups: Record<Breakdown, Map<string, MetricRow>> = {
    business_unit: new Map(), operation: new Map(), reference: new Map(), concept: new Map(), supplier: new Map(), status: new Map(), direction: new Map(), account: new Map(),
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
    const units = metricBusinessUnits(shipment.business_unit, shipment.reference_raw);
    const operation = shipment.operation_code ?? UNASSIGNED;
    if (!month || shipment.status === "CANCELLED" || (query.company && shipment.company_code !== query.company)) continue;
    const selectedUnits = units.filter(bu => matchesMaster(query, bu, operation, shipment.reference_raw));
    if (!selectedUnits.length) continue;
    const affected = [summary, month, ...selectedUnits.map(bu => group("business_unit", bu)), group("operation", operation), group("status", shipment.status), group("direction", logisticsDirection(operation))];
    if (query.reference && shipment.reference_raw) affected.push(group("reference", shipment.reference_raw));
    for (const row of affected) row.operations++;
  }
  for (const invoice of demoInvoices) {
    const month = trend.get(invoice.accounting_period.slice(0, 7));
    if (!month) continue;
    const affected = new Set<MetricRow>();
    for (const { billed, applied, keys } of demoInvoiceLines(invoice, { ...query, from_month: from, to_month: to })) {
      for (const row of [summary, month, ...Object.entries(keys).map(([kind, key]) => group(kind as Breakdown, key))]) {
        const bill = row.billing!;
        bill.billed = decimal(amountUnits(bill.billed) + billed);
        bill.applied = decimal(amountUnits(bill.applied) + applied);
        affected.add(row);
      }
    }
    for (const row of affected) row.billing!.invoices++;
  }
  let balance = 0n, live = 0, partial = 0, settled = 0;
  for (const provision of demoReport.balances) {
    const {units, operation, company} = referenceData(provision.reference);
    if (provision.currency !== query.currency || provision.month_accrued.slice(0, 7) > to
        || (query.company && company !== query.company)) continue;
    const selected = units.map((bu, i) => ({ bu, i })).filter(({ bu }) => matchesMaster(query, bu, operation, provision.reference));
    if (!selected.length) continue;
    const amount = to >= "2026-10" ? provision.closing_amount : provision.total_amount;
    const remaining = amountUnits(amount);
    for (const { i } of selected) balance += split(amount, i, units.length);
    if (remaining > 0n) {
      live++;
      if (remaining < amountUnits(provision.total_amount)) partial++;
    } else settled++;
  }
  return {
    from_month: from + "-01", to_month: to + "-01", currency: query.currency,
    operations_scope: "all", provisions_scope: "all", summary, trend: [...trend.values()],
    provisions: {balance: decimal(balance), live, partial, settled},
    breakdowns: {business_unit: [...groups.business_unit.values()], operation: [...groups.operation.values()],
      reference: [...groups.reference.values()], concept: [...groups.concept.values()],
      supplier: [...groups.supplier.values()], status: [...groups.status.values()], direction: [...groups.direction.values()], account: [...groups.account.values()]},
  };
}
