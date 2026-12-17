import { conceptLabel } from "./finance.types";
import { Component, Input, Output, EventEmitter, inject, signal, computed } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { downloadReviewCsv, importSearchKey, readWorkbookBase64 } from "./excel-import-review";
import { IconComponent } from "./icon.component";
import { Supplier } from "./types";

interface ReferenceMatch { status: string; shipment_id?: string; reference?: string; company?: string; owner_name?: string; }
interface ImportRow { row: number; reference: string; charge_code: string; account_code?: string | null; usd_amount: string | null; issue_date: string | null; source_period?: string | null; reference_match?: ReferenceMatch; allocation_index?: number; allocation_count?: number; }
interface ImportGroup {
  key: string; invoice_number: string; supplier_name: string; source_supplier: string;
  source_company: string; company: string; status: string; usd_amount: string; issues: string[];
  source_periods?: string[]; supplier_action?: string; account_update_count?: number; account_recovery_status?: "READY" | "COMPLETE" | "REVIEW" | null;
  rows: ImportRow[];
}
interface Preview {
  sheet: string; row_count: number; invoice_count: number; counts: Record<string, number>;
  companies: string[]; suppliers: string[]; groups: ImportGroup[];
  reference_counts?: Record<string, number>;
  account_summary?: { distinct_accounts: number; assigned_rows: number; unassigned_rows: number; recoverable_invoices: number; recoverable_lines: number; review_invoices: number; complete_invoices: number };
  available_periods?: { period_month: string; row_count: number; invoice_count: number }[];
}

function invoiceReviewLines(group: ImportGroup): { row: ImportRow; reason: string }[] {
  const invoiceIssues: string[] = [];
  const rowIssues = new Map(group.rows.map(row => [row.row, [] as string[]]));
  // The preview prefixes line-specific issues with the source row number.
  for (const issue of group.issues) {
    const prefix = /^Fila (\d+):\s*/.exec(issue);
    const issues = prefix && rowIssues.get(Number(prefix[1]));
    if (prefix && issues) issues.push(issue.slice(prefix[0].length));
    else invoiceIssues.push(issue);
  }
  if (!group.issues.length) invoiceIssues.push("Revisa los datos de esta factura.");

  return group.rows.flatMap(row => {
    const reasons = [...(rowIssues.get(row.row) ?? []), ...invoiceIssues];
    return reasons.length ? [{ row, reason: reasons.join(" | ") }] : [];
  });
}

