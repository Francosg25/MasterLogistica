import {
  AfterViewInit, Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild,
  computed, inject, input, output, signal,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiError, ApiService } from "./api.service";
import { downloadReviewCsv, importSearchKey } from "./excel-import-review";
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
interface UploadProgress { received: number; part_size: number }
type UploadStatus =
  | { state: "uploading" | "processing" }
  | { state: "ready"; preview: Preview }
  | { state: "failed"; error: { status: number; detail: string } };
const SINGLE_REQUEST_LIMIT = 512 * 1024;
export interface MasterImportTarget { id: string; name: string; sourceWorkbook?: string }
interface Result { imported: number; updated: number; pending: number; unchanged: number; sheet: string }

@Component({
  selector: "master-import",
  standalone: true,
  imports: [FormsModule, IconComponent],
  templateUrl: "./master-import.component.html",
  styleUrl: "./master-import.component.css",
})
export class MasterImportComponent implements OnInit, AfterViewInit, OnDestroy {
  target = input.required<MasterImportTarget>();
  closed = output<void>();
  imported = output<Result>();
  @ViewChild("window", { static: true }) private dialog!: ElementRef<HTMLDialogElement>;
  private readonly api = inject(ApiService);
  private controller?: AbortController;
  private workbook?: File;
  private transfer?: { id: string; options: string };

  readonly file = signal("");
  readonly sheet = signal("");
  readonly sheets = signal<string[]>([]);
  readonly fallback = signal("");
  readonly review = signal<Preview | null>(null);
  readonly completed = signal<Result | null>(null);
  readonly busy = signal(false);
  readonly progress = signal<number | null>(null);
  readonly posting = signal(false);
  readonly error = signal("");
  readonly status = signal<RowStatus | "ALL">("ALL");
  readonly search = signal("");
  readonly page = signal(0);
  readonly pageSize = 20;
  readonly labels = { NEW: "Nuevas", UPDATE: "Modificadas", UNCHANGED: "Sin cambios", REVIEW: "Por revisar" };
  readonly states = { NEW: "Nueva", UPDATE: "Modificada", UNCHANGED: "Sin cambios", REVIEW: "Por revisar" };
  readonly groups: RowStatus[] = ["UPDATE", "NEW", "UNCHANGED", "REVIEW"];
  readonly affectedRows = computed(() => {
    const preview = this.review();
    const counts = preview?.counts;
    return preview?.review_token && counts ? counts.NEW + counts.UPDATE + counts.REVIEW : 0;
  });
  readonly rowsToReview = computed(() => this.review()?.rows.filter(row => row.status === "REVIEW") ?? []);
  readonly filtered = computed(() => {
    const status = this.status();
    const query = importSearchKey(this.search());
    return (this.review()?.rows ?? []).filter(row => {
      if (status !== "ALL" && row.status !== status) return false;
      return !query || String(row.row) === query || String(row.sec ?? "") === query ||
        importSearchKey(row.reference).includes(query);
    });
  });
  readonly visible = computed(() => this.filtered().slice(this.page() * this.pageSize, (this.page() + 1) * this.pageSize));

