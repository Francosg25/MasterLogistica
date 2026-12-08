import { AfterViewInit, Component, ElementRef, EventEmitter, Input, OnInit, Output, ViewChild, inject, signal } from "@angular/core";
import { FormBuilder, ReactiveFormsModule, Validators } from "@angular/forms";
import { ApiError, ApiService } from "./api.service";
import { conceptLabel } from "./finance.types";
import { Supplier } from "./types";

interface BatchAmounts {
  pending_before: string;
  to_apply: string;
  pending_after: string;
}
interface BatchPreview {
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
export class InvoiceReconcileBatchComponent implements OnInit, AfterViewInit {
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
  private readonly wholeFormat = new Intl.NumberFormat("es-MX");
  readonly conceptLabel = conceptLabel;
  readonly busy = signal(false);
  readonly error = signal("");
  readonly result = signal<BatchPreview | null>(null);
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
    this.result.set(null);
    this.error.set("");
  }
  money(value: string) {
    const [whole, fraction = ""] = value.split(".");
    return this.wholeFormat.format(BigInt(whole)) + "." + fraction.replace(/0+$/, "").padEnd(2, "0");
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
    if (!preview?.applicable_invoices || this.busy()) return;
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
