import { Balance, InvoiceRow, Report } from "./finance.types";

export type QueueKey = "pending" | "unapplied" | "partial" | "unlinked" | "unprovisioned" | "repeated" | "account" | "aged" | "live";
export type ControlCurrency = "USD" | "MXN";
export interface ControlQueue { count: number; amount: string }
export interface ControlOwner {
  owner_id: string | null; owner_name: string; currency: ControlCurrency;
  live: number; aged: number; pending: number; balance: string;
}
export interface ControlRank { key: string; amount: string }
export interface ControlGroup {
  currency: ControlCurrency; provisioned: string; balance: string; invoiced: string; applied: string;
  invoice_count: number; pending_invoices: number;
  queues: Partial<Record<QueueKey, ControlQueue>>;
  accounts: ControlRank[]; business_units: ControlRank[]; owners: ControlOwner[];
}
export interface ControlSummary {
  month: string; age_cutoff: string; period_status: string | null;
  can_read_invoices: boolean; currencies: ControlGroup[];
}
export interface ControlItem {
  id: string; kind: "invoice" | "provision"; shipment_id?: string | null;
  reference?: string | null; owner_id: string | null; owner_name: string;
  supplier_name: string; concept: string; currency: ControlCurrency; amount: string;
  month: string; date: string; invoice_id?: string; invoice_number?: string;
  line_no?: number; account_code?: string | null; billed?: string; applied?: string;
  age_days?: number; approximate_date?: boolean;
}
export interface ControlPage { items: ControlItem[]; total: number; limit: number; offset: number }
export interface FinanceSearch {
  section: "invoices" | "provisions"; query: string; month?: string;
  currency?: ControlCurrency;
}

export const queueDefinitions: {key: QueueKey; label: string; description: string; unit: string}[] = [
  {key:"unapplied",label:"Sin aplicar",description:"Líneas de factura con todo su importe pendiente al corte.",unit:"líneas"},
  {key:"partial",label:"Aplicadas parcialmente",description:"Líneas con una parte aplicada y un saldo pendiente al corte.",unit:"líneas"},
  {key:"unlinked",label:"Sin referencia vinculada",description:"Líneas pendientes que aún no están asociadas a un registro del master.",unit:"líneas"},
  {key:"unprovisioned",label:"Sin provisión compatible",description:"Líneas pendientes sin provisión registrada para la misma referencia, proveedor y concepto al periodo.",unit:"líneas"},
  {key:"aged",label:"Provisiones de más de 60 días",description:"Provisiones vivas con saldo desde su fecha de origen. Si falta el día exacto, se utiliza el primer día del mes de origen.",unit:"provisiones"},
  {key:"repeated",label:"Posibles cargos repetidos",description:"Líneas del mes con la misma factura, referencia vinculada, concepto e importe. Requieren revisión manual.",unit:"líneas"},
  {key:"account",label:"Sin número de cuenta",description:"Líneas facturadas en el mes que carecen de cuenta contable registrada.",unit:"líneas"},
  {key:"pending",label:"Pendientes de aplicar",description:"Todas las líneas con saldo pendiente hasta el mes seleccionado, incluidos meses anteriores.",unit:"líneas"},
  {key:"live",label:"Provisiones con saldo",description:"Provisiones vivas al corte del periodo, incluidos meses anteriores.",unit:"provisiones"},
];

export function controlQueue(key: QueueKey) { return queueDefinitions.find(q => q.key === key)!; }

// The practice environment is deliberately independent of the live API.
export function demoControl(report: Report, invoices: InvoiceRow[]): {summary: ControlSummary; queues: Partial<Record<QueueKey, ControlItem[]>>} {
  const queues: Partial<Record<QueueKey, ControlItem[]>> = {aged: [], live: []};
  const month = report.month, cutoff = month.slice(0,7) + "-31";
  const group = (currency: ControlCurrency): ControlGroup => {
    const t = report.totals.find(row => row.currency === currency);
    const selected = invoices.filter(row => row.currency === currency);
    const accounts = new Map<string, number>();
    const units = new Map<string, number>();
    const owners = new Map<string, ControlOwner>();
    for (const inv of selected) for (const line of inv.lines) {
      const account = line.account_code || "__unassigned__";
      const unit = line.reference?.match(/M\d{2}(?=-|\.|$)/)?.[0] || "__unassigned__";
      accounts.set(account,(accounts.get(account) || 0) + Number(line.net_amount));
      units.set(unit,(units.get(unit) || 0) + Number(line.net_amount));
    }
    const rank = (m:Map<string,number>) => [...m.entries()].sort((a,b)=>b[1]-a[1]).map(([key,amount])=>({key,amount:String(amount)}));
    for (const b of report.balances.filter(b => b.currency === currency && ["OPEN","PARTIALLY_MATCHED"].includes(b.status))) {
      const date = b.provision_date || b.month_accrued;
      const age = Math.floor((Date.parse(cutoff)-Date.parse(date))/86400000);
      const item:ControlItem = {id:b.id,kind:"provision",reference:b.reference,owner_id:b.owner_id,
        owner_name:b.owner_name,supplier_name:b.supplier_name,concept:b.charge_code,currency,
        amount:b.closing_amount,month:b.month_accrued,date,age_days:age,approximate_date:!b.provision_date};
      queues.live!.push(item);
      if (age>60) queues.aged!.push(item);
      const owner=owners.get(b.owner_id) || {owner_id:b.owner_id, owner_name:b.owner_name,currency,live:0,aged:0,pending:0,balance:"0"};
      owner.live++; if(age>60) owner.aged++;
      owner.balance=String(Number(owner.balance)+Number(b.closing_amount));owners.set(b.owner_id,owner);
    }
    const qs: ControlGroup["queues"] = {};
    for (const q of queueDefinitions) {
      const rows = (queues[q.key] || []).filter(r=>r.currency===currency);
      qs[q.key]={count:rows.length,amount:String(rows.reduce((s,r)=>s+Number(r.amount),0))};
    }
    return {currency,provisioned:t?.new_amount || "0",balance:t?.closing_amount || "0",
      invoiced:String(selected.reduce((n,r)=>n+Number(r.net_amount),0)),
      applied:String(selected.reduce((n,r)=>n+Number(r.applied_amount),0)),
      invoice_count:selected.length,pending_invoices:0,queues:qs,accounts:rank(accounts),
      business_units:rank(units),owners:[...owners.values()]};
  };
  return {summary:{month,age_cutoff:cutoff,period_status:"OPEN",can_read_invoices:true,currencies:[group("USD"),group("MXN")]},queues};
}
