import { Component, OnDestroy, OnInit, computed, inject, input, signal } from "@angular/core";
import { ApiService } from "./api.service";
import { importSearchKey } from "./excel-import-review";
import { IconComponent } from "./icon.component";

interface PendingRow {
  row: number;
  reference: string;
  sec: number | null;
  issues: string[];
  values: Record<string, string>;
  formula_columns: string[];
}

interface PendingWorkbook {
  filename: string;
  sheet: string;
  headers: Record<string, string>;
  rows: PendingRow[];
}

@Component({
  selector: "master-pending-rows",
  standalone: true,
  imports: [IconComponent],
  templateUrl: "./master-pending-rows.component.html",
  styleUrl: "./master-pending-rows.component.css",
})
export class MasterPendingRowsComponent implements OnInit, OnDestroy {
  readonly ownerId = input.required<string>();
  private readonly api = inject(ApiService);
  private controller?: AbortController;
  private readonly workbooks = signal<PendingWorkbook[]>([]);
  readonly busy = signal(true);
  readonly error = signal("");
  readonly search = signal("");
  readonly expanded = signal("");
  readonly rows = computed(() => this.workbooks().flatMap((book, index) =>
    book.rows.map(row => ({ ...row, book, key: `${index}:${row.row}` })),
  ));
  readonly visible = computed(() => {
    const query = importSearchKey(this.search());
    return this.rows().filter(row => !query || importSearchKey(row.reference).includes(query) ||
      String(row.row) === query || String(row.sec ?? "") === query);
  });

  ngOnInit() { void this.load(); }
  ngOnDestroy() { this.controller?.abort(); }

  async load() {
    const controller = new AbortController();
    this.controller?.abort();
    this.controller = controller;
    this.busy.set(true);
    this.error.set("");
    try {
      const params = new URLSearchParams({ owner_id: this.ownerId() });
      const workbooks = await this.api.request<PendingWorkbook[]>(
        `/masters/import/workbook/pending?${params}`, "GET", undefined, controller.signal,
      );
      if (!controller.signal.aborted) this.workbooks.set(workbooks);
    } catch (error) {
      if (!controller.signal.aborted) {
        this.error.set(error instanceof Error ? error.message : "No se pudieron cargar las filas por revisar.");
      }
    } finally { if (!controller.signal.aborted) this.busy.set(false); }
  }

  toggle(key: string) { this.expanded.update(current => current === key ? "" : key); }

  cells(row: PendingRow, headers: PendingWorkbook["headers"]) {
    const columns = new Set([...Object.keys(row.values), ...row.formula_columns]);
    return Array.from(columns, column => ({
      column, header: headers[column], value: row.values[column], formula: row.formula_columns.includes(column),
    }));
  }
}