@Component({
  selector: "invoice-import", standalone: true, imports: [FormsModule, IconComponent],
  templateUrl: "./invoice-import.component.html",
})
export class InvoiceImportComponent {
  readonly conceptLabel = conceptLabel;
  @Input() suppliers: Supplier[] = [];
  @Input() companies: string[] = [];
  @Input() month = "";
  @Output() imported = new EventEmitter<string>();
  @Output() closed = new EventEmitter<void>();
  @Output() working = new EventEmitter<boolean>();
  private api = inject(ApiService);
  preview = signal<Preview | null>(null);
  stale = signal(false);
  busy = signal(false);
  error = signal("");
  notice = signal("");
  completed = signal(0);
  showAdjustments = signal(false);
  filename = "";
  private content = "";
  companyMap: Record<string, string> = {};
  supplierMap: Record<string, string> = {};
  filter = signal("FOUND");
  search = signal("");
  offset = signal(0);
  labels: Record<string, string> = { FOUND: "Coincidencias", REVIEW: "Por revisar", DUPLICATE: "Ya registradas", UNMATCHED: "Sin referencia", READY: "Lista", OUTSIDE: "Otro mes" };
  groupFound(group: ImportGroup): boolean { return group.status === "READY" || group.rows.some(row => this.referenceFound(row)); }
  found = computed(() => this.preview()?.groups.filter(group => this.groupFound(group)) ?? []);
  ready = computed(() => this.preview()?.groups.filter(group => group.status === "READY").sort((a, b) => (a.source_periods?.[0] ?? "").localeCompare(b.source_periods?.[0] ?? "") || a.key.localeCompare(b.key)) ?? []);
  accountsReady = computed(() => this.preview()?.groups.filter(group => !!group.account_update_count) ?? []);
  accountLinesReady = computed(() => this.accountsReady().reduce((sum, group) => sum + (group.account_update_count ?? 0), 0));
  pendingInvoices = computed(() => this.preview()?.groups.filter(group => group.status === "REVIEW") ?? []);
  matchesFilter(group: ImportGroup, filter: string): boolean {
    if (filter === "FOUND") return this.groupFound(group) && group.status !== "DUPLICATE";
    if (filter === "UNMATCHED") return !this.groupFound(group) && group.status !== "DUPLICATE";
    return group.status === filter && (filter !== "REVIEW" || this.groupFound(group));
  }
  filtered = computed(() => {
    const query = importSearchKey(this.search());
    const filter = this.filter();
    return this.preview()?.groups.filter(group => {
      if (!this.matchesFilter(group, filter)) return false;
      return !query || importSearchKey(group.invoice_number).includes(query) || group.rows.some(row =>
        String(row.row) === query || importSearchKey(row.reference).includes(query) ||
        importSearchKey(row.reference_match?.reference ?? "").includes(query),
      );
    }) ?? [];
  });
  visible = computed(() => this.filtered().slice(this.offset(), this.offset() + 20));
  statuses = ["FOUND", "REVIEW", "DUPLICATE", "UNMATCHED"];
  referenceFound(row: ImportRow): boolean { return ["MATCHED", "OTHER_COMPANY"].includes(row.reference_match?.status ?? ""); }
  count(status: string): number { return this.preview()?.groups.filter(group => this.matchesFilter(group, status)).length ?? 0; }
  async mapSupplier(group: ImportGroup, value: string) { this.supplierMap[group.source_supplier] = value; this.invalidate(); await this.analyze(); }
  async mapCompany(group: ImportGroup, value: string) { this.companyMap[group.source_company] = value; this.invalidate(); await this.analyze(); }
  showMappings(group: ImportGroup): boolean {
    if (group.status === "DUPLICATE" || !this.groupFound(group)) return false;
    if (this.showAdjustments()) return true;
    return group.status === "REVIEW" && (
      group.supplier_action === "REVIEW" || !this.companies.includes(group.company) ||
      group.rows.some(row => row.reference_match?.status === "OTHER_COMPANY")
    );
  }
  matchLabel(row: ImportRow): string {
    const match = row.reference_match;
    if (match?.status === "MATCHED") {
      const master = match.owner_name ? `Master de ${match.owner_name}` : "Encontrada en los masters";
      return match.company ? `${master} · ${match.company}` : master;
    }
    if (match?.status === "OTHER_COMPANY") {
      return match.company ? `Registrada en otra empresa (${match.company})` : "Registrada en otra empresa";
    }
    if (match?.status === "AMBIGUOUS") return "Varias coincidencias";
    return "Sin coincidencia en los masters";
  }
  downloadPending(): void {
    const sheet = this.preview()?.sheet;
    const pending = this.pendingInvoices();
    if (!sheet || !pending.length || this.stale() || this.busy()) return;

    const lines = pending.flatMap(group => invoiceReviewLines(group).map(line => ({ ...line, group })));
    lines.sort((a, b) => a.row.row - b.row.row);
    downloadReviewCsv("pendientes-facturas.csv", [
      ["Archivo", "Hoja", "Fila en Excel", "Referencia", "Folio", "Proveedor", "Motivo"],
      ...lines.map(({ row, reason, group }) => [
        this.filename, sheet, row.row, row.reference, group.invoice_number, group.supplier_name, reason,
      ]),
    ]);
  }
  monthLabel(value: string): string {
    return new Intl.DateTimeFormat("es-MX", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(value.slice(0, 7) + "-01T00:00:00Z"));
  }
  pending = false;
  fxRate = "";
  fxDate = "";
  dirty() { return this.pending; }
  setBusy(value: boolean) { this.busy.set(value); this.working.emit(value); }
  payload(selected: string[] = []) {
    return { filename: this.filename, content_base64: this.content, period_month: this.month + "-01", use_source_period: true, create_suppliers: true, company_map: Object.fromEntries(Object.entries(this.companyMap).filter(([, value]) => value)), supplier_map: Object.fromEntries(Object.entries(this.supplierMap).filter(([, value]) => value)), selected, ...(this.fxRate.trim() ? { fx: { mxn_per_usd: this.fxRate.trim(), rate_date: this.fxDate, source: "Captura manual del lote Excel" } } : {}) };
  }
  async choose(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || this.busy()) return;
    input.value = "";
    this.error.set(""); this.preview.set(null); this.notice.set("");
    this.completed.set(0); this.showAdjustments.set(false);
    this.content = ""; this.filename = ""; this.pending = false;
    this.search.set("");
    this.fxRate = ""; this.fxDate = "";
    if (!/\.xlsx$/i.test(file.name) || file.size > 10 * 1024 * 1024) {
      this.error.set("Selecciona un .xlsx de hasta 10 MB."); return;
    }
    this.setBusy(true);
    try {
      this.content = await readWorkbookBase64(file);
      this.filename = file.name; this.pending = true;
      this.companyMap = {}; this.supplierMap = {};
    } catch (e) { this.error.set(this.message(e)); }
    finally { this.setBusy(false); }
    if (this.content && this.month) await this.analyze();
  }
  invalidate() { this.stale.set(true); this.pending = true; }
  async analyze() {
    if (this.busy() || !this.content || !/^\d{4}-\d{2}$/.test(this.month)) return;
    this.setBusy(true); this.stale.set(true); this.error.set("");
    if (this.fxRate.trim() && (!this.fxDate || !Number.isFinite(Number(this.fxRate)) || Number(this.fxRate) <= 0)) {
      this.error.set("Completa un tipo de cambio positivo y su fecha."); this.setBusy(false); return;
    }
    const firstAnalysis = !this.preview();
    try {
      const result = await this.api.request<Preview>("/finance/import/preview", "POST", this.payload());
      this.preview.set(result);
      if (firstAnalysis) this.filter.set(this.accountsReady().length ? "DUPLICATE" : this.count("FOUND") ? "FOUND" : this.count("DUPLICATE") ? "DUPLICATE" : "UNMATCHED");
      this.stale.set(false);
      this.offset.set(0);
    } catch (e) { this.error.set(this.message(e)); }
    finally { this.setBusy(false); }
  }
  async confirm() {
    if (this.busy() || this.stale()) return;
    const keys = this.ready().map(g => g.key);
    if (!keys.length) return;
    this.setBusy(true); this.error.set(""); this.notice.set(""); this.completed.set(0); let count = 0;
    let failure = "";
    const latestMonth = this.ready().flatMap(g => g.source_periods ?? []).sort().at(-1)?.slice(0, 7) ?? this.month;
    try {
      for (let index = 0; index < keys.length; index += 100) {
        const result = await this.api.request<{ imported: number }>("/finance/import/confirm", "POST", this.payload(keys.slice(index, index + 100)));
        count += result.imported;
        this.notice.set(`Consolidando ${count} de ${keys.length} facturas…`);
      }
      this.pending = false;
      this.completed.set(count);
      this.notice.set(`${count} ${count === 1 ? "factura consolidada" : "facturas consolidadas"}. Consulta el saldo de cada referencia en el reporte mensual.`);
    } catch (e) {
      failure = `${count} facturas confirmadas en este intento. ${this.message(e)} Revisa la vista previa antes de reintentar; las ya registradas se detectan como duplicadas.`;
      this.notice.set("");
    } finally {
      this.setBusy(false);
      if (count) this.imported.emit(latestMonth);
      await this.analyze();
      if (failure) this.error.set(failure);
    }
  }
  async recoverAccounts() {
    if (this.busy() || this.stale()) return;
    const keys = this.accountsReady().map(group => group.key);
    if (!keys.length) return;
    this.setBusy(true); this.error.set(""); this.notice.set("");
    let count = 0;
    let failure = "";
    try {
      this.notice.set(`Recuperando cuentas de ${keys.length} ${keys.length === 1 ? "factura" : "facturas"}…`);
      const result = await this.api.request<{ updated: number; lines: number }>("/finance/import/accounts/confirm", "POST", { ...this.payload(), account_keys: keys });
      count = result.updated;
      this.notice.set(`Cuentas recuperadas en ${count} ${count === 1 ? "factura" : "facturas"}, sin alterar importes ni periodos.`);
    } catch (e) {
      failure = `${count} facturas actualizadas. ${this.message(e)}`;
      this.notice.set("");
    } finally {
      this.setBusy(false);
      if (count) this.imported.emit(this.month);
      await this.analyze();
      if (!failure && !this.stale() && !this.ready().length && !this.pendingInvoices().length && !this.accountsReady().length) this.pending = false;
      if (failure) this.error.set(failure);
    }
  }
  close() {
    if (!this.busy() && (!this.pending || window.confirm("¿Cerrar la vista previa sin importar los pendientes?"))) this.closed.emit();
  }
  money(value: string | null) { return value === null ? "Sin importe" : Number(value).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 4 }); }
  message(e: unknown) { return e instanceof Error ? e.message : "No se pudo procesar el archivo."; }
}
