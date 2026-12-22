import { AfterViewInit, Component, ElementRef, EventEmitter, Input, OnInit, OnDestroy, Output, ViewChild, computed, inject, signal } from "@angular/core";
import { FormBuilder, ReactiveFormsModule, Validators } from "@angular/forms";
import { ApiError, ApiService } from "./api.service";
import { amountUnits, money } from "./finance-format";
import { conceptLabel } from "./finance.types";
import { Supplier } from "./types";

interface BatchAmounts {
  pending_before: string;
  to_apply: string;
  pending_after: string;
}
const reasons = {
  reference: "Sin vínculo", period: "Periodo", provision: "Sin provisión", approval: "Por aprobar",
  fx: "Tipo de cambio", balance: "Saldo insuficiente", retry: "Reintentar", repeated: "Posible repetición",
} as const;
type ReviewCode = keyof typeof reasons;
const states = {all: "Todas", covered: "Cubiertas", partial: "Parciales", pending: "Sin aplicar"} as const;
type ReviewState = keyof typeof states;
interface BatchPreview {
  foundry_available?: boolean;
  preview_token: string;
  applicable_invoices: number;
  totals: Record<string, BatchAmounts>;
  rows: {
    id: string;
    invoice_number: string;
    supplier: string;
    currency: string;
    lines: (BatchAmounts & {
      id: string;
      reference: string | null;
      concept: string;
      reason: string | null;
      flags?: ReviewCode[];
      provisions: {
        provision_id: string;
        provision_line_no: number;
        provision_month: string;
        provision_currency: string;
        provision_amount: string;
        invoice_amount: string;
      }[];
    })[];
  }[];
}

@Component({
  selector: "invoice-reconcile-batch",
  standalone: true,
  imports: [ReactiveFormsModule],
  templateUrl: "./invoice-reconcile-batch.component.html",
  styleUrl: "./invoice-reconcile-batch.component.css",
})
export class InvoiceReconcileBatchComponent implements OnInit, AfterViewInit, OnDestroy {
  @Input({ required: true }) suppliers: Supplier[] = [];
  @Input({ required: true }) fromMonth = "";
  @Input({ required: true }) toMonth = "";
  @Input({ required: true }) applicationMonth = "";
  @Input() supplierId = "";
  @Output() working = new EventEmitter<boolean>();
  @Output() closed = new EventEmitter<void>();
  @Output() applied = new EventEmitter<number>();
  @ViewChild("batchDialog", { static: true }) private dialog!: ElementRef<HTMLDialogElement>;
  private readonly api = inject(ApiService);
  private readonly fb = inject(FormBuilder).nonNullable;
  private readonly route = "/finance/invoices/reconcile-batch";
  readonly money = money;
  readonly conceptLabel = conceptLabel;
  readonly busy = signal(false);
  readonly error = signal("");
  readonly result = signal<BatchPreview | null>(null);
  readonly states = states;
  readonly state = signal<ReviewState>("all");
  readonly query = signal("");
  readonly reason = signal("");
  readonly page = signal(0);
  readonly pageSize = 50;
  readonly filtered = computed(() => !!this.query().trim() || !!this.reason() || this.state() !== "all");
  readonly lines = computed(() => (this.result()?.rows ?? []).flatMap(row => row.lines.map(line => {
    // Only check for zero. Display and commit the original exact decimal amounts.
    const state: ReviewState = amountUnits(line.pending_after) === 0n ? "covered" :
      amountUnits(line.to_apply) > 0n ? "partial" : "pending";
    return {row, line, state, text: [row.invoice_number, row.supplier, line.reference, line.concept,
      line.reason].join(" ").toLocaleLowerCase("es-MX")};
  })));
  readonly tabs = computed(() => (Object.keys(states) as ReviewState[]).map(key => ({
    key, label: states[key], count: key === "all" ? this.lines().length : this.lines().filter(item => item.state === key).length,
  })));
  readonly counts = computed(() => {
    const counts: Partial<Record<ReviewCode, number>> = {};
    for (const {line} of this.lines()) for (const flag of line.flags ?? [])
      if (Object.hasOwn(reasons, flag)) counts[flag] = (counts[flag] ?? 0) + 1;
    return counts;
  });
  readonly reasons = computed(() => (Object.keys(this.counts()) as ReviewCode[]).map(key =>
    ({key, label: reasons[key], count: this.counts()[key]})));
  readonly matching = computed(() => {
    const query = this.query().trim().toLocaleLowerCase("es-MX");
    const reason = this.reason(), state = this.state();
    return this.lines().filter(item => (state === "all" || item.state === state) &&
      (!reason || item.line.flags?.some(code => code === reason)) && (!query || item.text.includes(query)));
  });
  readonly visible = computed(() => this.matching().slice(this.page() * this.pageSize, (this.page() + 1) * this.pageSize));
  readonly explaining = signal(false);
  readonly guidance = signal("");
  readonly guidanceError = signal("");
  private reviewRequest?: AbortController;
  ngOnDestroy() { this.reviewRequest?.abort(); }
  resetReview() {
    this.state.set("all"); this.reason.set(""); this.query.set(""); this.page.set(0);
  }
  async explain() {
    if (this.busy() || this.explaining() || !this.result()?.foundry_available || !this.reasons().length) return;
    const request = this.reviewRequest = new AbortController();
    this.explaining.set(true);
    this.guidanceError.set("");
    try {
      const reply = await this.api.request<{summary: string}>(this.route + "/explain", "POST",
        {counts: this.counts()}, request.signal);
      if (!request.signal.aborted) this.guidance.set(reply.summary);
    } catch {
      if (!request.signal.aborted)
        this.guidanceError.set("No se pudo consultar Foundry. Puedes revisar los motivos de cada línea y reintentar.");
    } finally {
      if (this.reviewRequest === request) this.explaining.set(false);
    }
  }
  readonly form = this.fb.group({
    from_month: ["", Validators.required],
    to_month: ["", Validators.required],
    period_month: ["", Validators.required],
    supplier_id: [""],
    reference: ["", Validators.maxLength(160)],
  });

