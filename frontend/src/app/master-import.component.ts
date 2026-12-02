import {
  AfterViewInit, Component, ElementRef, HostListener, OnDestroy, ViewChild,
  computed, inject, input, output, signal,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiError, ApiService } from "./api.service";
import { IconComponent } from "./icon.component";
type RowStatus = "NEW" | "UPDATE" | "UNCHANGED" | "REVIEW";
interface ReviewRow {
  row: number;
  reference: string;
  sec: number | null;
  status: RowStatus;
  issues: string[];
  warnings: string[];
  changes: { field: string; before: string | null; after: string | null }[];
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
interface Result { imported: number; updated: number; skipped: number; unchanged: number; sheet: string }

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
  private workbook?: File;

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
  readonly labels = { NEW: "Nuevas", UPDATE: "Modificadas", UNCHANGED: "Sin cambios", REVIEW: "Por revisar" };
  readonly states = { NEW: "Nueva", UPDATE: "Modificada", UNCHANGED: "Sin cambios", REVIEW: "Por revisar" };
  readonly groups: RowStatus[] = ["UPDATE", "NEW", "UNCHANGED", "REVIEW"];
  readonly pending = computed(() => (this.review()?.counts?.NEW ?? 0) + (this.review()?.counts?.UPDATE ?? 0));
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
    this.workbook = undefined;
    this.file.set("");
    if (!file.name.toLowerCase().endsWith(".xlsx") || file.size > 128 * 1024 * 1024 || file.size === 0) {
      this.error.set("Selecciona un archivo .xlsx válido de hasta 128 MB.");
      return;
    }
    this.workbook = file;
    this.file.set(file.name);
    await this.analyze();
  }
  optionsChanged() {
    this.review.set(null);
    this.error.set("");
  }
  selectStatus(value: RowStatus | "ALL") { this.status.set(value); this.page.set(0); }
  step(direction: number) { this.page.update(value => value + direction); }
  async analyze() {
    const workbook = this.workbook;
    if (!workbook) return;
    const controller = new AbortController();
    this.controller?.abort();
    this.controller = controller;
    this.busy.set(true);
    this.review.set(null);
    this.error.set("");
    try {
      const params = new URLSearchParams({ owner_id: this.target().id, filename: workbook.name });
      if (this.sheet()) params.set("sheet", this.sheet());
      if (this.fallback()) params.set("default_company", this.fallback());
      const response = await this.api.request<Preview>(
        "/masters/import/workbook/preview?" + params, "POST", workbook, controller.signal,
      );
      if (controller.signal.aborted) return;
      this.sheets.set(response.sheets);
      this.sheet.set(response.sheet ?? "");
      this.review.set(response);
      this.selectStatus(response.counts?.UPDATE ? "UPDATE" : response.counts?.NEW ? "NEW" : "ALL");
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = error instanceof ApiError && error.status === 0
        ? await this.uploadError(workbook, controller.signal)
        : this.message(error);
      if (!controller.signal.aborted) this.error.set(detail);
    } finally { if (!controller.signal.aborted) this.busy.set(false); }
  }
  private async uploadError(workbook: File, signal: AbortSignal): Promise<string> {
    try {
      await workbook.slice(0, 1).arrayBuffer();
    } catch {
      if (!signal.aborted) {
        this.workbook = undefined;
        this.file.set("");
      }
      return "El Excel seleccionado cambió o dejó de estar disponible. Guarda una copia en esta computadora y vuelve a seleccionarla.";
    }

    try {
      const response = await fetch("/api/v1/auth/config", {
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      });
      if (response.ok && typeof (await response.json())?.enabled === "boolean") {
        return "El servicio responde. Se interrumpió el envío del Excel. Vuelve a intentarlo con una copia local.";
      }
    } catch {
      // An unavailable service and a request timeout need the same recovery.
    }
    return "El servicio no respondió durante la revisión. Verifica que la aplicación siga abierta y vuelve a intentarlo.";
  }
  async confirm() {
    const preview = this.review();
    if (!preview?.review_token || !this.pending() || this.busy() || this.posting()) return;
    this.posting.set(true);
    this.error.set("");
    try {
      const result = await this.api.request<Result>("/masters/import/workbook/confirm", "POST", {
        review_token: preview.review_token,
      });
      this.dialog.nativeElement.close();
      this.imported.emit(result);
    } catch (error) {
      this.review.set(null);
      this.error.set(error instanceof ApiError && error.status === 0
        ? "No se pudo confirmar el resultado. Revisa el Excel de nuevo para comparar con el master actual."
        : this.message(error));
    } finally { this.posting.set(false); }
  }
  private message(error: unknown) { return error instanceof Error ? error.message : "No se pudo revisar el Excel."; }
}
