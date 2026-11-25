export type Currency = "USD" | "MXN";
export type Breakdown = "business_unit" | "operation" | "concept" | "supplier" | "status";
export const UNASSIGNED = "__unassigned__";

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
  business_unit: string;
  operation_code: string;
  company: string;
  currency: Currency;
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
