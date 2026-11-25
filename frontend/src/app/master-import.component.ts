import {
  AfterViewInit, Component, ElementRef, HostListener, OnDestroy, ViewChild,
  computed, inject, input, output, signal,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiError, ApiService } from "./api.service";
import { IconComponent } from "./icon.component";
import { OPERATIONS } from "./types";

type RowStatus = "READY" | "DUPLICATE" | "REVIEW";
interface ReviewRow {
  row: number; reference: string; business_unit: string; operation_code: string;
  company: string; ship_date: string | null; status: RowStatus; issues: string[]; warnings: string[];
}
interface Preview {
  sheets: string[];
  sheet: string | null;
  header_row?: number;
  columns?: { column: string; source: string; target: string }[];
  ignored_columns?: string[];
  counts?: Record<RowStatus, number>;
  review_token: string | null;
  rows: ReviewRow[];
}
export interface MasterImportTarget { id: string; name: string }
interface Result { imported: number; skipped: number; sheet: string }

@Component({
  selector: "master-import",
  standalone: true,
  imports: [FormsModule, IconComponent],
  templateUrl: "./master-import.component.html",
  styleUrl: "./master-import.component.css",
})
export class MasterImportComponent implements AfterViewInit, OnDestroy {
  target = input.required<MasterImportTarget>();
  closed = output<void>();
  imported = output<Result>();
  @ViewChild("window", { static: true }) private dialog!: ElementRef<HTMLDialogElement>;
  private readonly api = inject(ApiService);
  private controller?: AbortController;
  private encoded = "";

  readonly file = signal("");
  readonly sheet = signal("");
  readonly sheets = signal<string[]>([]);
  readonly fallback = signal("");
  readonly review = signal<Preview | null>(null);
  readonly busy = signal(false);
  readonly posting = signal(false);
  readonly error = signal("");
  readonly status = signal<RowStatus | "ALL">("ALL");
  readonly page = signal(0);
  readonly pageSize = 20;
  readonly labels = { READY: "Nuevas", DUPLICATE: "Duplicadas", REVIEW: "Por corregir" };
  readonly groups: RowStatus[] = ["READY", "DUPLICATE", "REVIEW"];
  readonly operations = OPERATIONS;
  readonly filtered = computed(() => (this.review()?.rows ?? []).filter(row =>
    this.status() === "ALL" || row.status === this.status(),
  ));
  readonly visible = computed(() => this.filtered().slice(this.page() * this.pageSize, (this.page() + 1) * this.pageSize));

  ngAfterViewInit() { this.dialog.nativeElement.showModal(); }
  ngOnDestroy() { this.controller?.abort(); }
  @HostListener("window:beforeunload", ["$event"])
  beforeUnload(event: BeforeUnloadEvent) {
    if (!this.posting()) return;
    event.preventDefault();
    event.returnValue = "";
  }
  close(event?: Event) {
    event?.preventDefault();
    if (this.posting()) return;
    this.controller?.abort();
    this.dialog.nativeElement.close();
    this.closed.emit();
  }

  async choose(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    this.error.set("");
    this.review.set(null);
    this.sheet.set("");
    this.sheets.set([]);
    this.encoded = "";
    this.file.set("");
    if (!file.name.toLowerCase().endsWith(".xlsx") || file.size > 10 * 1024 * 1024 || file.size === 0) {
      this.error.set("Selecciona un archivo .xlsx válido de hasta 10 MB.");
      return;
    }
    this.busy.set(true);
    try {
      this.encoded = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("No se pudo leer el Excel. Intenta seleccionar el archivo de nuevo."));
        reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
        reader.readAsDataURL(file);
      });
      this.file.set(file.name);
      if (this.dialog.nativeElement.open) await this.analyze();
    } catch (error) { this.error.set(this.message(error)); }
    finally { this.busy.set(false); }
  }
  optionsChanged() {
    this.review.set(null);
    this.error.set("");
  }
  selectStatus(value: RowStatus | "ALL") { this.status.set(value); this.page.set(0); }
  step(direction: number) { this.page.update(value => value + direction); }
  private request() {
    return {
      owner_id: this.target().id,
      filename: this.file(),
      content_base64: this.encoded,
      sheet: this.sheet() || null,
      default_company: this.fallback() || null,
    };
  }
  async analyze() {
    if (!this.encoded) return;
    const controller = new AbortController();
    this.controller?.abort();
    this.controller = controller;
    this.busy.set(true);
    this.review.set(null);
    this.error.set("");
    try {
      const response = await this.api.request<Preview>(
        "/masters/import/preview", "POST", this.request(), controller.signal,
      );
      if (controller.signal.aborted) return;
      this.sheets.set(response.sheets);
      this.sheet.set(response.sheet ?? "");
      this.review.set(response);
      this.selectStatus("ALL");
    } catch (error) {
      if (!controller.signal.aborted) this.error.set(this.message(error));
    } finally { if (!controller.signal.aborted) this.busy.set(false); }
  }
  async confirm() {
    const preview = this.review();
    if (!preview?.review_token || !preview.counts?.READY || this.busy() || this.posting()) return;
    this.posting.set(true);
    this.error.set("");
    try {
      const result = await this.api.request<Result>("/masters/import/confirm", "POST", {
        ...this.request(), review_token: preview.review_token,
      });
      this.dialog.nativeElement.close();
      this.imported.emit(result);
    } catch (error) {
      this.review.set(null);
      this.error.set(error instanceof ApiError && error.status === 0
        ? "No se pudo confirmar el resultado. Revisa el Excel otra vez; las referencias ya guardadas aparecerán como duplicadas."
        : this.message(error));
    } finally { this.posting.set(false); }
  }
  private message(error: unknown) { return error instanceof Error ? error.message : "No se pudo revisar el Excel."; }
}
