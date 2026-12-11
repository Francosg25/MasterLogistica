export type Section = "home" | "masters" | "analytics" | "consolidate" | "provisions" | "invoices" | "reports" | "history";
export const INVOICE_CONCEPTS = [
  { value: "FREIGHT", label: "FREIGHT" },
  { value: "BROKER", label: "BROKER" },
  { value: "STORAGE", label: "STORAGE" },
  { value: "OTHER", label: "OTROS" },
];
export function conceptLabel(value: string): string {
  return INVOICE_CONCEPTS.find(concept => concept.value === value)?.label ?? value;
}
export interface Balance {
  shipment_id?: string;
  id: string;
  row_version: number;
  reference: string;
  supplier_name: string;
  owner_name: string;
  owner_id: string;
  operation_code: string;
  company_code: string;
  charge_code: string;
  line_no: number;
  month_accrued: string;
  provision_date?: string | null;
  period_month: string;
  currency: string;
  total_amount: string;
  opening_amount: string;
  new_amount: string;
  released_amount: string;
  adjustment_amount: string;
  closing_amount: string;
  status: string;
  current_status: string;
}
export interface CurrencyTotal {
  currency: string;
  opening_amount: string;
  new_amount: string;
  released_amount: string;
  adjustment_amount: string;
  closing_amount: string;
}
interface InvoiceAmounts {
  net_amount: string;
  applied_amount: string;
  pending_amount: string;
}
export interface InvoiceRow extends InvoiceAmounts {
  selection?: InvoiceAmounts & { line_ids: string[] };
  fx?: SettlementFx | null;
  fx_required?: boolean;
  amount_basis?: string;
  source_data?: { filename?: string; sheet?: string; row_numbers?: number[] };
  id: string;
  row_version: number;
  invoice_number: string;
  supplier_name: string;
  company_code: string;
  currency: string;
  issue_date: string;
  accounting_period: string;
  status: string;
  tax_amount: string;
  gross_amount: string;
  lines: {
    shipment_id?: string;
    id: string;
    reference: string | null;
    charge_code: string;
    net_amount: string;
    tax_amount: string;
    applied_amount: string;
    pending_amount: string;
    applications?: InvoiceApplication[];
  }[];
}
export interface SettlementFx { mxn_per_usd: string; rate_date: string; source: string; }
export interface InvoiceApplication {
  id: string;
  provision_id: string;
  provision_amount: string;
  provision_currency: string;
  invoice_amount: string;
  fx?: Partial<SettlementFx>;
}
export interface HistoryRow {
  id: string;
  reference: string | null;
  event_type: string;
  occurred_at: string;
  actor_name: string;
  actor_email: string;
  changes: { field: string; label?: string; before: unknown; after: unknown }[];
}
export interface Movement {
  provision_id?: string;
  occurred_at?: string;
  issue_date?: string;
  charge_code?: string;
  closing_amount?: string;
  provision_status?: string;
  provision_amount?: string;
  provision_currency?: string;
  fx?: Partial<SettlementFx>;
  id?: string;
  reference: string;
  invoice_number: string;
  supplier_name: string;
  currency: string;
  period_month: string;
  month_accrued?: string;
  amount: string;
  entry_type: string;
  actor_name?: string;
}
export interface Report {
  month: string;
  balances: Balance[];
  totals: CurrencyTotal[];
  movements: Movement[];
  pending_invoices: Movement[];
}
export const FINANCE_STATUS: Record<string, string> = {
  DRAFT: "Borrador",
  OPEN: "Viva",
  PARTIALLY_MATCHED: "Viva · parcial",
  CLOSED: "Liquidada",
  CANCELLED: "Cancelada",
  RECEIVED: "Recibida",
  UNDER_REVIEW: "Pendiente de aplicar",
  APPROVED: "Aplicada",
  REJECTED: "Rechazada",
};
export const EVENTS: Record<string, string> = {
  SHIPMENT_CREATED: "Creó un embarque",
  SHIPMENT_UPDATED: "Modificó el master",
  IDENTIFIER_ADDED: "Agregó un documento",
  USER_CREATED: "Creó un usuario",
  USER_UPDATED: "Modificó un usuario",
  SUPPLIER_CREATED: "Agregó un proveedor",
  SUPPLIER_UPDATED: "Modificó un proveedor",
  PERIOD_CREATED: "Abrió un periodo",
  PROVISION_CREATED: "Creó una provisión",
  PROVISION_DRAFT_CREATED: "Creó una provisión",
  PROVISION_DRAFT_UPDATED: "Editó una provisión",
  PROVISION_APPROVED: "Aprobó una provisión",
  INVOICE_REGISTERED: "Registró una factura",
  INVOICE_MATCHED: "Aplicó una factura",
  INVOICE_FX_UPDATED: "Registró el tipo de cambio de una factura",
  INVOICE_REVERSED: "Restituyó una provisión",
  INVOICE_CANCELLED: "Canceló una factura",
  INVOICE_PAYMENT_CONFIRMED: "Confirmó el pago al proveedor",
  MONTHLY_EXPENSE_RECORDED: "Registró el resultado mensual",
};
export const FIELDS: Record<string, string> = {
  cell_fills: "Color de relleno",
  amount_basis: "Base de conciliación",
  as_of: "Fecha de corte",
  paid_amount: "Pagado acumulado",
  evidence: "Comprobante",
  confirmed_subtotal: "Subtotal confirmado",
  result: "Resultado del mes",
  prior_provision: "Provisión del mes anterior",
  settlement_fx: "Tipo de cambio aplicado (MXN por USD)",
  provision_amount: "Descontado de la provisión",
  provision_currency: "Moneda de la provisión",
  source_file: "Archivo de origen",
  source_rows: "Filas de origen",
  status: "Estado",
  balance: "Saldo",
  amount: "Importe",
  currency: "Moneda",
  net_amount: "Importe neto",
  tax_amount: "Impuestos",
  total_amount: "Provisión total",
  extra_charges: "Cargos extra",
  month_accrued: "Mes de origen",
  automatic: "Aprobación automática",
  provision_date: "Fecha de provisión",
  accounting_period: "Periodo contable",
  period_month: "Mes del movimiento",
  invoice_number: "Factura",
  reference: "Referencia",
  reference_raw: "Referencia",
  reason: "Motivo",
  carrier_broker_id: "Transportista / agente del catálogo",
  carrier_broker_name: "Transportista / agente",
  shipping_line_id: "Naviera del catálogo",
  shipping_line_name: "Naviera",
  sender: "Remitente",
  origin: "Origen",
  consignee: "Destinatario",
  destination: "Destino",
  ship_date: "Fecha de embarque",
  eta: "ETA",
  delivery_date: "Fecha de entrega",
  comments: "Comentarios",
  kind: "Tipo de documento",
  raw_value: "Documento",
  charge_code: "Concepto",
  line_no: "Línea",
  damaged_material: "Material dañado",
  expedited_status: "Expedite",
  pfa_approval_code: "Código PFA",
  company_code: "Empresa",
  operation_code: "Operación",
  business_unit: "BU",
  department_code: "Departamento",
};

const paymentDigits = new Intl.NumberFormat("es-MX");

export function formatPaymentAmount(value: string | null): string {
  if (value === null) return "—";
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  return (value.startsWith("-") ? "−" : "") + paymentDigits.format(BigInt(whole)) + "."
    + fraction.replace(/0+$/, "").padEnd(2, "0");
}