  ngOnInit() {
    const workbook = this.target().sourceWorkbook;
    if (workbook) {
      this.file.set(workbook);
      void this.analyze();
    }
  }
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
    this.setSearch("");
    this.sheet.set("");
    this.sheets.set([]);
    this.workbook = undefined;
    this.transfer = undefined;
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
  setSearch(value: string) { this.search.set(value); this.page.set(0); }
  step(direction: number) { this.page.update(value => value + direction); }
  downloadPending(): void {
    const sheet = this.review()?.sheet;
    const rows = this.rowsToReview();
    if (!sheet || !rows.length || this.busy() || this.posting()) return;

    downloadReviewCsv("pendientes-master.csv", [
      ["Archivo", "Hoja", "Fila en Excel", "SEC en Excel", "Referencia", "Motivo"],
      ...rows.map(row => [this.file(), sheet, row.row, row.sec, row.reference, row.issues.join(" | ")]),
    ]);
  }
  async analyze() {
    const workbook = this.workbook;
    const linked = !!this.target().sourceWorkbook;
    if ((!workbook && !linked) || this.busy() || this.posting()) return;
    const controller = new AbortController();
    this.controller?.abort();
    this.controller = controller;
    this.busy.set(true);
    this.progress.set(null);
    this.review.set(null);
    this.completed.set(null);
    this.error.set("");
    try {
      const options: Record<string, string> = { owner_id: this.target().id };
      if (this.sheet()) options["sheet"] = this.sheet();
      if (this.fallback()) options["default_company"] = this.fallback();
      const response = workbook
        ? await this.reviewFile(workbook, options, controller.signal)
        : await this.api.request<Preview>("/masters/import/workbook/source-preview", "POST", options, controller.signal);
      if (controller.signal.aborted) return;
      this.sheets.set(response.sheets);
      this.sheet.set(response.sheet ?? "");
      this.review.set(response);
      const counts = response.counts;
      this.selectStatus(counts?.UPDATE ? "UPDATE" : counts?.NEW ? "NEW" : counts?.REVIEW ? "REVIEW" : "ALL");
      if (linked && response.sheet && counts) {
        this.busy.set(false);
        if (response.review_token) await this.confirm();
        else this.finish({ imported: 0, updated: 0, pending: counts.REVIEW, unchanged: counts.UNCHANGED, sheet: response.sheet });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = workbook && error instanceof ApiError && error.status === 0
        ? await this.uploadError(workbook, controller.signal)
        : this.transfer && error instanceof ApiError && error.status === 404
          ? "La carga ya no está disponible. Pulsa Revisar Excel para empezar de nuevo."
          : this.message(error);
      if (!controller.signal.aborted) this.error.set(detail);
    } finally { if (!controller.signal.aborted) this.busy.set(false); }
  }
  private reviewFile(workbook: File, options: Record<string, string>, signal: AbortSignal): Promise<Preview> {
    const parameters = { ...options, filename: workbook.name };
    return workbook.size > SINGLE_REQUEST_LIMIT
      ? this.uploadByParts(workbook, parameters, signal)
      : this.api.request<Preview>(
        "/masters/import/workbook/preview?" + new URLSearchParams(parameters), "POST", workbook, signal,
      );
  }
  private async uploadByParts(workbook: File, options: Record<string, string>, signal: AbortSignal): Promise<Preview> {
    const key = JSON.stringify(options);
    if (this.transfer?.options !== key) {
      this.transfer = { id: crypto.randomUUID(), options: key };
    }
    const path = "/masters/import/workbook/uploads/" + this.transfer.id;
    this.progress.set(0);
    const start = await this.uploadRequest<UploadProgress>(path, "POST", { ...options, size: workbook.size }, signal);
    let offset = start.received;
    if (!Number.isInteger(start.part_size) || start.part_size <= 0 ||
        !Number.isInteger(offset) || offset < 0 || offset > workbook.size) {
      throw new Error("El servicio devolvió un avance inválido. Pulsa Revisar Excel para consultar la carga.");
    }
    while (offset < workbook.size) {
      this.progress.set(Math.floor(100 * offset / workbook.size));
      const part = workbook.slice(offset, offset + start.part_size);
      const receipt = await this.uploadRequest<UploadProgress>(path + "/part?offset=" + offset, "POST", part, signal);
      if (!Number.isInteger(receipt.received) || receipt.received < offset + part.size || receipt.received > workbook.size) {
        throw new Error("Falta la confirmación de un bloque. Pulsa Revisar Excel para consultar la carga.");
      }
      offset = receipt.received;
    }

    this.progress.set(null);
    for (;;) {
      const status = await this.uploadRequest<UploadStatus>(path, "GET", undefined, signal);
      if (status.state === "ready") {
        this.transfer = undefined;
        return status.preview;
      }
      if (status.state === "failed") {
        this.transfer = undefined;
        throw new ApiError(status.error.status, status.error.detail);
      }
      if (status.state === "uploading") {
        throw new Error("Faltan bloques del Excel. Pulsa Revisar Excel para retomar la carga.");
      }
      await new Promise<void>(resolve => setTimeout(resolve, 750));
    }
  }
  private async uploadRequest<T>(path: string, method: string, body: unknown, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await this.api.request<T>(path, method, body, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
      } catch (error) {
        const retryable = error instanceof TypeError ||
          (error instanceof ApiError && [0, 502, 503, 504].includes(error.status));
        if (signal.aborted || attempt >= 2 || !retryable) {
          if (error instanceof TypeError) throw new ApiError(0, "La respuesta de la carga se cortó.");
          throw error;
        }
        await new Promise<void>(resolve => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
  }
  private async uploadError(workbook: File, signal: AbortSignal): Promise<string> {
    try {
      await workbook.slice(0, 1).arrayBuffer();
    } catch {
      if (!signal.aborted) {
        this.workbook = undefined;
        this.transfer = undefined;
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
        if (this.transfer) return "La carga se interrumpió. Pulsa Revisar Excel para retomarla desde el último bloque recibido.";
        return "El servicio responde. Se interrumpió el envío del Excel. Vuelve a intentarlo con una copia local.";
      }
    } catch {
      // An unavailable service and a request timeout need the same recovery.
    }
    return "El servicio no respondió durante la revisión. Verifica que la aplicación siga abierta y vuelve a intentarlo.";
  }
  async confirm() {
    const preview = this.review();
    if (!preview?.review_token || this.busy() || this.posting()) return;
    this.posting.set(true);
    this.error.set("");
    try {
      const result = await this.api.request<Result>("/masters/import/workbook/confirm", "POST", {
        review_token: preview.review_token,
      });
      this.finish(result);
    } catch (error) {
      this.review.set(null);
      this.error.set(error instanceof ApiError && error.status === 0
        ? "No se pudo confirmar el resultado. Revisa el Excel de nuevo para comparar con el master actual."
        : this.message(error));
    } finally { this.posting.set(false); }
  }
  private finish(result: Result) {
    if (this.target().sourceWorkbook) {
      this.completed.set(result);
      this.selectStatus(result.pending ? "REVIEW" : result.updated ? "UPDATE" : result.imported ? "NEW" : "ALL");
    } else this.dialog.nativeElement.close();
    this.imported.emit(result);
  }
  private message(error: unknown) { return error instanceof Error ? error.message : "No se pudo revisar el Excel."; }
}
