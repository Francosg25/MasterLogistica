import { AfterViewInit, Component, ElementRef, EventEmitter, Input, OnInit, Output, ViewChild, computed, inject, signal } from "@angular/core";
import { ApiError, ApiService } from "./api.service";
import { readWorkbookBase64 } from "./excel-import-review";

type RowStatus = "READY" | "DUPLICATE" | "REVIEW";
type ChargeCode = "FREIGHT" | "BROKER" | "STORAGE";

interface MonthlyWorkbook {
  column: string;
  carried: number;
  excluded: number;
  identified: number;
  repeated: number;
  groups: { id: number; supplier: string; account: string; count: number }[];
}

interface ProvisionPreview {
  sheet: string;
  preview_token: string;
  ready: number;
  duplicates: number;
  review: number;
  totals: Record<string, string>;
  monthly?: MonthlyWorkbook;
  rows: {
    row: number;
    reference: string;
    supplier: string;
    concept: string;
    date: string;
    currency: string;
    amount: string;
    line: string | number;
    status: RowStatus;
    reason?: string;
  }[];
}

@Component({
  selector: "provision-import",
  standalone: true,
  templateUrl: "./provision-import.component.html",
  styleUrl: "./invoice-reconcile-batch.component.css",
})
export class ProvisionImportComponent implements OnInit, AfterViewInit {
  @Input({ required: true }) initialMonth = "";
  @Output() working = new EventEmitter<boolean>();
  @Output() closed = new EventEmitter<void>();
  @Output() imported = new EventEmitter<{ period_month: string; imported: number }>();
  @ViewChild("dialog", { static: true }) private dialog!: ElementRef<HTMLDialogElement>;
  private readonly api = inject(ApiService);
  private readonly path = "/finance/provisions/import";
  private readonly numberFormat = new Intl.NumberFormat("es-MX");
  readonly busy = signal(false);
  readonly error = signal("");
  readonly result = signal<ProvisionPreview | null>(null);
  readonly monthly = signal<MonthlyWorkbook | null>(null);
  readonly status = signal<RowStatus | "">("");
  readonly page = signal(0);
  readonly pageSize = 40;
  readonly labels = { READY: "Lista", DUPLICATE: "Ya registrada", REVIEW: "Revisar" };
  readonly filtered = computed(() =>
    (this.result()?.rows ?? []).filter(row => !this.status() || row.status === this.status()),
  );
  readonly visible = computed(() =>
    this.filtered().slice(this.page() * this.pageSize, (this.page() + 1) * this.pageSize),
  );
  month = "";
  monthlyDate = "";
  monthlyCurrency = "";
  monthlyConcepts: Partial<Record<number, ChargeCode>> = {};
  file: File | null = null;
  private content = "";

  ngOnInit() { this.month = this.initialMonth; }
  ngAfterViewInit() { this.dialog.nativeElement.showModal(); }
  close(event?: Event) {
    event?.preventDefault();
    if (this.busy()) return;
    this.dialog.nativeElement.close();
    this.closed.emit();
  }
  setMonth(value: string) {
    this.month = value;
    this.resetMonthly();
    this.resetPreview();
  }
  choose(event: Event) {
    this.file = (event.target as HTMLInputElement).files?.[0] ?? null;
    this.content = "";
    this.resetMonthly();
    this.resetPreview();
    if (this.file && (!/\.xlsx$/i.test(this.file.name) || this.file.size > 10 * 1024 * 1024)) {
      this.file = null;
      this.error.set("Selecciona un Excel .xlsx de hasta 10 MB.");
    }
  }
  private resetMonthly() {
    this.monthly.set(null);
    this.monthlyDate = "";
    this.monthlyCurrency = "";
    this.monthlyConcepts = {};
  }
  changeMonthlyDate(value: string) {
    this.monthlyDate = value;
    this.resetPreview();
  }
  changeMonthlyCurrency(value: string) {
    this.monthlyCurrency = value;
    this.resetPreview();
  }
  changeMonthlyConcept(id: number, value: ChargeCode | "") {
    this.monthlyConcepts[id] = value || undefined;
    this.resetPreview();
  }
  private resetPreview() {
    this.error.set("");
    this.result.set(null);
    this.page.set(0);
  }
  private setBusy(value: boolean) {
    this.busy.set(value);
    this.working.emit(value);
  }
  selectStatus(value: string) {
    this.status.set(value as RowStatus | "");
    this.page.set(0);
  }
  changePage(delta: number) { this.page.update(page => page + delta); }
  private payload() {
    return {
      filename: this.file!.name, content_base64: this.content, period_month: this.month + "-01",
      ...(this.monthly() ? {
        monthly_date: this.monthlyDate || null,
        monthly_currency: this.monthlyCurrency || null,
        monthly_concepts: this.monthlyConcepts,
      } : {}),
    };
  }
  totals(result: ProvisionPreview) { return Object.entries(result.totals); }
  money(value: string) {
    const [whole, fraction = ""] = value.split(".");
    return /^\d+$/.test(whole)
      ? this.numberFormat.format(BigInt(whole)) + "." + fraction.replace(/0+$/, "").padEnd(2, "0")
      : value;
  }
  async template() {
    this.error.set("");
    try {
      const blob = await this.api.request<Blob>(this.path + "/template", "GET", undefined, undefined, "blob");
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "Plantilla_Provisiones.xlsx";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : "No se pudo descargar la plantilla.");
    }
  }
  async preview(event: Event) {
    event.preventDefault();
    if (!this.file || !this.month || this.busy()) return;
    this.resetPreview();
    this.setBusy(true);
    try {
      this.content ||= await readWorkbookBase64(this.file);
      const result = await this.api.request<ProvisionPreview>(this.path + "/preview", "POST", this.payload());
      this.monthly.set(result.monthly ?? null);
      this.result.set(result);
      this.selectStatus(result.review ? "REVIEW" : "");
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : "No se pudo revisar el Excel.");
    } finally {
      this.setBusy(false);
    }
  }
  async confirm() {
    const result = this.result();
    if (!result?.ready || result.review || this.busy()) return;
    this.error.set("");
    this.setBusy(true);
    let saved: { imported: number; period_month: string } | undefined;
    try {
      saved = await this.api.request(this.path + "/confirm", "POST", {
        ...this.payload(), preview_token: result.preview_token,
      });
    } catch (error) {
      this.result.set(null);
      this.error.set(error instanceof ApiError && error.status === 0
        ? "Se perdió la conexión. Vuelve a generar la vista previa para ver qué quedó registrado."
        : error instanceof Error ? error.message : "No se pudo guardar el lote.");
    } finally {
      this.setBusy(false);
    }
    if (saved) {
      this.dialog.nativeElement.close();
      this.imported.emit(saved);
    }
  }
}
