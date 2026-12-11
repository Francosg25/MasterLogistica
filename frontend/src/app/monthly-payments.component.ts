import { Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, inject, signal } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { AnalyticsMonthPickerComponent } from "./analytics-month-picker.component";
import { ApiService } from "./api.service";
import { formatPaymentAmount } from "./finance.types";
import { IconComponent } from "./icon.component";
import { PaidWeekComponent } from "./paid-week.component";
import { Supplier } from "./types";

type PaymentState = "PAID" | "PARTIAL" | "UNPAID" | "UNVERIFIED";
type PaymentTask = "week" | "excel" | "coverage" | "invoice";
interface Confirmation {
  as_of: string; paid_amount: string; evidence: string; row_version: number; actor: string;
}
interface Payable {
  id: string;
  folio: string;
  supplier: string;
  period: string;
  amount: string;
  paid_amount: string | null;
  outstanding: string | null;
  status: PaymentState;
  as_of: string | null;
  evidence: string | null;
  row_version: number | null;
}
interface MonthlyClose {
  month: string;
  prior_month: string;
  company: string;
  currency: string;
  billed: string;
  verified_paid: string;
  outstanding: string;
  unverified: string;
  provision: string;
  prior_provision: string;
  confirmed_subtotal: string;
  result: string | null;
  counts: Record<PaymentState, number>;
  items: Payable[];
  total: number;
  fingerprint: string;
  recorded: {
    revision: number; result: string; fingerprint: string; recorded_at: string; recorded_by: string;
  } | null;
}