  ngOnInit() {
    this.form.reset({
      from_month: this.fromMonth, to_month: this.toMonth, period_month: this.applicationMonth,
      supplier_id: this.supplierId, reference: "",
    });
  }
  ngAfterViewInit() { this.dialog.nativeElement.showModal(); }
  close(event?: Event) {
    event?.preventDefault();
    if (this.busy()) return;
    this.dialog.nativeElement.close();
    this.closed.emit();
  }
  invalidate() {
    this.reviewRequest?.abort();
    this.explaining.set(false);
    this.guidance.set("");
    this.guidanceError.set("");
    this.resetReview();
    this.result.set(null);
    this.error.set("");
  }
  month(value: string) { return value.slice(0, 7); }
  currencies(result: BatchPreview) { return Object.keys(result.totals); }

  private selection() {
    const v = this.form.getRawValue();
    return {
      from_month: v.from_month + "-01",
      to_month: v.to_month + "-01",
      period_month: v.period_month + "-01",
      supplier_id: v.supplier_id || null,
      reference: v.reference.trim(),
    };
  }
  private setBusy(value: boolean) {
    this.busy.set(value);
    this.working.emit(value);
  }
  async preview() {
    if (this.form.invalid || this.busy()) return;
    this.invalidate();
    const selection = this.selection();
    if (selection.from_month > selection.to_month) {
      this.error.set("El mes inicial debe ser anterior o igual al mes final.");
      return;
    }
    this.setBusy(true);
    try {
      this.result.set(await this.api.request<BatchPreview>(this.route + "/preview", "POST", selection));
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : "No se pudo generar la vista previa.");
    } finally {
      this.setBusy(false);
    }
  }
  async confirm() {
    const preview = this.result();
    if (!preview?.applicable_invoices || this.busy() || this.filtered()) return;
    this.setBusy(true);
    this.error.set("");
    let count = 0;
    try {
      const result = await this.api.request<BatchPreview>(this.route, "POST", {
        ...this.selection(), preview_token: preview.preview_token,
      });
      count = result.applicable_invoices;
    } catch (e) {
      this.result.set(null);
      this.error.set(e instanceof ApiError && e.status === 0
        ? "La aplicación perdió la conexión. Genera otra vista previa para comprobar qué quedó pendiente."
        : e instanceof Error ? e.message : "No se pudo aplicar el lote.");
    } finally {
      this.setBusy(false);
    }
    if (count) {
      this.dialog.nativeElement.close();
      this.applied.emit(count);
    }
  }
}
