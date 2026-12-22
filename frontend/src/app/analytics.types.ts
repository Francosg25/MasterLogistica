export type Currency = "USD" | "MXN";
export type Breakdown = "business_unit" | "operation" | "reference" | "concept" | "supplier" | "status" | "direction" | "account";
export const UNASSIGNED = "__unassigned__";
export const DIRECTION_LABELS: Record<string, string> = {
  INBOUND: "INBOUND (IMPO)", OUTBOUND: "OUTBOUND (EXPO)", [UNASSIGNED]: "Sin clasificación",
};
export function logisticsDirection(operation: string): string {
  const code = operation.toUpperCase().replace(/\s+/g, "");
  if (["AI", "SI", "LI", "PI", "VI", "AIRIMPO", "SEAIMPO", "LANDIMPO"].includes(code)) return "INBOUND";
  if (["AE", "SE", "LE", "PE", "VE", "AIREXPO", "SEAEXPO", "LANDEXPO"].includes(code)) return "OUTBOUND";
  return UNASSIGNED;
}

export interface Billing {
  billed: string;
  applied: string;
  invoices: number;
}
export interface MetricRow {
  key: string;
  operations: number;
  billing: Billing | null;
}
export interface AnalyticsQuery {
  from_month: string;
  to_month: string;
  business_unit: string[];
  operation_code: string[];
  company: string;
  currency: Currency;
  reference: string;
}
export function validAnalyticsPeriod(from: string, to: string): boolean {
  const index = (month: string) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return NaN;
    return Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));
  };
  const span = index(to) - index(from);
  return span >= 0 && span < 12 && from >= "1900-01" && to <= "9998-12";
}
export function analyticsParams(query: AnalyticsQuery): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else if (value) {
      params.set(key, key.endsWith("_month") ? value + "-01" : value);
    }
  }
  return params;
}
export interface InvoiceSelection {
  query: AnalyticsQuery;
  category?: { dimension: Breakdown; key: string };
  returnTo?: "suppliers" | "home";
}
export interface AnalyticsOverview {
  from_month: string;
  to_month: string;
  currency: Currency;
  operations_scope: "all" | "own";
  provisions_scope: "all" | "own";
  summary: MetricRow;
  provisions: { balance: string; live: number; partial: number; settled: number };
  trend: MetricRow[];
  breakdowns: Record<Breakdown, MetricRow[]>;
}