@Component({
  selector: "monthly-payments",
  standalone: true,
  imports: [FormsModule, PaidWeekComponent, AnalyticsMonthPickerComponent, IconComponent],
  templateUrl: "./monthly-payments.component.html",
  styleUrl: "./monthly-payments.component.css",
})
export class MonthlyPaymentsComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) month = "";
  @Input({ required: true }) companies: string[] = [];
  @Input() canWrite = false;
  @Input() suppliers: Supplier[] = [];
  @Input() changingMonth = false;
  @Output() monthSelected = new EventEmitter<string>();
  @Output() working = new EventEmitter<boolean>();
  @ViewChild("taskDialog", { static: true }) private dialog!: ElementRef<HTMLDialogElement>;
  @ViewChild("invoiceList") private invoiceList?: ElementRef<HTMLDetailsElement>;
  private api = inject(ApiService);
  private controller?: AbortController;
  private editBasis: { date: string; version: number } | null = null;
  readonly money = formatPaymentAmount;
  readonly task = signal<PaymentTask | null>(null);
  readonly labels: Record<PaymentState, string> = {
    PAID: "Pagada", PARTIAL: "Pago parcial", UNPAID: "Sin pagar", UNVERIFIED: "Sin confirmar",
  };
  readonly pageSize = 50;
  readonly data = signal<MonthlyClose | null>(null);
  readonly editing = signal<Payable | null>(null);
  readonly confirmations = signal<Confirmation[]>([]);
  readonly busy = signal(false);
  readonly loading = signal(false);
  readonly error = signal("");
  readonly notice = signal("");
  company = "";
  currency = "USD";
  scope = "month";
  status = "";
  search = "";
  offset = 0;
  paid = "";
  date = "";
  evidence = "";
  file: File | null = null;
  complete = false;
  coverageEvidence = "";

  ngOnChanges(changes: SimpleChanges) {
    const company = this.companies.includes(this.company) ? this.company : this.companies[0] || "";
    if (changes["month"] || this.company !== company) {
      this.company = company;
      this.resetContext();
    }
  }
  ngOnDestroy() { this.controller?.abort(); }

  day(value: string) { return value.slice(0, 10).split("-").reverse().join("/"); }
  private params() {
    return new URLSearchParams({month: this.month, company: this.company, currency: this.currency});
  }
  resetContext() {
    this.dismiss();
    this.data.set(null);
    this.notice.set("");
    this.filterInvoices();
  }
  filterInvoices() {
    this.offset = 0;
    void this.load();
  }
  reviewUnverified() {
    this.scope = "month";
    this.status = "UNVERIFIED";
    this.search = "";
    const list = this.invoiceList?.nativeElement;
    if (list) {
      list.open = true;
      list.querySelector("summary")?.focus();
    }
    this.filterInvoices();
  }
  openTask(task: PaymentTask) {
    if (!this.canWrite || this.busy() || this.changingMonth) return;
    this.error.set("");
    this.task.set(task);
    if (!this.dialog.nativeElement.open) this.dialog.nativeElement.showModal();
    this.dialog.nativeElement.querySelector<HTMLElement>("h2")?.focus();
  }
  closeTask(event?: Event) {
    event?.preventDefault();
    if (this.busy()) return;
    this.error.set("");
    this.dismiss();
  }
  private dismiss() {
    if (this.dialog?.nativeElement.open) this.dialog.nativeElement.close();
    this.task.set(null);
    this.file = null;
    this.complete = false;
    this.coverageEvidence = "";
    this.editing.set(null);
  }
  async load() {
    this.controller?.abort();
    if (!this.month || !this.company) { this.loading.set(false); return; }
    const controller = this.controller = new AbortController();
    this.loading.set(true);
    this.error.set("");
    const params = this.params();
    params.set("scope", this.scope);
    params.set("offset", String(this.offset));
    params.set("q", this.search);
    if (this.status) params.set("status", this.status);
    try {
      const data = await this.api.request<MonthlyClose>("/finance/payments/close?" + params,
        "GET", undefined, controller.signal);
      if (!controller.signal.aborted) this.data.set(data);
    } catch (error) {
      if (!controller.signal.aborted) {
        this.data.set(null);
        this.error.set(this.message(error));
      }
    } finally {
      if (!controller.signal.aborted) this.loading.set(false);
    }
  }
  page(direction: number) {
    this.offset += direction * this.pageSize;
    this.editing.set(null);
    void this.load();
  }
  async edit(row: Payable) {
    const now = new Date();
    const localDay = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const [year, month] = this.month.slice(0, 7).split("-").map(Number);
    const cutoff = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    this.date = localDay < cutoff ? localDay : cutoff;
    this.paid = row.paid_amount ?? "";
    this.editBasis = row.as_of && row.row_version ? {date: row.as_of, version: row.row_version} : null;
    this.evidence = row.as_of === this.date ? row.evidence ?? "" : "";
    this.error.set("");
    this.confirmations.set([]);
    this.editing.set(row);
    this.openTask("invoice");
    try {
      const entries = await this.api.request<Confirmation[]>("/finance/payments/invoices/" + row.id + "/history");
      if (this.editing()?.id === row.id) this.confirmations.set(entries);
    } catch (error) {
      if (this.editing()?.id === row.id) this.error.set(this.message(error));
    }
  }
  selectConfirmation(entry: Confirmation) {
    this.date = entry.as_of;
    this.paid = entry.paid_amount;
    this.evidence = entry.evidence;
    this.editBasis = {date: entry.as_of, version: entry.row_version};
  }
  async save(row: Payable) {
    if (!this.date || !this.paid.trim() || !this.evidence.trim()) return;
    await this.mutate(async () => {
      const result = await this.api.request<{changed: boolean}>("/finance/payments/invoices/" + row.id,
        "POST", {as_of: this.date, paid_amount: this.paid.trim(), evidence: this.evidence.trim(),
          expected_version: this.editBasis?.date === this.date ? this.editBasis.version : null});
      this.editing.set(null);
      return result.changed ? "Confirmación guardada." : "Esta confirmación ya estaba registrada.";
    });
  }
  async record(data: MonthlyClose) {
    await this.mutate(async () => {
      const result = await this.api.request<{revision: number}>("/finance/payments/close/record?" + this.params(),
        "POST", {fingerprint: data.fingerprint, revision: data.recorded?.revision ?? 0});
      return "Cierre registrado. Versión " + result.revision + ".";
    });
  }
  async certify(close: MonthlyClose) {
    if (!this.complete || !this.coverageEvidence.trim()) return;
    await this.mutate(async () => {
      const reply = await this.api.request<{saved: number}>("/finance/payments/close/confirm-unpaid?" + this.params(),
        "POST", {all_weeks_reviewed: true, fingerprint: close.fingerprint, evidence: this.coverageEvidence.trim()});
      this.complete = false; this.coverageEvidence = "";
      return reply.saved === 1 ? "1 factura confirmada sin pagar al cierre." : reply.saved + " facturas confirmadas sin pagar al cierre.";
    });
  }
  weekBusy(value: boolean) { this.busy.set(value); this.working.emit(value); }
  weekRegistered(message: string) { this.dismiss(); this.notice.set(message); void this.load(); }
  async download() {
    this.error.set("");
    try {
      const params = this.params();
      params.set("scope", this.scope);
      const file = await this.api.request<Blob>("/finance/payments/worksheet?" + params,
        "GET", undefined, undefined, "blob");
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = "Pagos-" + this.company + "-" + this.month.slice(0, 7) + "-" + this.currency + ".xlsx";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { this.error.set(this.message(error)); }
  }
  async upload(input: HTMLInputElement) {
    const file = this.file;
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { this.error.set("El archivo supera 10 MB."); return; }
    await this.mutate(async () => {
      const params = new URLSearchParams({company: this.company, currency: this.currency});
      const result = await this.api.request<{saved: number; unchanged: number}>(
        "/finance/payments/worksheet?" + params, "POST", file);
      this.file = null;
      input.value = "";
      const saved = result.saved === 1 ? "1 confirmación guardada" : result.saved + " confirmaciones guardadas";
      return saved + (result.unchanged ? " · " + result.unchanged + " sin cambios." : ".");
    });
  }
  private async mutate(action: () => Promise<string>) {
    if (!this.canWrite || this.busy()) return;
    this.busy.set(true);
    this.working.emit(true);
    this.error.set("");
    this.notice.set("");
    try {
      this.notice.set(await action());
      this.dismiss();
      await this.load();
    } catch (error) { this.error.set(this.message(error)); }
    finally { this.busy.set(false); this.working.emit(false); }
  }
  private message(error: unknown) {
    return error instanceof Error ? error.message : "No se pudo completar la operación.";
  }
}
